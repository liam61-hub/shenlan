import { displayWidth, graphemes } from './markdown-utils.js';

/**
 * 单行截断：超过 maxWidth 时截断并追加 …。
 * 按**显示宽度**截断（CJK 全角算 2 格），保证动态区单行不折行、
 * 不因超长行把动态帧撑高（帧高硬规则：≤ rows-1）。
 */
export function capLine(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (maxWidth === 1) return '…';
  if (displayWidth(text) <= maxWidth) return text;
  let width = 0;
  let out = '';
  for (const { segment: ch } of graphemes.segment(text)) {
    const cw = displayWidth(ch);
    if (width + cw > maxWidth - 1) break; // 预留 1 格给 …
    out += ch;
    width += cw;
  }
  return out + '…';
}

export function wrapPlainLine(text: string, width: number): string[] {
  if (text === '') return [''];
  const lines: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const { segment: char } of graphemes.segment(text)) {
    const charWidth = displayWidth(char);
    if (current && currentWidth + charWidth > width) {
      lines.push(current);
      current = '';
      currentWidth = 0;
    }
    current += char;
    currentWidth += charWidth;
  }
  if (current || lines.length === 0) lines.push(current);
  return lines;
}
