import { describe, expect, it } from 'vitest';
import { parseOsc11Reply, isLightRgb } from '../terminal-background.js';

describe('parseOsc11Reply', () => {
  it('解析 ST 结尾的 4 位 hex 回复', () => {
    expect(parseOsc11Reply('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseOsc11Reply('\x1b]11;rgb:0d0d/0d0d/0d0d\x1b\\')).toEqual({ r: 13, g: 13, b: 13 });
  });

  it('解析 BEL 结尾的回复', () => {
    expect(parseOsc11Reply('\x1b]11;rgb:aaaa/bbbb/cccc\x07')).toEqual({ r: 170, g: 187, b: 204 });
  });

  it('接受 1-3 位 hex 分量（xterm 惯例：末位重复右填充）', () => {
    expect(parseOsc11Reply('\x1b]11;rgb:f/f/f\x1b\\')).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseOsc11Reply('\x1b]11;rgb:fff/fff/fff\x07')).toEqual({ r: 255, g: 255, b: 255 });
  });

  it('从夹杂其他输入的 chunk 中提取回复', () => {
    expect(parseOsc11Reply('junk\x1b]11;rgb:aaaa/bbbb/cccc\x1b\\more')).toEqual({ r: 170, g: 187, b: 204 });
  });

  it('非 OSC 11 输入返回 null', () => {
    expect(parseOsc11Reply('')).toBeNull();
    expect(parseOsc11Reply('hello')).toBeNull();
    expect(parseOsc11Reply('\x1b]10;rgb:ffff/ffff/ffff\x1b\\')).toBeNull();
    expect(parseOsc11Reply('\x1b]11;rgba:ffff/ffff/ffff\x1b\\')).toBeNull();
    expect(parseOsc11Reply('\x1b]11;rgb:gggg/gggg/gggg\x1b\\')).toBeNull();
  });
});

describe('isLightRgb', () => {
  it('白色为浅色、黑色为深色', () => {
    expect(isLightRgb({ r: 255, g: 255, b: 255 })).toBe(true);
    expect(isLightRgb({ r: 0, g: 0, b: 0 })).toBe(false);
  });

  it('亮青为浅色、深蓝为深色', () => {
    expect(isLightRgb({ r: 0, g: 255, b: 255 })).toBe(true);
    expect(isLightRgb({ r: 0, g: 0, b: 128 })).toBe(false);
  });

  it('中灰按 0.5 阈值判为深色', () => {
    expect(isLightRgb({ r: 127, g: 127, b: 127 })).toBe(false);
    expect(isLightRgb({ r: 128, g: 128, b: 128 })).toBe(true);
  });
});
