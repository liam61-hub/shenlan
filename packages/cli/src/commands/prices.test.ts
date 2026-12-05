/**
 * /prices 的本地路由价格说明
 *
 * 重点：无内置价模型按同档估算计费这件事必须在 UI 上可见 ——
 * 否则用户会把「账面 ¥0 / 偏低」误读成免费（A2 修复的核心风险）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ShenlanConfig } from '@shenlan/core';
import { resetPrices } from '@shenlan/core';
import { formatPricesReport } from './prices.js';

const config = {
  model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'default', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
} as ShenlanConfig;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shenlan-prices-report-'));
  process.env.SHENLAN_CONFIG_DIR = dir;
  resetPrices();
});
afterEach(() => {
  delete process.env.SHENLAN_CONFIG_DIR;
  resetPrices();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('formatPricesReport — 无内置价段', () => {
  it('列出无内置价模型及其估算依据', () => {
    const out = formatPricesReport(config, 'zh-CN');
    expect(out).toContain('无内置价');
    expect(out).toContain('qwen3.7-max');
    expect(out).toContain('同档最高价保守估算');
    // 估算依据必须写明，让"这个数从哪来"可追溯
    expect(out).toMatch(/qwen3\.7-max ~估 2\.4\/9\.6（依据 qwen-max、qwen-vl-max）/);
    expect(out).toContain('deepseek-v4-pro-0813 ~估 9/27（依据 deepseek-v4-pro）');
  });

  it('有内置价的模型不出现在无内置价段', () => {
    const out = formatPricesReport(config, 'zh-CN');
    const unpricedBlock = out.slice(out.indexOf('无内置价'));
    expect(unpricedBlock).not.toContain('deepseek-v4-flash');
    expect(unpricedBlock).not.toMatch(/^\s+qwen-turbo/m);
  });

  it('用户补齐官方价后该段消失', () => {
    writeFileSync(join(dir, 'prices.json'), JSON.stringify({
      manual: Object.fromEntries(
        ['deepseek-v4-pro-0813', 'qwen3.7-flash', 'qwen3.7-plus', 'qwen3.7-max', 'qwen3.8-max', 'qwen3.8-2.4t-a95b']
          .map((m) => [m, { inputPrice: 1, outputPrice: 2, cacheReadPrice: 0 }]),
      ),
    }), 'utf-8');
    resetPrices();
    expect(formatPricesReport(config, 'zh-CN')).not.toContain('无内置价');
  });

  it('uses the requested language for fixed labels and preserves model identifiers', () => {
    const english = formatPricesReport(config, 'en');
    expect(english).toContain('peak');
    expect(english).toContain('built-in');
    expect(english).toContain('qwen3.7-max');
    expect(english).not.toContain('高峰');

    const chinese = formatPricesReport(config, 'zh-CN');
    expect(chinese).toContain('高峰');
    expect(chinese).toContain('qwen3.7-max');
  });

  it('explains OpenAI long-context pricing in English and Chinese', () => {
    const english = formatPricesReport(config, 'en');
    expect(english).toContain('short-context base rates');
    expect(english).toContain('more than 272K input tokens');
    expect(english).toContain('cached included');
    expect(english).toContain('whole request');
    expect(english).toContain('input ×2');
    expect(english).toContain('output ×1.5');
    expect(english).toContain('cache ×2');

    const chinese = formatPricesReport(config, 'zh-CN');
    expect(chinese).toContain('短上下文基础价');
    expect(chinese).toContain('超过 272K input tokens');
    expect(chinese).toContain('含缓存读取');
    expect(chinese).toContain('整次请求');
    expect(chinese).toContain('输入 ×2');
    expect(chinese).toContain('输出 ×1.5');
    expect(chinese).toContain('缓存 ×2');
  });
});
