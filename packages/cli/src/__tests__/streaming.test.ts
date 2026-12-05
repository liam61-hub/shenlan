import { describe, expect, it } from 'vitest';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';

describe('capLine（动态区单行截断）', () => {
  it('短文本原样返回', () => {
    expect(capLine('hello', 10)).toBe('hello');
  });

  it('超长文本截断并追加 …', () => {
    expect(capLine('hello world', 8)).toBe('hello w…');
  });

  it('CJK 按 2 格显示宽度截断，不按字符数', () => {
    expect(displayWidth('中文测试')).toBe(8);
    expect(capLine('中文测试', 6)).toBe('中文…');
    expect(capLine('中文', 4)).toBe('中文'); // 总宽 ≤ maxWidth 不截断
  });

  it('边界：maxWidth=1 / 0', () => {
    expect(capLine('abc', 1)).toBe('…');
    expect(capLine('abc', 0)).toBe('');
  });
});
