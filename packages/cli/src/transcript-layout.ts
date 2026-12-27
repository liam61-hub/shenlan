import chalk from 'chalk';
import { createRequire } from 'node:module';
import type Token from 'markdown-it/lib/token.mjs';
import { displayWidth, graphemes, mathToUnicode } from './markdown-utils.js';
import { isMarkdownBlank, parseTranscript, transcriptText, type TranscriptPosition } from './transcript-markdown.js';

type Paint = (text: string) => string;
interface Span { text: string; paint: Paint }
interface Glyph extends Span { width: number }

const plain: Paint = text => text;
const span = (text: string, paint: Paint = plain): Span => ({ text, paint });

function wrap(spans: Span[], width: number, wordWrap = false): string[] {
  const rows: string[] = [];
  let glyphs: Glyph[] = [];
  let used = 0;
  let logicalColumn = 0;
  let breakAt = -1;
  const emit = (line: Glyph[]) => {
    let rendered = '';
    let run = '';
    let paint = plain;
    for (const glyph of line) {
      if (glyph.paint !== paint) {
        rendered += paint(run);
        run = '';
        paint = glyph.paint;
      }
      run += glyph.text;
    }
    rows.push(rendered + paint(run));
  };

  // Segment across styling boundaries so styled combining marks and emoji
  // sequences occupy the same columns Ink and the terminal will use.
  const text = spans.map(part => part.text).join('');
  let part = 0;
  let end = spans[0]?.text.length ?? 0;
  for (const { segment, index } of graphemes.segment(text)) {
    while (index >= end && part < spans.length - 1) end += spans[++part]!.text.length;
    if (segment === '\n') {
      emit(glyphs);
      glyphs = [];
      used = 0;
      logicalColumn = 0;
      breakAt = -1;
      continue;
    }
    const columns = segment === '\t' ? 4 - logicalColumn % 4 : displayWidth(segment);
    logicalColumn += columns;
    const glyph = { text: segment === '\t' ? ' '.repeat(columns) : segment, paint: spans[part]!.paint, width: columns };
    if (glyphs.length && used + columns > width) {
      if (wordWrap && segment === ' ') {
        emit(glyphs);
        glyphs = [];
        used = 0;
        breakAt = -1;
        continue;
      }
      if (breakAt >= 0) {
        emit(glyphs.slice(0, breakAt));
        glyphs = glyphs.slice(breakAt + 1);
        used = glyphs.reduce((total, next) => total + next.width, 0);
      }
      if (glyphs.length && used + columns > width) {
        emit(glyphs);
        glyphs = [];
        used = 0;
      }
      breakAt = -1;
    }
    if (wordWrap && segment === ' ' && glyphs.length) breakAt = glyphs.length;
    glyphs.push(glyph);
    used += columns;
  }
  emit(glyphs);
  return rows;
}

const taskMarker = /^\[(?: |[xX✓✔→])\](?=\s|$)/u;

function renderInline(tokens: Token[], accent: Paint, base: Paint): Span[] {
  const styles: Record<string, Paint> = { strong_open: chalk.bold, em_open: chalk.italic,
    s_open: chalk.strikethrough, link_open: text => accent(chalk.underline(text)) };
  const stack = [base];
  const spans: Span[] = [];
  let startOfLine = true;
  for (const token of tokens) {
    const style = stack.at(-1)!;
    if (token.type in styles) {
      const inner = styles[token.type]!;
      stack.push(text => style(inner(text)));
    } else if (token.nesting === -1) {
      stack.pop();
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      spans.push(span('\n'));
      startOfLine = true;
    } else {
      let text = transcriptText(token.type === 'image'
        ? renderInline(token.children ?? [], accent, plain).map(part => part.text).join('')
        : token.content);
      const task = token.type === 'text' && startOfLine ? taskMarker.exec(text)?.[0] : undefined;
      if (task) {
        const marker = task === '[ ]' ? '☐' : task === '[→]' ? '[→]' : '☑';
        const paint = task === '[ ]' ? chalk.dim : task === '[→]' ? chalk.yellow : chalk.green;
        spans.push(span(marker, paint));
        text = text.slice(task.length);
      }
      const paint = token.type === 'code_inline' || token.type === 'transcript_math'
        ? (value: string) => style(accent(value))
        : style;
      if (text) spans.push(span(text, paint));
      if (text || task) startOfLine = false;
    }
  }
  return spans;
}

