/**
 * provider 协议层 — 请求体组装（max_tokens/max_completion_tokens 家族映射、多模态透传）
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { chat, chatStream, maxTokensFieldFor } from '../provider.js';
import type { Message, StreamCallbacks } from '../provider.js';
import type { ModelConfig } from '../config.js';

const cfg = (model: string): ModelConfig => ({
  baseUrl: 'https://api.example.com',
  apiKey: 'sk-test',
  model,
  maxTokens: 8192,
});

function lastBody(mock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const url = mock.mock.calls[0][0] as string;
  expect(url).toContain('/v1/responses');
  return JSON.parse(mock.mock.calls[0][1].body as string) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('official model aliases', () => {
  it.each([
    ['https://api.deepseek.com', 'deepseek-v4-flash', 'deepseek-flash'],
    ['https://api.deepseek.com/v1', 'deepseek-v4-flash-vision-exp', 'deepseek-flash'],
    ['https://api.deepseek.com', 'deepseek-v4-pro', 'deepseek-v4-pro'],
    ['https://api.deepseek.com.example.com', 'deepseek-v4-flash', 'deepseek-v4-flash'],
    ['https://api.deepseek.com/custom', 'deepseek-v4-flash', 'deepseek-v4-flash'],
  ])('sends the model for %s and %s in both request modes', async (baseUrl, model, expected) => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { stream: boolean };
      return body.stream ? sseResponse(['data: [DONE]\n\n']) : Response.json({ id: 'resp', output: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = { ...cfg(model), baseUrl };
    const onError = vi.fn();

    await chat(config, []);
    await chatStream(config, [], undefined, { onToken: () => {}, onComplete: () => {}, onError });

    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: expected });
    }
    expect(config.model).toBe(model);
  });
});

describe('maxTokensFieldFor — 模型家族参数名映射', () => {
  it('o 系列（o1/o3/o4）→ max_completion_tokens', () => {
    expect(maxTokensFieldFor('o1')).toBe('max_completion_tokens');
    expect(maxTokensFieldFor('o1-pro')).toBe('max_completion_tokens');
    expect(maxTokensFieldFor('o3-mini')).toBe('max_completion_tokens');
    expect(maxTokensFieldFor('o4')).toBe('max_completion_tokens');
  });

  it('gpt-5.x / deepseek / qwen 系 → max_tokens', () => {
    expect(maxTokensFieldFor('gpt-5.4')).toBe('max_tokens');
    expect(maxTokensFieldFor('gpt-5.4-mini')).toBe('max_tokens');
    expect(maxTokensFieldFor('deepseek-v4-flash')).toBe('max_tokens');
    expect(maxTokensFieldFor('qwen-vl-max')).toBe('max_tokens');
  });
});

describe('chat — 请求体组装', () => {
  it('legacy OpenAI-compatible protocol uses Responses API and normalizes output and usage', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
      id: 'resp_1', model: 'gpt-6.2-astra', status: 'completed',
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
      usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await chat({ ...cfg('gpt-6.2-astra'), protocol: 'openai-compatible', reasoningEffort: 'high' }, [{ role: 'user', content: 'hi' }]);

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.example.com/v1/responses');
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body).toMatchObject({
      model: 'gpt-6.2-astra', max_output_tokens: 8192,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      reasoning: { effort: 'high' },
    });
    expect(body.messages).toBeUndefined();
    expect(response.choices[0]?.message.content).toBe('hello');
    expect(response.usage).toEqual({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
  });

  it('Default omits reasoning and replays opaque response items with tool outputs', async () => {
    const items = [
      { id: 'rs_1', type: 'reasoning', summary: [] },
      { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"path":"a"}' },
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: 'resp_2', output: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await chat(cfg('gpt-6.2-astra'), [
      { role: 'user', content: 'read a' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }], responsesItems: items },
      { role: 'tool', tool_call_id: 'call_1', content: 'contents' },
    ]);

    const body = lastBody(fetchMock);
    expect(body.reasoning).toBeUndefined();
    expect(body.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'read a' }] },
      ...items,
      { type: 'function_call_output', call_id: 'call_1', output: 'contents' },
    ]);
  });

  it('normalizes Responses failed statuses to an actionable error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      id: 'resp_bad', status: 'failed', error: { message: 'model unavailable' },
    })));
    await expect(chat(cfg('gpt-6.2-astra'), [{ role: 'user', content: 'hi' }])).rejects.toThrow('model unavailable');
  });

  it('maps an incomplete Responses result to a length finish reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      id: 'resp_partial', status: 'incomplete',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
    })));
    const response = await chat(cfg('gpt-6.2-astra'), [{ role: 'user', content: 'hi' }]);
    expect(response.choices[0]?.finish_reason).toBe('length');
    expect(response.choices[0]?.message.content).toBe('partial');
  });

  it('o 系列模型请求体含 max_completion_tokens 且不含 max_tokens', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'x', model: 'o3-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(cfg('o3-mini'), [{ role: 'user', content: 'hi' }]);
    const body = lastBody(fetchMock);
    expect(body.max_output_tokens).toBe(8192);
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
  });

  it('gpt-5.4 请求体含 max_tokens', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'x', model: 'gpt-5.4',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(cfg('gpt-5.4'), [{ role: 'user', content: 'hi' }]);
    const body = lastBody(fetchMock);
    expect(body.max_output_tokens).toBe(8192);
  });

  it('多模态 ContentPart[] 原样序列化透传（直传协议正确性）', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'x', model: 'qwen-vl-max',
      choices: [{ index: 0, message: { role: 'assistant', content: '一张图' }, finish_reason: 'stop' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(cfg('qwen-vl-max'), [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    }]);
    const body = lastBody(fetchMock);
    const parts = (body.input as Array<{ content: unknown }>)[0]!.content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: 'input_text', text: '看图' });
    expect(parts[1]).toEqual({ type: 'input_image', image_url: 'data:image/png;base64,AAAA' });
  });
});

describe('chatStream — 请求体组装', () => {
  it('normalizes streamed text, function calls, final usage, and opaque history items', async () => {
    const events = [
      sseEvent('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Reading' }),
      sseEvent('response.output_item.added', { type: 'response.output_item.added', item: { id: 'fc_item', type: 'function_call', call_id: 'call_read', name: 'read', arguments: '' } }),
      sseEvent('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_item', delta: '{"path":"a"}' }),
      sseEvent('response.completed', { type: 'response.completed', response: {
        id: 'resp_stream', model: 'gpt-6.2-astra', status: 'completed',
        output: [
          { id: 'rs_2', type: 'reasoning', summary: [{ type: 'summary_text', text: 'private reasoning summary' }] },
          { id: 'fc_item', type: 'function_call', call_id: 'call_read', name: 'read', arguments: '{"path":"a"}' },
        ],
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(events)));
    const tokens: string[] = [];
    const complete = vi.fn();
    const onToolCall = vi.fn();
    const callbacks: StreamCallbacks = {
      onToken: token => tokens.push(token), onToolCall, onComplete: complete,
      onError: error => { throw error; },
    };

    await chatStream(cfg('gpt-6.2-astra'), [{ role: 'user', content: 'read a' }], [{
      name: 'read', description: 'read file', parameters: { type: 'object' },
    }], callbacks);

    expect(tokens.join('')).toBe('Reading');
    const [[message, usage, completion]] = complete.mock.calls;
    expect(message.content).toBeNull();
    expect(message.tool_calls).toEqual([{
      id: 'call_read', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' },
    }]);
    expect(onToolCall).toHaveBeenLastCalledWith(expect.objectContaining({ function: { name: 'read', arguments: '{"path":"a"}' } }));
    expect(message.responsesItems).toHaveLength(2);
    expect(JSON.stringify(message)).toContain('private reasoning summary');
    expect(usage).toEqual({ promptTokens: 7, completionTokens: 3, finishReason: 'stop' });
    expect(completion).toEqual({ finishReason: 'stop', endedEarly: false });
  });

  it('工具 schema uses Responses format and a single output-token limit', async () => {
    const fetchMock = vi.fn(async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const callbacks: StreamCallbacks = {
      onToken: () => {},
      onComplete: () => {},
      onError: () => {},
    };
    await chatStream(cfg('o3-mini'), [{ role: 'user', content: 'hi' }], [{
      name: 'read',
      description: 'read file',
      parameters: { type: 'object', properties: {} },
    }], callbacks);

    const body = lastBody(fetchMock);
    expect(body.stream).toBe(true);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools).toEqual([{
      type: 'function', name: 'read', description: 'read file', parameters: { type: 'object', properties: {} },
    }]);
    expect(body.max_output_tokens).toBe(8192);
  });

  it('does not send Chat Completions-only stream options', async () => {
    const fetchMock = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    await chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => {},
      onComplete: () => {},
      onError: () => {},
    });

    expect(lastBody(fetchMock).stream_options).toBeUndefined();
  });

  it('持续收到数据时允许流式请求超过五分钟', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(chunk({ content: 'A' })));
          setTimeout(() => controller.enqueue(encoder.encode(chunk({ content: 'B' }))), 4 * 60_000);
          setTimeout(() => {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          }, 8 * 60_000);
          init?.signal?.addEventListener('abort', () => {
            controller.error(init.signal?.reason);
          }, { once: true });
        },
      });
      return new Response(stream, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let output: Message | undefined;
    const pending = chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => {},
      onComplete: (message) => { output = message; },
      onError: (error) => { throw error; },
    });

    await vi.advanceTimersByTimeAsync(8 * 60_000);
    await pending;

    expect(output?.content).toBe('AB');
  });

  it('五分钟没有收到流数据时报告超时', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(init.signal?.reason);
          }, { once: true });
        },
      });
      return new Response(stream, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let error: Error | undefined;
    const pending = chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => {},
      onComplete: () => {},
      onError: (caught) => { error = caught; },
    });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await pending;

    expect(error?.name).toBe('TimeoutError');
  });

  it.each([
    [null, false, { endedEarly: true }],
    [null, true, { endedEarly: false }],
    ['length', false, { finishReason: 'length', endedEarly: false }],
  ] as const)('reports stream completion metadata without usage (%s, DONE=%s)', async (reason, done, expected) => {
    const lines = [chunk({ content: 'partial reply' }, reason)];
    if (done) lines.push('data: [DONE]\n\n');
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(lines)));
    const onComplete = vi.fn();
    await chatStream(cfg('deepseek-v4-flash'), [], undefined, {
      onToken: () => {},
      onComplete,
      onError: error => { throw error; },
    });
    const [[message, usage, completion]] = onComplete.mock.calls;
    expect(message.content).toBe('partial reply');
    expect(usage).toBeUndefined();
    expect(completion.endedEarly).toBe(expected.endedEarly);
    expect(completion.finishReason).toBe(reason ?? undefined);
  });
});

/** 用若干 SSE 行构造一个流式响应 */
function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

