import { describe, expect, it } from 'vitest';
import { displayWidth, mathToUnicode } from '../markdown-utils.js';

describe('displayWidth', () => {
  it('ASCII 按 1 列计', () => {
    expect(displayWidth('abc')).toBe(3);
  });

  it('CJK / 全角按 2 列计', () => {
    expect(displayWidth('中文')).toBe(4);
    expect(displayWidth('ＡＢ')).toBe(4);
  });

  it('emoji 按 2 列计', () => {
    expect(displayWidth('😀')).toBe(2);
  });

  it('⏳⭐⬛⌚ 等 emoji 块按 2 列计（回归：曾漏算导致表格列错位）', () => {
    expect(displayWidth('⏳')).toBe(2);
    expect(displayWidth('⭐')).toBe(2);
    expect(displayWidth('⬛')).toBe(2);
    expect(displayWidth('⌚')).toBe(2);
    expect(displayWidth('⏰')).toBe(2);
  });

  it('counts ZWJ sequences and emoji variation selectors as one glyph', () => {
    expect(displayWidth('❤\uFE0F')).toBe(2);           // ❤️（U+2764 + VS16）
    expect(displayWidth('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toBe(2); // 👨‍👩‍👧
    expect(displayWidth('☀\uFE0F')).toBe(2);           // ☀️
  });

  it('matches the narrow terminal width for ambiguous characters', () => {
    expect(displayWidth('℃')).toBe(1);
    expect(displayWidth('26℃')).toBe(3);
  });

  it('组合字符不计宽', () => {
    expect(displayWidth('e\u0301')).toBe(1);
  });
});

describe('mathToUnicode', () => {
  it('常见命令转 Unicode', () => {
    expect(mathToUnicode('$$\\sum_{n=0}^{N-1} x[n] \\cdot e^{-j\\frac{2\\pi}{N}kn}$$'))
      .toBe('∑_{n=0}^{N-1} x[n] · e^{-j(2π/N)kn}');
    expect(mathToUnicode('$X(f) = \\int_{-\\infty}^{+\\infty} x(t) \\, dt$'))
      .toBe('X(f) = ∫_{-∞}^{+∞} x(t) dt');
    expect(mathToUnicode('$j = \\sqrt{-1}$')).toBe('j = √(-1)');
    expect(mathToUnicode('$e^{j\\theta} = \\cos\\theta + j\\sin\\theta$'))
      .toBe('e^{jθ} = cosθ + jsinθ');
    expect(mathToUnicode('$\\pi \\approx 3.14$')).toBe('π ≈ 3.14');
  });

  it('未知命令去反斜杠保留单词', () => {
    expect(mathToUnicode('\\frac{a}{b} \\to c')).toBe('(a/b) → c');
  });

  it('大小写变体（\\Leftrightarrow / \\lvert）正确转换', () => {
    expect(mathToUnicode('$ax(t)+by(t) \\Leftrightarrow aX(\\omega)+bY(\\omega)$'))
      .toBe('ax(t)+by(t) ⇔ aX(ω)+bY(ω)');
    expect(mathToUnicode('$\\int\\lvert x(t)\\rvert^2 dt$')).toBe('∫| x(t)|^2 dt');
  });

  it('字体命令（\\mathcal 等）保留花括号内容', () => {
    expect(mathToUnicode('$\\mathcal{F}[f * g] = F(\\omega)\\cdot G(\\omega)$'))
      .toBe('F[f * g] = F(ω)· G(ω)');
  });
});
