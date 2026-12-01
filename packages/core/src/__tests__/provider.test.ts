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
  expect(url).toContain('/v1/chat/completions');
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
      return body.stream ? sseResponse(['data: [DONE]\n\n']) : Response.json({ choices: [] });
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
  it('o 系列模型请求体含 max_completion_tokens 且不含 max_tokens', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'x', model: 'o3-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(cfg('o3-mini'), [{ role: 'user', content: 'hi' }]);
    const body = lastBody(fetchMock);
    expect(body.max_completion_tokens).toBe(8192);
    expect(body.max_tokens).toBeUndefined();
  });

  it('gpt-5.4 请求体含 max_tokens', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'x', model: 'gpt-5.4',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await chat(cfg('gpt-5.4'), [{ role: 'user', content: 'hi' }]);
    const body = lastBody(fetchMock);
    expect(body.max_tokens).toBe(8192);
    expect(body.max_completion_tokens).toBeUndefined();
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
    const parts = (body.messages as Array<{ content: unknown }>)[0]!.content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: 'text', text: '看图' });
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
  });
});

describe('chatStream — 请求体组装', () => {
  it('工具 schema 与 tool_choice=auto 保持现状，o 系列走 max_completion_tokens', async () => {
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
    expect(body.tools).toHaveLength(1);
    expect(body.max_completion_tokens).toBe(8192);
    expect(body.max_tokens).toBeUndefined();
  });

  it('请求 stream_options.include_usage 以回传 usage（诊断空回复必需）', async () => {
    const fetchMock = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    await chatStream(cfg('deepseek-v4-flash'), [{ role: 'user', content: 'hi' }], undefined, {
      onToken: () => {},
      onComplete: () => {},
      onError: () => {},
    });

    expect(lastBody(fetchMock).stream_options).toEqual({ include_usage: true });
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
    [null, true, { endedEarly: undefined }],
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

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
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
    send('data: [DONE]\n\n');
    await request;
    expect(callbacks.onComplete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: 'first second' }), undefined, { finishReason: 'stop' },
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