function syntaxColor(scope: string, light: boolean): Paint {
  if (/comment|quote/.test(scope)) return chalk.gray;
  if (/string|regexp|addition/.test(scope)) return light ? chalk.green : chalk.greenBright;
  if (/number|literal|symbol/.test(scope)) return light ? chalk.magenta : chalk.magentaBright;
  if (/keyword|built_in|type/.test(scope)) return light ? chalk.blue : chalk.cyan;
  if (/title|function|section/.test(scope)) return light ? chalk.magenta : chalk.yellowBright;
  return plain;
}

const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#x27;': "'" };

interface HljsLike {
  getLanguage(name: string): unknown;
  highlight(code: string, options: { language: string; ignoreIllegals: boolean }): { value: string };
}

let hljsInstance: HljsLike | null = null;

/**
 * highlight.js 全量语法包（约 190 个语言模块，导入约 0.15s）按需加载：
 * 启动首帧用不到它，第一次渲染带语言的代码块时才同步 require（之后常驻）。
 */
function loadHljs(): HljsLike {
  if (!hljsInstance) {
    hljsInstance = createRequire(import.meta.url)('highlight.js') as HljsLike;
  }
  return hljsInstance;
}

function highlight(code: string, language: string, light: boolean): Span[] {
  const hljs = loadHljs();
  if (!language || !hljs.getLanguage(language)) return [span(code)];
  let markup: string;
  try {
    markup = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return [span(code)];
  }
  const paints = [plain];
  const parts: Span[] = [];
  // highlight.js escapes all source text and only emits spans with scope classes.
  for (const match of markup.matchAll(/<span class="([^"]+)">|<\/span>|[^<]+/gu)) {
    if (match[1]) paints.push(syntaxColor(match[1], light));
    else if (match[0] === '</span>') paints.pop();
    else parts.push(span(match[0].replace(/&(?:lt|gt|amp|quot|#x27);/gu, entity => entities[entity]!), paints.at(-1)));
  }
  return parts;
}

type Alignment = 'left' | 'right' | 'center';
interface Cell { spans: Span[]; align: Alignment }

function renderTable(tokens: Token[], width: number, accent: Paint): string[] {
  const rows: Cell[][] = [];
  let cells: Cell[] = [];
  let align: Alignment = 'left';
  for (const token of tokens) {
    if (token.type === 'tr_open') cells = [];
    if (token.type === 'tr_close') rows.push(cells);
    if (token.type === 'th_open' || token.type === 'td_open') {
      const style = token.attrGet('style');
      align = style === 'text-align:right' ? 'right' : style === 'text-align:center' ? 'center' : 'left';
    }
    if (token.type === 'inline') cells.push({
      spans: renderInline(token.children ?? [], accent, rows.length === 0 ? chalk.bold : plain)
        .map(part => ({ ...part, text: part.text.replace(/\t/gu, '    ') })),
      align,
    });
  }
  const header = rows[0] ?? [];
  const widths = header.map((_, index) => rows.reduce((max, row) => Math.max(max,
    displayWidth(row[index]!.spans.map(part => part.text).join('')),
  ), 1));
  const overhead = 2 * Math.max(0, widths.length - 1);
  const minimum = widths.map(columns => columns <= 12 ? columns : 6);
  const sum = (columns: number[]) => columns.reduce((total, value) => total + value, 0);
  if (sum(minimum) + overhead > width) {
    return rows.length === 1 ? header.flatMap(cell => wrap(cell.spans, width, true)) : rows.slice(1).flatMap((row, index) => [
      ...(index > 0 ? [''] : []),
      ...row.flatMap((cell, column) => wrap([...header[column]!.spans, span(': '), ...cell.spans], width, true)),
    ]);
  }
  const natural = sum(widths);
  const available = width - overhead;
  if (natural > available) {
    const share = available - sum(minimum);
    const excess = natural - sum(minimum);
    for (const [index, value] of widths.entries()) {
      widths[index] = minimum[index]! + Math.floor((value - minimum[index]!) * share / excess);
    }
  }
  const rule = (character: string) => chalk.dim(widths.map(columns => character.repeat(columns)).join('  '));
  return rows.flatMap((row, index) => {
    const lines = row.map((cell, column) => wrap(cell.spans, widths[column]!, true));
    const height = Math.max(...lines.map(column => column.length));
    const body = Array.from({ length: height }, (_, line) => row.map((cell, column) => {
      const text = lines[column]![line] ?? '';
      const padding = Math.max(0, widths[column]! - displayWidth(text));
      const left = cell.align === 'right' ? padding : cell.align === 'center' ? Math.floor(padding / 2) : 0;
      return ' '.repeat(left) + text + ' '.repeat(padding - left);
    }).join('  ').trimEnd());
    if (index === 0) return [...body, rule('━')];
    return index > 1 ? [rule('─'), ...body] : body;
  });
}

interface Layout {
  lines: string[];
  light: boolean;
  accent: Paint;
}

function renderBlocks(tokens: Token[], width: number, layout: Layout, position: TranscriptPosition = 'start'): string[] {
  const rows: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    let inner: Token[] = [];
    if (token.nesting === 1) {
      const start = index + 1;
      while (++index < tokens.length && !(tokens[index]!.nesting === -1 && tokens[index]!.level === token.level)) {
        // The closing token has the same level as its corresponding opening token.
      }
      inner = tokens.slice(start, index);
    }
    const block = renderBlock(token, inner, width, layout);
    if (!block.length) continue;
    const startLine = token.map?.[0] ?? 0;
    const blankBefore = startLine > 0 ? isMarkdownBlank(layout.lines[startLine - 1]!) : position === 'after-blank';
    if ((rows.length || position !== 'start') && blankBefore && !token.hidden) rows.push('');
    for (const line of block) rows.push(line);
  }
  return rows;
}

function renderBlock(token: Token, inner: Token[], width: number, layout: Layout): string[] {
  const { accent, light } = layout;
  switch (token.type) {
    case 'paragraph_open':
    case 'heading_open': {
      const style = token.type === 'paragraph_open' ? plain
        : token.tag === 'h1' || token.tag === 'h2' ? (text: string) => accent(chalk.bold(text)) : chalk.bold;
      return wrap(renderInline(inner[0]?.children ?? [], accent, style), width, true);
    }
    case 'blockquote_open': {
      const marker = width >= 4 ? accent('▎ ') : '';
      return renderBlocks(inner, Math.max(2, width - displayWidth(marker)), layout).map(row => marker + row);
    }
    case 'ordered_list_open':
    case 'bullet_list_open': {
      let number = Number(token.attrGet('start') ?? 1);
      return renderList(inner, width, layout, () => token.type === 'ordered_list_open' ? `${number++}. ` : '• ');
    }
    case 'table_open':
      return renderTable(inner, width, accent);
    case 'fence':
    case 'code_block': {
      const language = transcriptText(token.info.trim().split(/\s+/u)[0] ?? '');
      const code = transcriptText(token.content.replace(/\n$/u, ''));
      const label = language ? wrap([span(language, chalk.dim)], width) : [];
      return code ? [...label, ...wrap(highlight(code, language, light), width)] : label;
    }
    case 'hr':
      return [chalk.dim('┄'.repeat(Math.min(width, 24)))];
    case 'transcript_math_block':
      return token.content ? wrap([span(mathToUnicode(token.content), accent)], width) : [];
    default:
      return [];
  }
}

function renderList(tokens: Token[], width: number, layout: Layout, nextMarker: () => string): string[] {
  const rows: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const item = tokens[index]!;
    const start = index + 1;
    while (++index < tokens.length && !(tokens[index]!.type === 'list_item_close' && tokens[index]!.level === item.level)) {
      // Nested items are part of the parent item's body.
    }
    const marker = nextMarker();
    const indent = displayWidth(marker);
    const fits = indent + 2 <= width;
    const body = renderBlocks(tokens.slice(start, index), fits ? width - indent : width, layout);
    if (rows.length && item.map && isMarkdownBlank(layout.lines[item.map[0] - 1]!)) rows.push('');
    if (!fits || !body.length) rows.push(...wrap([span(marker.trimEnd(), layout.accent)], width));
    rows.push(...body.map((row, line) => {
      if (!fits) return row;
      if (!line) return layout.accent(marker) + row;
      return row ? ' '.repeat(indent) + row : '';
    }));
  }
  return rows;
}

export function layoutTranscript(source: string, width: number, light: boolean, position: TranscriptPosition = 'start'): string[] {
  const { lines, tokens } = parseTranscript(source);
  const accent = light ? chalk.blue : chalk.cyan;
  return renderBlocks(tokens, Math.max(2, width), { lines, light, accent }, position);
}
