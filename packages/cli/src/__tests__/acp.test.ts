import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Frame {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

interface SessionEvent {
  sessionId: string;
  update?: { sessionUpdate: string; content?: { text?: string }; toolCallId?: string; status?: string };
  toolCall?: { toolCallId: string; locations?: { path: string }[] };
}

interface InputItem {
  type?: string;
  role?: string;
  content?: { text?: string }[];
  output?: string;
}

const CLI = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const DEV_CLI = fileURLToPath(new URL('../../../../scripts/shenlan-dev.mjs', import.meta.url));

class AcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames: Frame[] = [];
  readonly invalidLines: string[] = [];
  private stderr = '';
  private nextId = 0;

  constructor(cwd: string, baseUrl: string, entry = CLI) {
    this.child = spawn(process.execPath, [entry, 'acp'], {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        HOME: cwd,
        USERPROFILE: cwd,
        XDG_DATA_HOME: join(cwd, 'data'),
        LOCALAPPDATA: join(cwd, 'data'),
        APPDATA: join(cwd, 'config'),
        SHENLAN_CONFIG_DIR: join(cwd, 'config'),
        SHENLAN_API_KEY: 'fixture-key',
        SHENLAN_BASE_URL: baseUrl,
      },
    });
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => { this.stderr += text; });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      try {
        this.frames.push(JSON.parse(line) as Frame);
      } catch {
        this.invalidLines.push(line);
      }
    });
  }

  send(frame: Frame): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  }

  request(method: string, params: unknown): Promise<Frame> {
    const id = ++this.nextId;
    this.send({ id, method, params });
    return this.waitFor(frame => frame.id === id && frame.method === undefined, `${method} (${id})`);
  }

  async waitFor(predicate: (frame: Frame) => boolean, label = 'an ACP notification'): Promise<Frame> {
    return vi.waitFor(() => {
      expect(this.invalidLines, 'stdout must contain only ACP frames').toEqual([]);
      const frame = this.frames.find(predicate);
      expect(frame, `expected ${label}, received ${this.frames.map(item => item.method ?? item.id).join(', ')}\n${this.stderr}`).toBeDefined();
      return frame!;
    }, { timeout: 15000 });
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 1000);
      this.child.stdin.end();
    });
  }
}

function streamedUpdate(frame: Frame, sessionId: string, kind: string, text?: string): boolean {
  const params = frame.params as SessionEvent | undefined;
  return frame.method === 'session/update' && params?.sessionId === sessionId
    && params.update?.sessionUpdate === kind && (text === undefined || params.update.content?.text === text);
}

