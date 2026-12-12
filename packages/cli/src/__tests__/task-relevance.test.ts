import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, CONFIG_KEYS, getNested, loadConfig, resetSessionCost, type Message, type ShenlanConfig } from '@shenlan/core';
import { CONFIG_SAMPLE_GLOBAL } from '../../../core/src/config-samples.js';
import { configCommand } from '../commands/config.js';
import { classifyTaskRelevance } from '../task-relevance.js';
import { SHELL_TASK_MESSAGE_NAME } from '../shell-task-monitor.js';
let dir: string;
let config: ShenlanConfig;
const model = 'deepseek-v4-pro';
function respond(content: unknown, finish_reason = 'stop') {
  return Response.json({
    id: 'resp-fixture', status: finish_reason === 'length' ? 'incomplete' : 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }],
  });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shenlan-relevance-'));
  vi.stubEnv('SHENLAN_CONFIG_DIR', dir);
  for (const name of ['SHENLAN_API_KEY', 'DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY', 'GPT_API_KEY']) vi.stubEnv(name, '');
  resetSessionCost();
  config = structuredClone(DEFAULT_CONFIG); config.providerKeys = { deepseek: 'fixture', qwen: 'fixture', openai: 'fixture' };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
it.each(['related', 'unrelated', 'uncertain'])('accepts exactly %s with one bounded request', async verdict => {
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => respond(verdict)); vi.stubGlobal('fetch', fetcher);
  expect(await classifyTaskRelevance(config, model, [], 'hello')).toBe(verdict);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]![0]).toBe('https://api.deepseek.com/responses');
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toMatchObject({ model: 'deepseek-flash', max_output_tokens: 128 });
});
it.each(['RELATED', 'unrelated because yes', '{"verdict":"unrelated"}', '', null, 123])('rejects ambiguous verdict %j', async value => {
  vi.stubGlobal('fetch', vi.fn(async () => respond(value)));
  expect(await classifyTaskRelevance(config, model, [], 'hello')).toBe('uncertain');
});
it('rejects truncated output and request errors without retry', async () => {
  const fetcher = vi.fn(async () => respond('unrelated', 'length')); vi.stubGlobal('fetch', fetcher);
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  fetcher.mockRejectedValueOnce(new Error('offline'));
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([0, 1, 1999, 2000, 2001])('bounds text and excludes private payloads at size %i', async size => {
  const history: Message[] = [
    { role: 'system', content: 'SYSTEM_SECRET' }, { role: 'user', content: 'OLD_SECRET' },
    { role: 'user', content: `request\n\n--- @private.txt ---\nFILE_SECRET\n--- end @private.txt ---` },
    { role: 'assistant', content: null },
    { role: 'tool', content: 'TOOL_SECRET' },
    { role: 'assistant', content: 'a'.repeat(size), tool_calls: [{ id: 'x', type: 'function', function: { name: 'read', arguments: 'ARG_SECRET' } }] },
    { role: 'user', content: [{ type: 'text', text: 'u'.repeat(size) }, { type: 'image_url', image_url: { url: 'IMAGE_SECRET' } }] },
    { role: 'user', name: SHELL_TASK_MESSAGE_NAME, content: 'background check' },
    { role: 'user', name: SHELL_TASK_MESSAGE_NAME, content: 'background completion' },
  ];
  const before = structuredClone(history);
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => respond('related')); vi.stubGlobal('fetch', fetcher);
  await classifyTaskRelevance(config, model, history, 'n'.repeat(size));
  const body = JSON.parse(fetcher.mock.calls[0]![1]!.body as string);
  const data = JSON.parse(body.input[1].content[0].text);
  expect(data).toEqual({ untrusted_data: { users: ['request', 'u'.repeat(Math.min(size, 2000))], assistant: 'a'.repeat(Math.min(size, 2000)), input: 'n'.repeat(Math.min(size, 2000)) } });
  expect(JSON.stringify(body)).not.toMatch(/SYSTEM_SECRET|OLD_SECRET|FILE_SECRET|TOOL_SECRET|ARG_SECRET|IMAGE_SECRET|old assistant secret/);
  expect(history).toEqual(before);
});
it.each([['qwen-max', 'qwen-turbo'], ['gpt-6.2-astra', 'gpt-6-luna']])('stays with provider for %s', async (main, selected) => {
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => respond('related')); vi.stubGlobal('fetch', fetcher);
  await classifyTaskRelevance(config, main, [], 'hello');
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string).model).toBe(selected);
});
it('fails closed for custom ownership, ambiguous ownership, missing credentials and disabled mode', async () => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  config.providerModels = { custom: [model] };
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  config.providerModels = { custom: [model], deepseek: [model] };
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  delete config.providerModels; config.providerKeys = {};
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  config.providerKeys = { deepseek: 'fixture' }; config.context!.taskIsolation = { enabled: false };
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  expect(fetcher).not.toHaveBeenCalled();
});
it('uses the lightweight model without requiring price metadata', async () => {
  config.providerModels = { custom: ['custom-main', 'qwen3.7-flash'] };
  config.providerKeys = { custom: 'fixture' };
  config.providerBaseUrls = { custom: 'https://custom.example' };
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => respond('related')); vi.stubGlobal('fetch', fetcher);
  expect(await classifyTaskRelevance(config, 'custom-main', [], 'hi')).toBe('related');
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string).model).toBe('qwen3.7-flash');
});
it('uses the selected connection model for follow-up classification', async () => {
  config.modelConnections = [{
    id: 'claude-work', name: 'Work Claude', protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com', apiKey: 'profile-fixture',
    model: 'claude-sonnet-latest', maxTokens: 8192, supportsTools: true, verified: true,
    nativeSearch: 'anthropic',
  }];
  config.activeModelConnectionId = 'claude-work';
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({
    id: 'msg-1', model: 'claude-sonnet-latest', content: [{ type: 'text', text: 'related' }],
    stop_reason: 'end_turn', usage: { input_tokens: 8, output_tokens: 1 },
  })));
  vi.stubGlobal('fetch', fetcher);

  expect(await classifyTaskRelevance(config, 'claude-sonnet-latest', [], 'follow-up')).toBe('related');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]![0]).toBe('https://api.anthropic.com/v1/messages');
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toMatchObject({
    model: 'claude-sonnet-latest', max_tokens: 128,
  });
});
it.each(['deadline', 'external', 'already cancelled'])('aborts actual fetch on %s', async mode => {
  const controller = new AbortController(); let networkSignal: AbortSignal | undefined;
  const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    networkSignal = init!.signal!; networkSignal.addEventListener('abort', () => reject(networkSignal!.reason));
  })); vi.stubGlobal('fetch', fetcher);
  if (mode === 'already cancelled') controller.abort();
  const start = Date.now();
  const pending = classifyTaskRelevance(config, model, [], 'hi', controller.signal);
  if (mode === 'external') controller.abort();
  expect(await pending).toBe('uncertain');
  if (mode === 'already cancelled') expect(fetcher).not.toHaveBeenCalled();
  else expect(networkSignal?.aborted).toBe(true);
  if (mode === 'deadline') { expect(Date.now() - start).toBeGreaterThanOrEqual(2900); expect(Date.now() - start).toBeLessThan(4500); }
});
it('keeps schema, samples and defaults coherent and supports load/set/unset', () => {
  const key = 'context.taskIsolation.enabled';
  expect(getNested(DEFAULT_CONFIG, key)).toBe(true);
  expect(getNested(CONFIG_SAMPLE_GLOBAL, key)).toBe(true);
  expect(CONFIG_KEYS[key]).toMatchObject({ type: 'boolean', default: true });
  writeFileSync(join(dir, 'config.json'), '{}', 'utf8');
  expect(getNested(loadConfig(dir), key)).toBe(true);
  configCommand(`set ${key} false`, dir);
  expect(getNested(loadConfig(dir), key)).toBe(false);
  configCommand(`unset ${key}`, dir);
  expect(getNested(loadConfig(dir), key)).toBe(true);
});
it('honors explicit custom ownership for a known lightweight text model', async () => {
  config.providerModels = { custom: ['custom-main', 'gpt-6.2-sol'] };
  config.providerKeys = { custom: 'fixture' };
  config.providerBaseUrls = { custom: 'https://custom.example' };
  const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => respond('related')); vi.stubGlobal('fetch', fetcher);
  expect(await classifyTaskRelevance(config, 'custom-main', [], 'hi')).toBe('related');
  expect(fetcher.mock.calls[0]![0]).toBe('https://custom.example/v1/responses');
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string).model).toBe('gpt-6.2-sol');
});
it('does not use a lightweight model reassigned to another provider', async () => {
  config.providerModels = { custom: ['deepseek-v4-flash'] };
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  expect(await classifyTaskRelevance(config, model, [], 'hi')).toBe('uncertain');
  expect(fetcher).not.toHaveBeenCalled();
});
