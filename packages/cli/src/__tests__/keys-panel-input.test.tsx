/**
 * /keys 面板交互回归：选中 provider → Enter 进输入模式 → 粘贴 key → Enter 保存。
 *
 * 覆盖两个真实踩过的坑：
 *  1. bracketed paste（现代终端默认开启）走 Ink 独立 paste 通道，不经 useInput，
 *     面板分支此前直接 return → 粘贴内容被丢弃 → Enter 变成空输入 → 静默退回列表；
 *  2. 空输入按 Enter 一度静默退回（无任何提示），用户表现为「按了 Enter 没效果」。
 *
 * 驱动真实 App + InputBox；只 stub 连通性测试（否则会真发网络请求）。
 */
import React from 'react';
import { PassThrough } from 'node:stream';
import { render, type Instance } from 'ink';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ShenlanConfig } from '@shenlan/core';

const mocks = vi.hoisted(() => ({ testConnectivity: vi.fn() }));

vi.mock('../keys.js', async importOriginal => ({
  ...await importOriginal<typeof import('../keys.js')>(),
  testConnectivity: mocks.testConnectivity,
}));
vi.mock('../hooks/useAgentLoop.js', () => ({
  useAgentLoop: vi.fn(),
  resolveConfirmResult: vi.fn(),
  invalidateActiveLoop: vi.fn(),
}));

const { App } = await import('../app.js');

// 每次挂载用独立配置对象：/keys 保存端点后会 reloadConfigInPlace 原地改写它，
// 共用同一对象会让上一个用例的状态漏进下一个用例。
const makeConfig = (): ShenlanConfig => ({
  model: { baseUrl: 'https://api.deepseek.com', apiKey: 'test-key', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'auto', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
  onboarding: { done: true, tipsSeen: true },
});

let app: Instance | undefined;
let tmp = '';
let configDir = '';
let out = '';
const realConfigDir = process.env.SHENLAN_CONFIG_DIR;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

async function tick(ms = 40): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function mount(): Promise<{ stdin: PassThrough; output: () => string }> {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 });
  const chunks: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  app = render(React.createElement(App, {
    config: makeConfig(), model: 'deepseek-v4-flash', version: 'test', termWidth: 120, termHeight: 40,
    initialMessages: [],
    session: { id: 's', createdAt: new Date(0), messages: [], projectPath: '/p' },
    onboarding: false,
  }), { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false });
  await tick();
  return { stdin, output: () => Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '') };
}

/** 打开 /keys → ↓ 选 Qwen → Enter 进输入模式 */
async function openQwenInput(stdin: PassThrough): Promise<void> {
  stdin.write('/keys');
  await tick();
  stdin.write('\r');
  await tick();
  stdin.write('\x1b[B');
  await tick();
  stdin.write('\r');
  await tick();
}

function savedProviderKeys(): Record<string, string> {
  try {
    return (JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).providerKeys ?? {}) as Record<string, string>;
  } catch { return {}; }
}

function savedProviderBaseUrls(): Record<string, string> {
  try {
    return (JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).providerBaseUrls ?? {}) as Record<string, string>;
  } catch { return {}; }
}

