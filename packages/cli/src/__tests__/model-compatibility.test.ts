import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@shenlan/core';
import type { ModelConfig, ShenlanConfig } from '@shenlan/core';

type Check = 'text' | 'stream' | 'tools';
type Status = 'PASS' | 'FAIL' | 'SKIP';
interface Runtime {
  resolveModel: (provider: string, model: string) => ModelConfig | null;
  runCheck: (config: ModelConfig, check: Check) => Promise<void>;
}
interface MatrixModule {
  MODEL_MATRIX: Array<{ provider: string; model: string }>;
  CHECKS: Check[];
  resultExitCode: (statuses: Status[]) => number;
  resolveMatrixModel: (core: typeof import('@shenlan/core'), config: ShenlanConfig, provider: string, model: string, env: NodeJS.ProcessEnv) => ModelConfig | null;
  runCompatibility: (options: {
    env: NodeJS.ProcessEnv;
    loadRuntime: () => Promise<Runtime>;
    writeLine: (line: string) => void;
  }) => Promise<number>;
}
interface ChecksModule {
  runCheck: (config: ModelConfig, check: Check) => Promise<void>;
}
const matrixUrl = new URL('../../e2e/model_compatibility.mjs', import.meta.url).href;
const checksUrl = new URL('../../e2e/model_compatibility_checks.mjs', import.meta.url).href;
const matrix = async (): Promise<MatrixModule> => {
  try {
    return await import(/* @vite-ignore */ matrixUrl) as MatrixModule;
  } catch (error) {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    throw new Error(`Failed to import compatibility matrix from ${matrixUrl}: ${detail}`);
  }
};
const checks = (): Promise<ChecksModule> => import(/* @vite-ignore */ checksUrl);
const servers: Server[] = [];

