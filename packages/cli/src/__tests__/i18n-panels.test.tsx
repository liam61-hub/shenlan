import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink';
import React from 'react';
import type { ShenlanConfig } from '@shenlan/core';
import { baseState, makeTtyStream, TuiHarness } from './scrollback-harness.js';
import type { AppState } from '../context.js';

const config = (language: 'en' | 'zh-CN'): ShenlanConfig => ({
  model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'auto', allow: [], deny: [] },
  skills: [], mcpServers: [], language,
});

async function renderText(state: AppState, language: 'en' | 'zh-CN', expected: string): Promise<string> {
  const stdout = makeTtyStream('stdout');
  const stdin = makeTtyStream('stdin');
  const chunks: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  const instance = render(React.createElement(TuiHarness, {
    state, config: config(language), termHeight: 36, termWidth: stdout.columns,
  }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false, interactive: true });
  const deadline = performance.now() + 3000;
  let raw = '';
  while (performance.now() < deadline) {
    raw = Buffer.concat(chunks).toString('utf8');
    if (raw.includes(expected)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  instance.unmount();
  return raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

describe('management panels follow config.language', () => {
  it('renders keys, security, and onboarding text in both locales', async () => {
    const keysPanel = {
      providers: [{ id: 'deepseek', name: 'DeepSeek', masked: '****1234', configured: false, envSet: false, envVar: 'DEEPSEEK_API_KEY' }],
      selected: 0, inputMode: false, inputText: '', scope: 'global' as const, busy: false,
      customStep: null, customBaseUrl: '', customApiKey: '', customModels: [],
    };
    const securityPanel = {
      hook: { gitRepo: true, hookExists: false, ours: false, path: '/workspace/.git/hooks/pre-commit' },
      trackedSensitive: [], selected: 0, busy: false,
    };

    const keysEnglish = await renderText(baseState({ keysPanel }), 'en', 'API keys');
    expect(keysEnglish).toContain('Keys are stored in the local config file');
    expect(keysEnglish).not.toContain('密钥只保存在本地');
    const keysChinese = await renderText(baseState({ keysPanel }), 'zh-CN', 'API 密钥');
    expect(keysChinese).toContain('密钥只保存在本地配置文件');
    expect(keysChinese).toContain('DeepSeek');

    const securityEnglish = await renderText(baseState({ securityPanel }), 'en', 'Security');
    expect(securityEnglish).toContain('Pre-commit checks scan staged content');
    expect(securityEnglish).toContain('Install pre-commit hook');
    const securityChinese = await renderText(baseState({ securityPanel }), 'zh-CN', '安全检查');
    expect(securityChinese).toContain('提交时由 pre-commit 钩子扫描');
    expect(securityChinese).toContain('安装 pre-commit 钩子');

    const welcomeEnglish = await renderText(baseState({ onboarding: { step: 'welcome', providers: [] } }), 'en', 'Welcome to shenlan');
    expect(welcomeEnglish).toContain('Set up an API key to get started');
    const welcomeChinese = await renderText(baseState({ onboarding: { step: 'welcome', providers: [] } }), 'zh-CN', '欢迎使用 shenlan');
    expect(welcomeChinese).toContain('首次使用只需配置 API Key');
  });

  it('localizes slash suggestions without translating command names', async () => {
    const state = baseState({ slashSuggestions: { matches: ['/model'], selected: 0 } });
    const english = await renderText(state, 'en', 'Switch model');
    expect(english).toContain('/model');
    expect(english).toContain('Switch model');
    const chinese = await renderText(state, 'zh-CN', '切换模型');
    expect(chinese).toContain('/model');
    expect(chinese).toContain('切换模型');
  });
});

it.each([
  ['en', '1m 27s'],
  ['zh-CN', '1分27秒'],
] as const)('renders localized tool, background, and footer timers in %s', async (language, duration) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const startTime = now - 87_000;
    const state = baseState({
      phase: 'tools',
      toolStatuses: [{ id: 'live', name: 'Live tool', detail: '', state: 'running', startTime }],
      bgTasks: [{ id: 'bg', goal: 'Background task', startTime }],
      agentTasks: [{ taskId: 'agent', origin: 'agent', status: 'running', goal: 'Footer agent', task: 'Test', startTime }],
      history: [{
        key: 'done', role: 'tool-step', content: '',
        toolStep: { id: 'done', name: 'Completed tool', detail: '', outcome: 'done', durationMs: 87_999, runs: 2 },
      }],
    });
    const rendered = await renderText(state, language, 'Footer agent');
    expect(rendered).toContain(`Live tool (${duration})`);
    expect(rendered).toContain(`Background task (${duration})`);
    expect(rendered).toContain(`Completed tool (${duration} ×2)`);
    expect(rendered.split('\n').find(line => line.includes('Footer agent'))).toContain(duration);
  } finally {
    clock.mockRestore();
  }
});