async function startModel(): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw) as { stream?: boolean; input: InputItem[] };
    const messages = body.input.filter(item => item.role === 'user');
    const prompt = messages.at(-1)?.content?.map(part => part.text ?? '').join('') ?? '';
    const assistant = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    if (!body.stream) {
      const text = raw.includes('Shenlan Auto permission assessor') ? '{"verdict":"ask"}' : 'general';
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ status: 'completed', output: [assistant(text)] }));
      return;
    }
    response.setHeader('Content-Type', 'text/event-stream');
    const emit = (type: string, value: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    const latestUser = body.input.map(item => item.role).lastIndexOf('user');
    const result = body.input.slice(latestUser + 1).find(item => item.type === 'function_call_output');
    const reading = prompt === 'Read workspace marker';
    if ((reading || prompt.startsWith('Write ')) && !result) {
      const file = prompt.includes('cancelled') ? 'cancelled.txt' : 'proof.txt';
      emit('response.completed', { response: { status: 'completed', output: [{
        type: 'function_call', call_id: 'fixture-call', name: reading ? 'read' : 'write',
        arguments: JSON.stringify(reading ? { file_path: 'marker.txt' } : { file_path: file, content: 'fixture' }),
      }] } });
    } else {
      const text = prompt === 'Recall' ? `History: ${messages[0]?.content?.[0]?.text}`
        : reading ? (result?.output?.match(/(alpha|beta) workspace marker/)?.[0] ?? 'Marker missing')
        : prompt === 'Hold stream' ? 'Hold started' : `Reply: ${prompt}`;
      emit('response.output_text.delta', { delta: text });
      if (prompt === 'Hold stream') return;
      emit('response.completed', { response: { status: 'completed', output: [assistant(text)] } });
    }
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

describe('shenlan acp stdio', () => {
  let root: string;
  let clients: AcpClient[];
  let model: Server;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'shenlan-acp-test-'));
    clients = [];
    model = await startModel();
  });

  afterEach(async () => {
    await Promise.all(clients.map(client => client.close()));
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  function connect(entry = CLI): AcpClient {
    const client = new AcpClient(root, `http://127.0.0.1:${(model.address() as AddressInfo).port}`, entry);
    clients.push(client);
    return client;
  }

  it('negotiates ACP v1 and advertises session restore', async () => {
    const client = connect();
    const response = await client.request('initialize', { protocolVersion: 1 });
    expect(response.result).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: 'shenlan' },
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, delete: {} } },
    });
  }, 20000);

  it('reports configured model options, switches models and effort, and deletes sessions', async () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({
      language: 'en',
      providerKeys: { deepseek: 'ds-key', openai: 'oa-key' },
      routing: { policy: 'manual', lockedModel: 'deepseek-v4-flash' },
    }), 'utf8');
    const client = connect();
    await client.request('initialize', { protocolVersion: 1 });
    const cwd = join(root, 'models-workspace');
    mkdirSync(cwd);
    const created = await client.request('session/new', { cwd, mcpServers: [] });
    const createdResult = created.result as {
      sessionId: string;
      configOptions: { id: string; category?: string; currentValue: string; options: { value: string }[] }[];
    };
    const modelOption = createdResult.configOptions.find(opt => opt.id === 'model');
    expect(modelOption?.currentValue).toBe('deepseek-v4-flash');
    expect(modelOption?.options.some(opt => opt.value === 'auto')).toBe(true);
    expect(modelOption?.options.some(opt => opt.value === 'gpt-6.2-astra')).toBe(true);

    const switched = await client.request('session/set_config_option', {
      sessionId: createdResult.sessionId,
      configId: 'model',
      value: 'gpt-6.2-astra',
    });
    const switchedOptions = (switched.result as {
      configOptions: { id: string; currentValue: string; options: { value: string }[] }[];
    }).configOptions;
    expect(switchedOptions.find(opt => opt.id === 'model')?.currentValue).toBe('gpt-6.2-astra');
    expect(switchedOptions.find(opt => opt.id === 'thought_level')?.options.some(opt => opt.value === 'high')).toBe(true);

    const effortSwitched = await client.request('session/set_config_option', {
      sessionId: createdResult.sessionId,
      configId: 'thought_level',
      value: 'high',
    });
    const effortOptions = (effortSwitched.result as {
      configOptions: { id: string; currentValue: string }[];
    }).configOptions;
    expect(effortOptions.find(opt => opt.id === 'thought_level')?.currentValue).toBe('high');

    const invalid = await client.request('session/set_config_option', {
      sessionId: createdResult.sessionId,
      configId: 'model',
      value: 'nonexistent-model',
    });
    expect(invalid.error?.code).toBe(-32602);

    expect((await client.request('session/delete', { sessionId: createdResult.sessionId })).result).toEqual({});
    const loaded = await client.request('session/load', {
      sessionId: createdResult.sessionId,
      cwd,
      mcpServers: [],
    });
    expect(loaded.error?.code).toBe(-32002);
  }, 30000);

  it('negotiates ACP v1 through shenlan-dev launcher', async () => {
    const client = connect(DEV_CLI);
    const response = await client.request('initialize', { protocolVersion: 1 });
    expect(response.result).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: 'shenlan' },
      agentCapabilities: { loadSession: true },
    });
  }, 30000);

  async function createSession(client: AcpClient, cwd: string): Promise<string> {
    const { result } = await client.request('session/new', { cwd, mcpServers: [] });
    expect(result).toMatchObject({ sessionId: expect.any(String) });
    return (result as { sessionId: string }).sessionId;
  }

  function prompt(client: AcpClient, sessionId: string, text: string): Promise<Frame> {
    return client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  }

  it('streams multiple turns in independent workspaces and restores history in a fresh process', async () => {
    const client = connect();
    await client.request('initialize', { protocolVersion: 1 });
    const firstDir = join(root, 'first');
    const secondDir = join(root, 'second');
    mkdirSync(firstDir);
    mkdirSync(secondDir);
    writeFileSync(join(firstDir, 'marker.txt'), 'alpha workspace marker', 'utf8');
    writeFileSync(join(secondDir, 'marker.txt'), 'beta workspace marker', 'utf8');
    const [first, second] = await Promise.all([createSession(client, firstDir), createSession(client, secondDir)]);
    expect(first).not.toBe(second);
    const turns = await Promise.all([prompt(client, first, 'First workspace'), prompt(client, second, 'Second workspace')]);
    expect(turns.map(turn => turn.result)).toEqual([{ stopReason: 'end_turn' }, { stopReason: 'end_turn' }]);
    expect(client.frames.some(frame => streamedUpdate(frame, first, 'agent_message_chunk', 'Reply: First workspace'))).toBe(true);
    expect(client.frames.some(frame => streamedUpdate(frame, second, 'agent_message_chunk', 'Reply: Second workspace'))).toBe(true);
    await Promise.all([prompt(client, first, 'Read workspace marker'), prompt(client, second, 'Read workspace marker')]);
    expect(client.frames.some(frame => streamedUpdate(frame, first, 'agent_message_chunk', 'alpha workspace marker'))).toBe(true);
    expect(client.frames.some(frame => streamedUpdate(frame, second, 'agent_message_chunk', 'beta workspace marker'))).toBe(true);

    const reopened = connect();
    await reopened.request('initialize', { protocolVersion: 1 });
    const busy = await reopened.request('session/load', { sessionId: first, cwd: firstDir, mcpServers: [] });
    expect(busy.error?.code).toBe(-32600);
    expect((await client.request('session/close', { sessionId: first })).result).toEqual({});
    const wrong = await reopened.request('session/load', { sessionId: first, cwd: secondDir, mcpServers: [] });
    expect(wrong.error?.code).toBe(-32002);
    const loaded = await reopened.request('session/load', { sessionId: first, cwd: firstDir, mcpServers: [] });
    expect(loaded.error).toBeUndefined();
    expect(reopened.frames.some(frame => streamedUpdate(frame, first, 'user_message_chunk', 'First workspace'))).toBe(true);
    expect((await prompt(reopened, first, 'Recall')).result).toEqual({ stopReason: 'end_turn' });
    expect(reopened.frames.some(frame => streamedUpdate(frame, first, 'agent_message_chunk', 'History: First workspace'))).toBe(true);
  }, 30000);

  it('reports tool events, respects refusal and consent, and can prompt again after cancellation', async () => {
    const client = connect();
    await client.request('initialize', { protocolVersion: 1 });
    const cwd = join(root, 'workspace');
    mkdirSync(cwd);
    const sessionId = await createSession(client, cwd);
    const denied = prompt(client, sessionId, 'Write denied');
    const firstRequest = await client.waitFor(frame => frame.method === 'session/request_permission');
    expect(firstRequest.params).toMatchObject({ sessionId, toolCall: { toolCallId: expect.any(String), locations: [{ path: expect.stringContaining('proof.txt') }] } });
    client.send({ id: firstRequest.id, result: { outcome: { outcome: 'selected', optionId: 'deny' } } });
    expect((await denied).result).toEqual({ stopReason: 'end_turn' });
    expect(existsSync(join(cwd, 'proof.txt'))).toBe(false);

    const approved = prompt(client, sessionId, 'Write approved');
    const secondRequest = await client.waitFor(frame => frame.method === 'session/request_permission' && frame !== firstRequest);
    expect((secondRequest.params as SessionEvent).toolCall?.toolCallId).not.toBe((firstRequest.params as SessionEvent).toolCall?.toolCallId);
    client.send({ id: secondRequest.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    expect((await approved).result).toEqual({ stopReason: 'end_turn' });
    expect(readFileSync(join(cwd, 'proof.txt'), 'utf8')).toBe('fixture');
    expect(client.frames.some(frame => streamedUpdate(frame, sessionId, 'tool_call_update'))).toBe(true);

    const pendingPermission = prompt(client, sessionId, 'Write cancelled');
    const cancelledRequest = await client.waitFor(frame => frame.method === 'session/request_permission' && frame !== firstRequest && frame !== secondRequest);
    client.send({ method: 'session/cancel', params: { sessionId } });
    expect((await pendingPermission).result).toEqual({ stopReason: 'cancelled' });
    expect(existsSync(join(cwd, 'cancelled.txt'))).toBe(false);
    const cancelledToolId = (cancelledRequest.params as SessionEvent).toolCall?.toolCallId;
    expect(client.frames.some(frame => {
      const update = (frame.params as SessionEvent | undefined)?.update;
      return update?.toolCallId === cancelledToolId && update?.status === 'failed';
    })).toBe(true);

    const turn = prompt(client, sessionId, 'Hold stream');
    await client.waitFor(frame => streamedUpdate(frame, sessionId, 'agent_message_chunk', 'Hold started'));
    client.send({ method: 'session/cancel', params: { sessionId } });
    expect((await turn).result).toEqual({ stopReason: 'cancelled' });
    expect((await prompt(client, sessionId, 'After cancellation')).result).toEqual({ stopReason: 'end_turn' });
  }, 30000);
});
