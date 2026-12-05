import { stripVTControlCharacters } from 'node:util';
import MarkdownIt from 'markdown-it';
import table from 'markdown-it/lib/rules_block/table.mjs';
import type Token from 'markdown-it/lib/token.mjs';
import { mathToUnicode } from './markdown-utils.js';

// Reference definitions can change earlier blocks. Inline links and autolinks
// can be committed to native scrollback as soon as their block is stable.
const markdown = new MarkdownIt({ html: false }).disable('reference');

export function transcriptText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
}

function inlineMath(text: string): boolean {
  return !!text && text.trim() === text && (!text.includes(' ') || text.includes('\\'));
}

// Keep the transcript's literal pipes inside code and maths compatible with
// older messages. The GFM rule still handles delimiters, escapes and alignment.
markdown.block.ruler.at('table', (state, start, end, silent) => {
  const separator = state.src.slice(state.bMarks[start + 1], state.eMarks[start + 1]);
  if (start + 1 >= end || !/^\s*[|:-][|:\s-]+$/u.test(separator)) return false;
  const source = state.src;
  let placeholder = '\ue000';
  while (source.includes(placeholder)) placeholder = String.fromCodePoint(placeholder.codePointAt(0)! + 1);
  if (placeholder.length !== 1) return table(state, start, end, silent);
  const masked: string[] = [];
  let cursor = state.bMarks[start]!;
  const from = cursor;
  for (let line = start; line < end; line++) {
    if (line !== start && state.isEmpty(line)) break;
    const stop = state.eMarks[line]!;
    const row = source.slice(cursor, stop);
    masked.push(row.replace(/(?<![\\`])(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)|(?<![\\$])\$([^$\n]+)\$(?!\$)/gu,
      (match, ticks: string | undefined, _code: string | undefined, math: string | undefined) =>
        ticks || (math && inlineMath(math)) ? match.replace(/(?<!\\)\|/gu, placeholder) : match));
    cursor = stop;
    if (silent) break;
  }
  state.src = source.slice(0, from) + masked.join('') + source.slice(cursor);
  const initialCount = state.tokens.length;
  try {
    return table(state, start, end, silent);
  } finally {
    state.src = source;
    for (let index = initialCount; index < state.tokens.length; index++) {
      const token = state.tokens[index]!;
      if (token.type === 'inline') token.content = token.content.replaceAll(placeholder, '|');
    }
  }
}, { alt: ['paragraph', 'reference'] });

markdown.inline.ruler.before('escape', 'transcript_math', (state, silent) => {
  if (state.src[state.pos] !== '$' || state.src[state.pos + 1] === '$') return false;
  const match = /^\$([^$\n]+)\$(?!\$)/u.exec(state.src.slice(state.pos, state.posMax));
  if (!match || !inlineMath(match[1]!)) return false;
  if (!silent) state.push('transcript_math', '', 0).content = mathToUnicode(match[1]!);
  state.pos += match[0].length;
  return true;
});

markdown.block.ruler.before('fence', 'transcript_math_block', (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false;
  const read = (line: number) => state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]).trim();
  const first = read(start);
  if (!first.startsWith('$$')) return false;
  if (silent) return true;

  const lines = [first.slice(2)];
  let next = start + 1;
  while (!lines.at(-1)!.endsWith('$$') && next < end && state.sCount[next]! >= state.blkIndent) {
    lines.push(read(next++));
  }
  const closed = lines.at(-1)!.endsWith('$$');
  if (closed) lines[lines.length - 1] = lines.at(-1)!.slice(0, -2);
  while (lines.length && !lines[0]) lines.shift();
  if (!lines.at(-1)) lines.pop();
  const token = state.push('transcript_math_block', '', 0);
  token.content = lines.join('\n');
  token.map = [start, next];
  token.meta = { closed };
  state.line = next;
  return true;
}, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

export function parseTranscript(source: string): { lines: string[]; tokens: Token[] } {
  // Keep the parser's line maps aligned with the original stream even when
  // a control sequence contains a newline.
  const lines = source.split(/\r\n?|\n/gu).map(transcriptText);
  return { lines, tokens: markdown.parse(lines.join('\n'), {}) };
}

export function isMarkdownBlank(line: string): boolean {
  return /^[ \t]*$/u.test(line);
}

export type TranscriptPosition = 'start' | 'continued' | 'after-blank';

// A root block's start is a safe place to split source. Nested lists, quotes
// and tables stay whole so their indent and column widths remain stable.
export function rootBlocks(tokens: Token[]): Token[] {
  return tokens.filter((token, index) => {
    if (token.level !== 0 || token.nesting < 0 || !token.map) return false;
    if (token.type !== 'blockquote_open') return hasBody(token);
    for (let next = index + 1; next < tokens.length && tokens[next]!.level > 0; next++) {
      const child = tokens[next]!;
      if (child.map && child.nesting >= 0 && child.type !== 'blockquote_open' && hasBody(child)) return true;
    }
    return false;
  });
}

function hasBody(token: Token): boolean {
  if (token.type === 'fence' || token.type === 'code_block') {
    return !!(token.info.trim() || token.content.replace(/\n$/u, ''));
  }
  return token.type !== 'transcript_math_block' || !!token.content;
}
