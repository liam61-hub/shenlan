import { isMarkdownBlank, parseTranscript, rootBlocks, type TranscriptPosition } from './transcript-markdown.js';

export function splitTranscript(source: string): { stable: string; pending: string; position?: TranscriptPosition } {
  const offsets = [0];
  for (const match of source.matchAll(/\r\n|\n|\r(?!$)/gu)) {
    offsets.push(match.index + match[0].length);
  }
  const completeEnd = offsets.at(-1)!;
  if (!completeEnd) return { stable: '', pending: source };

  const { lines, tokens } = parseTranscript(source.slice(0, completeEnd));
  const blocks = rootBlocks(tokens);
  const last = blocks.at(-1);
  if (!last?.map) return { stable: '', pending: source };
  const [start, end] = last.map;
  let boundary = start;
  const blankAfter = end < offsets.length - 1 && isMarkdownBlank(lines[end]!);
  const closer = /^ {0,3}([`~]+)[ \t]*$/u.exec(lines[end - 1] ?? '')?.[1] ?? '';
  const closedFence = last.type === 'fence' && end > start + 1 &&
    closer.startsWith(last.markup) && closer.split(last.markup[0]!).join('') === '';
  if (closedFence || (last.type === 'transcript_math_block' && last.meta.closed) ||
    last.type === 'heading_open' || last.type === 'hr' ||
    (blankAfter && (last.type === 'paragraph_open' || last.type === 'table_open'))) {
    boundary = end;
  }
  if (boundary <= blocks[0]!.map![0]) return { stable: '', pending: source };
  const cut = offsets[boundary]!;
  return {
    stable: source.slice(0, cut),
    pending: source.slice(cut),
    // A blank may belong to a preceding container or open nested fence.
    // Keep its original source with that block and carry the spacing forward.
    position: isMarkdownBlank(lines[boundary - 1]!) ? 'after-blank' : 'continued',
  };
}