interface RequestBody {
  model: string;
  stream: boolean;
  max_output_tokens: number;
  input: Array<Record<string, unknown>>;
  tools?: Array<{ name: string }>;
}
async function mockEndpoint(reply: (body: RequestBody, response: ServerResponse) => void) {
  const requests: RequestBody[] = [];
  const paths: string[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as RequestBody;
    requests.push(body);
    paths.push(request.url ?? '');
    reply(body, response);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock port');
  const config: ModelConfig = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'fixture-only', model: 'deepseek-v4-flash', maxTokens: 2048,
  };
  return { config, requests, paths };
}
function jsonReply(response: ServerResponse, content: string) {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ id: 'fixture-response', status: 'completed', output: [{
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }],
  }] }));
}
function sseReply(response: ServerResponse, deltas: Array<{ event: string; data: Record<string, unknown> }>, output: Record<string, unknown>[] = []) {
  response.setHeader('Content-Type', 'text/event-stream');
  const text = deltas.map(({ event, data }) => `event: ${String(event)}\ndata: ${JSON.stringify(data)}\n\n`).join('')
    + `event: response.completed\ndata: ${JSON.stringify({ response: { id: 'fixture-stream-response', status: 'completed', output } })}\n\n`;
  response.write(text.slice(0, 13));
  response.end(text.slice(13) + 'data: [DONE]\n\n');
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

describe('compatibility evidence and opt-in', () => {
  it('uses provider-scoped credentials rather than forwarding a generic fallback across providers', async () => {
    const { resolveMatrixModel } = await matrix();
    const config = { ...core.DEFAULT_CONFIG, providerKeys: { qwen: 'scoped-only' } };
    expect(resolveMatrixModel(core, config, 'deepseek', 'deepseek-v4-flash', { SHENLAN_API_KEY: 'generic-only' })).toBeNull();
    expect(resolveMatrixModel(core, config, 'qwen', 'qwen-plus', { SHENLAN_API_KEY: 'generic-only' })?.apiKey).toBe('scoped-only');
    expect(resolveMatrixModel(core, config, 'openai', 'gpt-6.2-sol', { GPT_API_KEY: 'alias-only' })?.apiKey).toBe('alias-only');
  });
  it('rejects a model reassigned to a different provider instead of mixing keys and endpoints', async () => {
    const { resolveMatrixModel } = await matrix();
    const config = { ...core.DEFAULT_CONFIG, providerKeys: { deepseek: 'fixture-only' }, providerModels: { other: ['deepseek-v4-flash'] } };
    expect(() => resolveMatrixModel(core, config, 'deepseek', 'deepseek-v4-flash', {})).toThrow('Provider assignment does not match matrix');
  });
  it.each([undefined, '', '0', 'false', 'true', 'yes'])('requires exact live opt-in, value %s', async value => {
    const { runCompatibility } = await matrix();
    const loadRuntime = vi.fn();
    const output: string[] = [];
    const code = await runCompatibility({ env: { SHENLAN_E2E_LIVE: value }, loadRuntime, writeLine: line => output.push(line) });
    expect(code).toBe(77);
    expect(loadRuntime).not.toHaveBeenCalled();
    expect(output.filter(line => line.includes(': SKIP'))).toHaveLength(9);
    expect(output.join('\n')).not.toContain(': PASS');
  });

  it('skips only unconfigured providers and continues after failed checks without exposing errors', async () => {
    const { runCompatibility } = await matrix();
    const output: string[] = [];
    const runCheck = vi.fn(async (_config: ModelConfig, check: Check) => {
      if (check === 'stream') throw new Error('private-body credential-sentinel');
    });
    const code = await runCompatibility({
      env: { SHENLAN_E2E_LIVE: '1' }, writeLine: line => output.push(line),
      loadRuntime: async () => ({
        resolveModel: (provider, model) => provider === 'qwen' ? null : { baseUrl: 'http://localhost', apiKey: 'fixture-only', model, maxTokens: 2048 },
        runCheck,
      }),
    });
    expect(code).toBe(1);
    expect(runCheck).toHaveBeenCalledTimes(6);
    expect(output.filter(line => line.includes(': SKIP'))).toHaveLength(3);
    expect(output.filter(line => line.includes(': FAIL'))).toHaveLength(2);
    expect(output.filter(line => line.includes(': PASS'))).toHaveLength(4);
    expect(output.join('\n')).not.toMatch(/private-body|credential-sentinel|fixture-only/);
  });

  it('does not turn missing credentials or setup failures into PASS', async () => {
    const { runCompatibility } = await matrix();
    for (const [resolveModel, expectedCode] of [[() => null, 77], [() => { throw new Error('private-config'); }, 1]] as const) {
      const output: string[] = [];
      const runCheck = vi.fn();
      const code = await runCompatibility({ env: { SHENLAN_E2E_LIVE: '1' }, writeLine: line => output.push(line), loadRuntime: async () => ({ resolveModel, runCheck }) });
      expect(code).toBe(expectedCode);
      expect(runCheck).not.toHaveBeenCalled();
      expect(output.join('\n')).not.toMatch(/: PASS|private-config/);
    }
  });

  it('reports build/config loading failures for every row', async () => {
    const { runCompatibility } = await matrix();
    const output: string[] = [];
    const code = await runCompatibility({ env: { SHENLAN_E2E_LIVE: '1' }, writeLine: line => output.push(line), loadRuntime: async () => { throw new Error('private setup error'); } });
    expect(code).toBe(1);
    expect(output.filter(line => line.includes(': FAIL'))).toHaveLength(9);
    expect(output.join('\n')).not.toContain('private setup error');
  });

  it('reports success only after all configured checks have run', async () => {
    const { runCompatibility } = await matrix();
    const runCheck = vi.fn(async () => {});
    const output: string[] = [];
    const code = await runCompatibility({ env: { SHENLAN_E2E_LIVE: '1' }, writeLine: line => output.push(line), loadRuntime: async () => ({ resolveModel: (_provider, model) => ({ model, baseUrl: 'http://localhost', apiKey: 'fixture-only', maxTokens: 2048 }), runCheck }) });
    expect(code).toBe(0);
    expect(runCheck).toHaveBeenCalledTimes(9);
    expect(output.filter(line => line.includes(': PASS'))).toHaveLength(9);
  });

  it('keeps both standalone live scripts disabled when opt-in is zero', () => {
    for (const script of ['model_compatibility.mjs', 'vision_e2e.mjs']) {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../../e2e/${script}`, import.meta.url))], {
        env: { ...process.env, SHENLAN_E2E_LIVE: '0', SHENLAN_BASE_URL: 'http://127.0.0.1:1', SHENLAN_API_KEY: '', QWEN_API_KEY: 'fixture-only' },
        encoding: 'utf-8', timeout: 10_000,
      });
      expect(result.status).toBe(77);
      expect(result.stdout).toContain('SKIP:');
    }
  });

  it('executes a linked script entry point instead of silently exiting successfully', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'shenlan-linked-matrix-'));
    try {
      const linked = join(scratch, 'e2e');
      symlinkSync(fileURLToPath(new URL('../../e2e', import.meta.url)), linked, 'junction');
      const result = spawnSync(process.execPath, [join(linked, 'model_compatibility.mjs')], {
        env: { ...process.env, SHENLAN_E2E_LIVE: '0' }, encoding: 'utf-8', timeout: 10_000,
      });
      expect(result.status).toBe(77);
      expect(result.stdout).toContain('0 PASS, 0 FAIL, 9 SKIP');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('exhaustively preserves FAIL precedence for every three-result combination', async () => {
    const { resultExitCode } = await matrix();
    const statuses: Status[] = ['PASS', 'FAIL', 'SKIP'];
    for (const a of statuses) for (const b of statuses) for (const c of statuses) {
      const rows = [a, b, c];
      expect(resultExitCode(rows)).toBe(rows.includes('FAIL') ? 1 : rows.every(s => s === 'SKIP') ? 77 : 0);
    }
  });
  it('adding a skipped result never changes an existing evidence outcome', async () => {
    const { resultExitCode } = await matrix();
    for (const rows of [[], ['PASS'], ['FAIL'], ['SKIP'], ['PASS', 'SKIP']] as Status[][]) {
      expect(resultExitCode([...rows, 'SKIP'])).toBe(resultExitCode(rows));
    }
  });
  it('permuting evidence never changes its exit code', async () => {
    const { resultExitCode, MODEL_MATRIX, CHECKS } = await matrix();
    expect(new Set(MODEL_MATRIX.map(row => row.provider))).toEqual(new Set(['deepseek', 'qwen', 'openai']));
    expect(CHECKS).toEqual(['text', 'stream', 'tools']);
    for (const rows of [['PASS', 'FAIL', 'SKIP'], ['PASS', 'SKIP'], ['SKIP', 'SKIP']] as Status[][]) {
      expect(resultExitCode([...rows].reverse())).toBe(resultExitCode(rows));
    }
  });
});

describe('compatibility probes through the real core HTTP provider', () => {
  it.each(['text', 'stream'] as Check[])('verifies %s and rejects empty output', async check => {
    const { runCheck } = await checks();
    let empty = false;
    const { config, requests, paths } = await mockEndpoint((_body, response) => {
      if (check === 'stream') sseReply(response, [
        { event: 'response.output_text.delta', data: { delta: empty ? '' : 'SHENLAN_' } },
        { event: 'response.output_text.delta', data: { delta: empty ? '' : 'OK' } },
      ], [{ type: 'message', content: [{ type: 'output_text', text: empty ? '' : 'SHENLAN_OK' }] }]);
      else jsonReply(response, empty ? '' : 'SHENLAN_OK');
    });
    await expect(runCheck(config, check)).resolves.toBeUndefined();
    expect(requests[0]).toMatchObject({ model: config.model, stream: check === 'stream', max_output_tokens: 2048 });
    expect(requests[0]).not.toHaveProperty('messages');
    empty = true;
    await expect(runCheck(config, check)).rejects.toThrow();
    expect(paths).toEqual(['/v1/responses', '/v1/responses']);
    expect(paths).not.toContain('/v1/chat/completions');
  });
  it('validates fragmented tool arguments and sends the corresponding tool result back', async () => {
    const { runCheck } = await checks();
    const { config, requests, paths } = await mockEndpoint((body, response) => {
      if (body.stream) sseReply(response, [
        { event: 'response.output_item.added', data: { item: { type: 'function_call', id: 'item-1', call_id: 'probe-call', name: 'compat_echo', arguments: '' } } },
        { event: 'response.function_call_arguments.delta', data: { item_id: 'item-1', call_id: 'probe-call', delta: '{"value":' } },
        { event: 'response.function_call_arguments.delta', data: { item_id: 'item-1', call_id: 'probe-call', delta: '"SHENLAN_TOOL_OK"}' } },
      ], [{ type: 'function_call', id: 'item-1', call_id: 'probe-call', name: 'compat_echo', arguments: '{"value":"SHENLAN_TOOL_OK"}' }]);
      else jsonReply(response, 'SHENLAN_TOOL_OK');
    });
    await runCheck(config, 'tools');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools?.[0]?.name).toBe('compat_echo');
    expect(requests[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'probe-call', name: 'compat_echo', arguments: '{"value":"SHENLAN_TOOL_OK"}' }));
    expect(requests[1]?.input).toContainEqual({ type: 'function_call_output', call_id: 'probe-call', output: 'SHENLAN_TOOL_OK' });
    expect(requests.every(request => !('messages' in request))).toBe(true);
    expect(paths).toEqual(['/v1/responses', '/v1/responses']);
  });
  it.each([[], [{ event: 'response.output_item.added', data: { item: { type: 'function_call', id: 'bad', call_id: 'bad-call', name: 'compat_echo', arguments: '{broken' } } }], [{ event: 'response.output_item.added', data: { item: { type: 'function_call', id: 'wrong', call_id: 'wrong-call', name: 'other', arguments: '{"value":"SHENLAN_TOOL_OK"}' } } }]].map(deltas => ({ deltas })))('rejects missing or invalid tool calls ($deltas)', async ({ deltas }) => {
    const { runCheck } = await checks();
    const { config, requests } = await mockEndpoint((_body, response) => sseReply(response, deltas));
    await expect(runCheck(config, 'tools')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
  it('rejects HTTP failures instead of reporting compatibility', async () => {
    const { runCheck } = await checks();
    const { config } = await mockEndpoint((_body, response) => { response.statusCode = 401; response.end('private provider response'); });
    await expect(runCheck(config, 'text')).rejects.toThrow();
    await expect(runCheck(config, 'stream')).rejects.toThrow();
  });

  it.each(['null', '[]', '{}', '{"value":"wrong"}', '{"value":"SHENLAN_TOOL_OK","extra":true}'])('rejects arguments outside the echo contract: %s', async args => {
    const { runCheck } = await checks();
    const { config, requests } = await mockEndpoint((_body, response) => sseReply(response, [{ event: 'response.output_item.added', data: { item: { type: 'function_call', id: 'item-1', call_id: 'probe-call', name: 'compat_echo', arguments: args } } }], [{ type: 'function_call', id: 'item-1', call_id: 'probe-call', name: 'compat_echo', arguments: args }]));
    await expect(runCheck(config, 'tools')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});
