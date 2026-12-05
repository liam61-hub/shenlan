import { afterEach, describe, expect, it, vi } from 'vitest';
import { chat, chatStream, type Message } from '../provider.js';
import type { ModelConfig } from '../config.js';

const AK = 'fixture-anthropic-key';
const GK = 'fixture-gemini-key';

const anthropicConfig: ModelConfig = {
  baseUrl: 'https://api.anthropic.com',
  apiKey: AK,
  model: 'claude-sonnet-latest',
  maxTokens: 4096,
  protocol: 'anthropic',
};

const geminiConfig: ModelConfig = {
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiKey: GK,
  model: 'gemini-2.5-pro',
  maxTokens: 4096,
  protocol: 'gemini',
};

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('native provider protocols', () => {
  it('streams Anthropic Messages text, tool calls and token usage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":12,"cache_read_input_tokens":3}}}\n\n',
      'event: content_block_start\ndata: {"index":0,"content_block":{"type":"text","text":"Found: "}}\n\n',
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"text_delta","text":"matches"}}\n\n',
      'event: content_block_start\ndata: {"index":1,"content_block":{"type":"tool_use","id":"tool-1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"README.md\\"}"}}\n\n',
      'event: message_delta\ndata: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
      'event: message_stop\ndata: {}\n\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);
    let result: Message | undefined;
    let usage: { promptTokens: number; completionTokens: number } | undefined;
    const callbacks = {
      onToken: vi.fn(),
      onToolCall: vi.fn(),
      onComplete: (message: Message, currentUsage?: typeof usage) => { result = message; usage = currentUsage; },
      onError: (error: Error) => { throw error; },
    };

    await chatStream(anthropicConfig, [
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: 'Read the README.' },
    ], [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], callbacks);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(new Headers(init.headers).get('x-api-key')).toBe('fixture-anthropic-key');
    expect(new Headers(init.headers).get('anthropic-version')).toBe('2023-06-01');
    expect(body.system).toBe('Be helpful.');
    expect(body.tools).toEqual([expect.objectContaining({ name: 'read_file', input_schema: expect.any(Object) })]);
    expect(result?.tool_calls?.[0]?.function).toEqual({ name: 'read_file', arguments: '{"path":"README.md"}' });
    expect(callbacks.onToken).toHaveBeenCalledWith('matches');
    expect(usage).toEqual(expect.objectContaining({ promptTokens: 15, completionTokens: 7 }));
  });

  it('uses Gemini function declarations and parses streamed function calls', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      `data: ${JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [
            { text: 'I will inspect the file.' },
            { functionCall: { id: 'call-1', name: 'read_file', args: { path: 'README.md' } }, thoughtSignature: 'b3BhcXVl' },
          ] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6 },
      })}\n\n`,
    ]));
    vi.stubGlobal('fetch', fetchMock);
    let result: Message | undefined;
    let usage: { promptTokens: number; completionTokens: number } | undefined;

    await chatStream(geminiConfig, [{ role: 'user', content: 'Read the README.' }], [
      { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ], {
      onToken: vi.fn(),
      onComplete: (message, currentUsage) => { result = message; usage = currentUsage; },
      onError: error => { throw error; },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(new Headers(init.headers).get('x-goog-api-key')).toBe('fixture-gemini-key');
    expect(body.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: 'read_file' })] }]);
    expect(result?.tool_calls?.[0]?.function).toEqual({ name: 'read_file', arguments: '{"path":"README.md"}' });
    expect(usage).toEqual(expect.objectContaining({ promptTokens: 10, completionTokens: 6 }));

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Done.' }] } }],
    })));
    await chat(geminiConfig, [
      { role: 'user', content: 'Read the README.' },
      JSON.parse(JSON.stringify(result)),
      { role: 'tool', name: 'read_file', tool_call_id: 'call-1', content: 'README content' },
    ]);
    const followup = JSON.parse(String(fetchMock.mock.calls[1]![1].body));
    expect(followup.contents[1].parts[0]).toMatchObject({
      functionCall: { id: 'call-1', name: 'read_file' }, thoughtSignature: 'b3BhcXVl',
    });
  });

  it('maps non-streaming native responses to the shared ChatResponse shape', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'msg-1',
      model: 'claude-sonnet-latest',
      content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const response = await chat(anthropicConfig, [{ role: 'user', content: 'Hi' }]);

    expect(response.choices[0]?.message.content).toBe('Done.');
    expect(response.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  });

  it('groups parallel Anthropic tool results into one user message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'msg-2', model: anthropicConfig.model, content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(anthropicConfig, [
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
        { id: 'call-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call-1', name: 'read_file', content: 'first result' },
      { role: 'tool', tool_call_id: 'call-2', name: 'read_file', content: 'second result' },
    ]);

    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]).toEqual({ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'call-1', content: 'first result' },
      { type: 'tool_result', tool_use_id: 'call-2', content: 'second result' },
    ] });
  });

  it('groups parallel Gemini function results and omits empty assistant text parts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Done.' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(geminiConfig, [
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
        { id: 'call-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call-1', name: 'read_file', content: 'first result' },
      { role: 'tool', tool_call_id: 'call-2', name: 'read_file', content: 'second result' },
    ]);

    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as { contents: Array<Record<string, unknown>> };
    expect(body.contents).toHaveLength(2);
    expect(body.contents[0]).toEqual({ role: 'model', parts: [
      { functionCall: { id: 'call-1', name: 'read_file', args: { path: 'a' } } },
      { functionCall: { id: 'call-2', name: 'read_file', args: { path: 'b' } } },
    ] });
    expect(body.contents[1]).toEqual({ role: 'user', parts: [
      { functionResponse: { id: 'call-1', name: 'read_file', response: { content: 'first result' } } },
      { functionResponse: { id: 'call-2', name: 'read_file', response: { content: 'second result' } } },
    ] });
  });
});
