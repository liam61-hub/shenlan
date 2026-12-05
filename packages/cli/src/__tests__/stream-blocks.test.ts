import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { reducer, messagesToHistory } from '../app.js';
import { splitTranscript } from '../stream-blocks.js';
import { layoutTranscript } from '../transcript-layout.js';
import { displayWidth } from '../markdown-utils.js';
import { baseState } from './scrollback-harness.js';

const sampleChunks: string[] = JSON.parse(readFileSync(
  new URL('../../e2e/transcript-sample.json', import.meta.url), 'utf8',
));
const sample = sampleChunks.join('');

function splitAt(source: string, cuts: number[]): string[] {
  const offsets = [0, ...[...cuts].sort((a, b) => a - b), source.length];
  return offsets.slice(1).map((end, index) => source.slice(offsets[index], end));
}

function finish(chunks: string[], outcome: 'completed' | 'cancelled') {
  let state = baseState({ activeTurn: 1, phase: 'streaming' });
  for (const token of chunks) state = reducer(state, { type: 'TOKEN', token });
  return reducer(state, { type: 'TURN_FINISHED', turnId: 1, outcome });
}

const rendered = (history: ReturnType<typeof messagesToHistory>, width: number) => history
  .filter(item => item.role === 'assistant')
  .flatMap(item => layoutTranscript(item.content, width, false, item.assistantPosition));

describe('transcript streaming', () => {
  it('holds a possible table header until its separator and body are known', () => {
    expect(splitTranscript('Name | Result\n').stable).toBe('');
    expect(splitTranscript('Name | Result\n--- | ---\nvalue | other\n').stable).toBe('');
    expect(splitTranscript('Name | Result\n--- | ---\nvalue | other\n\n').stable)
      .toBe('Name | Result\n--- | ---\nvalue | other\n');
  });

  it('waits for the matching tilde fence and preserves blank code lines', () => {
    const code = '~~~~ts\nconst x = 1\n\n~~~\n';
    expect(splitTranscript(code).stable).toBe('');
    expect(splitTranscript(code + '~~~~\nnewline-free tail')).toEqual({
      stable: code + '~~~~\n', pending: 'newline-free tail', position: 'continued',
    });
  });

  it('treats an over-indented closing fence as code content', () => {
    const open = '~~~ts\nalpha\n    ~~~\n';
    expect(splitTranscript(open).stable).toBe('');
    const close = '**beta**\n~~~\n';
    expect(rendered(finish([open, close], 'completed').history, 45))
      .toEqual(layoutTranscript(open + close, 45, false));
  });

  it('does not add a leading gap after an invisible empty block', () => {
    const empty = '~~~\n~~~\n\n$$\n$$\n';
    const text = '\nActual first paragraph';
    expect(rendered(finish([empty, text], 'completed').history, 45))
      .toEqual(layoutTranscript(empty + text, 45, false));
  });

  it.each([
    ['- list\n', '\u00a0\n', '3. item\n'],
    ['- list\n', '    ```\n', '  x\n', '\n', '> ---\n'],
    ['>\n\n', 'First paragraph\n'],
  ].map(chunks => ({ chunks })))('preserves block-owned whitespace across streamed boundaries ($chunks)', ({ chunks }) => {
    expect(rendered(finish(chunks, 'completed').history, 45))
      .toEqual(layoutTranscript(chunks.join(''), 45, false));
  });

  it('keeps lazy continuations and nested lists together until the next block', () => {
    const list = '7. First\n   - [x] child\n   lazy continuation\n\n8. Second\n';
    expect(splitTranscript(list).stable).toBe('');
    expect(splitTranscript(list + '\n# New heading\n').stable).toContain(list);
  });

  it('renders random chunks the same as one chunk and a restored message', () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: sample.length }), { maxLength: 32 }),
      fc.integer({ min: 14, max: 110 }),
      fc.boolean(),
      (cuts, width, crlf) => {
        const source = crlf ? sample.replaceAll('\n', '\r\n') : sample;
        const lines = rendered(messagesToHistory([{ role: 'assistant', content: source }]), width);
        expect(rendered(finish(splitAt(source, cuts), 'completed').history, width)).toEqual(lines);
        expect(rendered(finish([source], 'completed').history, width)).toEqual(lines);
      },
    ));
  });

  it('keeps the exact displayed prefix when interrupted at a random offset', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: sample.length }), offset => {
      const text = sample.slice(0, offset);
      const state = finish(splitAt(text, [Math.floor(offset / 2)]), 'cancelled');
      expect(state.streamingTail).toBe('');
      expect(rendered(state.history, 45)).toEqual(layoutTranscript(text, 45, false));
    }));
  });

  it('preserves code graphemes across generated widths and wrapping boundaries', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('中', 'é', '👩🏽‍💻', '🇨🇳', '👨‍👩‍👧‍👦', 'a', '/', '々'), { minLength: 1, maxLength: 35 }),
      fc.integer({ min: 2, max: 50 }),
      (parts, width) => {
        const code = parts.join('');
        const rows = layoutTranscript('~~~unknown-fixture-language\n' + code + '\n~~~', width, false);
        const labelRows = layoutTranscript('~~~unknown-fixture-language\n~~~', width, false).length;
        expect(rows.every(line => displayWidth(line) <= width)).toBe(true);
        expect(rows.slice(labelRows).join('')).toBe(code);
      },
    ));
  });
});
