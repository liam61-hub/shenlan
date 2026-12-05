import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, getSessionCost, resetSessionCost, type ShenlanConfig } from '@shenlan/core';
import { requestAuxiliary } from '../auxiliary-request.js';

const messages = [{ role: 'user' as const, content: 'hello' }];
const model = 'deepseek-v4-flash';
let config: ShenlanConfig;

function response(usage = true, actualModel = model): Response {
  return Response.json({
    id: 'auxiliary-test',
    model: actualModel,
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    ...(usage ? { usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } : {}),
  });
}

beforeEach(() => {
  vi.stubEnv('SHENLAN_API_KEY', '');
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  vi.stubGlobal('fetch', vi.fn(async () => response()));
  resetSessionCost();
  config = {
    ...DEFAULT_CONFIG,
    model: { ...DEFAULT_CONFIG.model, baseUrl: 'https://api.deepseek.com', model, apiKey: '', maxTokens: 8192 },
    providerKeys: { deepseek: 'fixture-only' },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('auxiliary request boundary', () => {
  it('skips requests without credentials', async () => {
    const fetcher = vi.mocked(fetch);
    config.providerKeys = {};
    await expect(requestAuxiliary(config, model, messages)).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('records API-reported usage once under the response model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(true, 'deepseek-v4-pro')));
    const result = await requestAuxiliary(config, model, messages);
    expect(result?.model).toBe('deepseek-v4-pro');
    expect(getSessionCost()).toMatchObject({ calls: 1, promptTokens: 10, completionTokens: 20 });
    expect(getSessionCost().byModel[0]?.model).toBe('deepseek-v4-pro');
  });

  it('counts a successful API request when the provider omits token usage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(false)));
    await requestAuxiliary(config, model, messages);
    expect(getSessionCost()).toMatchObject({ calls: 1, promptTokens: 0, completionTokens: 0 });
  });

  it('never fetches an already cancelled request', async () => {
    const fetcher = vi.mocked(fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(requestAuxiliary(config, model, messages, { signal: controller.signal })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not record usage after a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await expect(requestAuxiliary(config, model, messages)).rejects.toThrow('offline');
    expect(getSessionCost().calls).toBe(0);
  });

  it.each(['deadline', 'external'])('aborts an in-flight request on %s', async mode => {
    const controller = new AbortController();
    let requestSignal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      requestSignal = init!.signal as AbortSignal;
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
    })));
    const pending = requestAuxiliary(config, model, messages, {
      timeoutMs: mode === 'deadline' ? 10 : 5_000,
      signal: controller.signal,
    });
    if (mode === 'external') controller.abort();
    await expect(pending).rejects.toThrow();
    expect(requestSignal.aborted).toBe(true);
    expect(getSessionCost().calls).toBe(0);
  });

  it('validates token and deadline bounds before fetching', async () => {
    const fetcher = vi.mocked(fetch);
    await expect(requestAuxiliary(config, model, messages, { maxTokens: 0 })).rejects.toThrow(RangeError);
    await expect(requestAuxiliary(config, model, messages, { timeoutMs: 0 })).rejects.toThrow(RangeError);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