/** 打开 /keys → ↓ 选 Qwen → e 进入端点编辑模式 */
async function openQwenEndpointEdit(stdin: PassThrough): Promise<void> {
  stdin.write('/keys');
  await tick();
  stdin.write('\r');
  await tick();
  stdin.write('\x1b[B');
  await tick();
  stdin.write('e');
  await tick();
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'shenlan-keys-ui-'));
  configDir = join(tmp, 'global');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(tmp, 'proj', '.shenlan'), { recursive: true });
  process.env.SHENLAN_CONFIG_DIR = configDir;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.QWEN_API_KEY;
  delete process.env.BAILIAN_API_KEY;
  delete process.env.SHENLAN_API_KEY;
  process.chdir(join(tmp, 'proj'));
  out = '';
  mocks.testConnectivity.mockReset();
  mocks.testConnectivity.mockResolvedValue({ ok: true, models: ['qwen-plus'] });
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  if (realConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
  else process.env.SHENLAN_CONFIG_DIR = realConfigDir;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('/keys 面板输入流程', () => {
  it('普通粘贴块 + Enter 写入 providerKeys.qwen', async () => {
    const { stdin } = await mount();
    await openQwenInput(stdin);
    stdin.write('sk-qwen-fixture-key');
    await tick();
    stdin.write('\r');
    await tick(200);
    expect(savedProviderKeys().qwen).toBe('sk-qwen-fixture-key');
  });

  it('bracketed paste（现代终端粘贴路径）不丢内容并能保存', async () => {
    const { stdin } = await mount();
    await openQwenInput(stdin);
    stdin.write(`${PASTE_START}sk-qwen-fixture-key${PASTE_END}`);
    await tick();
    stdin.write('\r');
    await tick(200);
    expect(savedProviderKeys().qwen).toBe('sk-qwen-fixture-key');
  });

  it('bracketed paste 带尾换行（剪贴板残留）也能保存', async () => {
    const { stdin } = await mount();
    await openQwenInput(stdin);
    stdin.write(`${PASTE_START}sk-qwen-fixture-key\n${PASTE_END}`);
    await tick();
    stdin.write('\r');
    await tick(200);
    expect(savedProviderKeys().qwen).toBe('sk-qwen-fixture-key');
  });

  it('配 key 后自动进入端点步骤：粘贴端点 + Enter 写好 key 与 providerBaseUrls', async () => {
    const { stdin, output } = await mount();
    await openQwenInput(stdin);              // 选 Qwen → Enter 进入 key 输入
    stdin.write('sk-qwen-fixture-key');
    await tick();
    stdin.write('\r');                       // 保存 key → 自动进入端点步骤
    await tick(300);
    const ws = 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode';
    stdin.write(`${PASTE_START}${ws}${PASTE_END}`);
    await tick();
    stdin.write('\r');
    await tick(300);
    expect(savedProviderKeys().qwen).toBe('sk-qwen-fixture-key');
    expect(savedProviderBaseUrls().qwen).toBe(ws);
    expect(output()).toContain('endpoint saved');
  });

  it('配 key 后端点步骤直接回车 = 用内置默认端点，不写覆盖', async () => {
    const { stdin, output } = await mount();
    await openQwenInput(stdin);
    stdin.write('sk-qwen-fixture-key');
    await tick();
    stdin.write('\r');
    await tick(300);
    stdin.write('\r');                     // 端点留空
    await tick(300);
    expect(savedProviderKeys().qwen).toBe('sk-qwen-fixture-key');
    expect(savedProviderBaseUrls().qwen).toBeUndefined();
    expect(output()).toContain('keeps the built-in default endpoint');
  });

  it('e 键编辑端点：bracketed paste + Enter 写入 providerBaseUrls.qwen', async () => {
    const { stdin, output } = await mount();
    await openQwenEndpointEdit(stdin);
    const ws = 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode';
    stdin.write(`${PASTE_START}${ws}${PASTE_END}`);
    await tick();
    stdin.write('\r');
    await tick(200);
    expect(savedProviderBaseUrls().qwen).toBe(ws);
    expect(output()).toContain('Qwen endpoint saved');
    // 保存后不污染 providerKeys
    expect(savedProviderKeys().qwen).toBeUndefined();
  });

  it('e 键非法端点给提示且不写配置', async () => {
    const { stdin, output } = await mount();
    await openQwenEndpointEdit(stdin);
    stdin.write('not-a-url');
    await tick();
    stdin.write('\r');
    await tick(200);
    expect(savedProviderBaseUrls().qwen).toBeUndefined();
    expect(output()).toContain('Endpoint must start with http');
  });

  it('空输入按 Enter 给提示而不是静默返回', async () => {
    const { stdin, output } = await mount();
    await openQwenInput(stdin);
    stdin.write('\r');
    await tick(200);
    expect(output()).toContain('No API Key entered');
    expect(savedProviderKeys().qwen).toBeUndefined();
    out = output();
  });
});