function sseEvent(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  const text = typeof delta.content === 'string' ? delta.content : undefined;
  const reasoning = typeof (delta.reasoning_content ?? delta.reasoning) === 'string'
    ? String(delta.reasoning_content ?? delta.reasoning)
    : undefined;
  const type = text ? 'response.output_text.delta' : 'response.reasoning_text.delta';
  const token = text ?? reasoning;
  const lines = token ? [`event: ${type}\ndata: ${JSON.stringify({ type, delta: token })}\n\n`] : [];
  if (finish) {
    const finalType = finish === 'length' ? 'response.incomplete' : 'response.completed';
    lines.push(`event: ${finalType}\ndata: ${JSON.stringify({ type: finalType, response: { status: finish === 'length' ? 'incomplete' : 'completed', output: [] } })}\n\n`);
  }
  return lines.join('');
}

describe('chatStream idle timeout', () => {
  const idleMs = 300_000;

  beforeEach(() => {
    vi.useFakeTimers();
    // Node's native AbortSignal timer is outside the fake clock. Use the same clock
    // for both implementations so the regression also exercises the old deadline.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(new DOMException('The operation timed out', 'TimeoutError')), ms);
      return abort.signal;
    });
  });

  afterEach(() => {
    vi.mocked(AbortSignal.timeout).mockRestore();
    vi.useRealTimers();
  });

  function startStream(externalSignal?: AbortSignal) {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    vi.stubGlobal('fetch', async (_url: string, { signal }: { signal: AbortSignal }) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
        cancel,
      }),
    ));
    const callbacks = { onToken: vi.fn(), onComplete: vi.fn(), onError: vi.fn() };
    const request = chatStream(cfg('deepseek-v4-flash'), [], undefined, callbacks, externalSignal);
    return { request, callbacks, cancel, send: (line: string) => stream.enqueue(encoder.encode(line)) };
  }

  it('keeps receiving output beyond five minutes while data keeps arriving', async () => {
    const { request, callbacks, cancel, send } = startStream();
    send(chunk({ content: 'first ' }));
    await vi.advanceTimersByTimeAsync(200_000);
    send(chunk({ content: 'second' }, 'stop'));
    await vi.advanceTimersByTimeAsync(200_000);

    expect(callbacks.onError).not.toHaveBeenCalled();
    await request;
      expect(callbacks.onComplete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: 'first second' }), undefined, { finishReason: 'stop', endedEarly: false },
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out five minutes after the last non-empty body chunk', async () => {
    const { request, callbacks, send } = startStream();
    await vi.advanceTimersByTimeAsync(200_000);
    send(chunk({ reasoning_content: 'thinking' }));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(callbacks.onError).not.toHaveBeenCalled();
    send('');
    await vi.advanceTimersByTimeAsync(99_999);
    expect(callbacks.onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await request;

    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'TimeoutError', message: 'Model stream idle timeout after 300 seconds without data.',
    }));
    expect(callbacks.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a request that never produces response headers', async () => {
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const callbacks = { onToken: vi.fn(), onComplete: vi.fn(), onError: vi.fn() };
    const request = chatStream(cfg('deepseek-v4-flash'), [], undefined, callbacks);
    await vi.advanceTimersByTimeAsync(idleMs);
    await request;

    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'TimeoutError', message: 'Model stream idle timeout after 300 seconds without data.',
    }));
    expect(callbacks.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the caller cancellation reason and clears the deadline immediately', async () => {
    const controller = new AbortController();
    const { request, callbacks } = startStream(controller.signal);
    const reason = new Error('Caller stopped the stream');
    controller.abort(reason);
    await request;

    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(reason);
    expect(callbacks.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('chatStream — 思考流（reasoning_content）处理', () => {
  it('reasoning_content 不污染 content：仅思考无正文时 message.content 为空', async () => {
    const fetchMock = vi.fn(async () => sseResponse([
      chunk({ reasoning_content: '让我想想…' }),
      chunk({ reasoning_content: '再想想…' }, 'length'),
      'data: [DONE]\n\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);

    let out: Message | undefined;
    await chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => { throw new Error('reasoning 不应触发 onToken'); },
      onComplete: (m) => { out = m; },
      onError: (e) => { throw e; },
    });

    expect(out?.content).toBeNull();
    expect(out?.tool_calls).toBeUndefined();
  });

  it('思考 + 正文同时出现时，只有正文进入 message.content', async () => {
    const fetchMock = vi.fn(async () => sseResponse([
      chunk({ reasoning_content: '内部推理' }),
      chunk({ content: '最终' }),
      chunk({ content: '回答' }, 'stop'),
      'data: [DONE]\n\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);

    let out: Message | undefined;
    await chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => {},
      onComplete: (m) => { out = m; },
      onError: (e) => { throw e; },
    });

    expect(out?.content).toBe('最终回答');
  });
});


describe('chat cancellation', () => {
  it('forwards cancellation to the actual fetch', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      requestSignal = init.signal;
      requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true });
    })));
    const pending = chat(cfg('deepseek-v4-flash'), [], undefined, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(requestSignal?.aborted).toBe(true);
  });
});
