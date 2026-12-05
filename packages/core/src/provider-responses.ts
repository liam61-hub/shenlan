import type { ModelConfig } from './config.js';
import { responsesUrl } from './config.js';
import { resolveRequestModel } from './model-aliases.js';
import type { ChatResponse, FunctionDef, Message, StreamCallbacks, TokenUsage, ToolCall } from './provider.js';

const STREAM_IDLE_TIMEOUT_MS = 300_000;

function textContent(value: Message['content'], type: 'input_text' | 'output_text'): Array<Record<string, unknown>> {
  if (value === null) return [];
  if (typeof value === 'string') return value ? [{ type, text: value }] : [];
  return value.map(part => part.type === 'text'
    ? { type, text: part.text }
    : { type: 'input_image', image_url: part.image_url.url });
}

function responseInput(messages: Message[]): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: typeof message.content === 'string' ? message.content : '' });
      continue;
    }
    if (message.role === 'assistant' && message.responsesItems?.length) {
      input.push(...message.responsesItems);
      continue;
    }
    if (message.role === 'assistant' && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
      continue;
    }
    input.push({
      role: message.role,
      content: textContent(message.content, message.role === 'assistant' ? 'output_text' : 'input_text'),
    });
  }
  return input;
}

function requestBody(config: ModelConfig, messages: Message[], tools?: FunctionDef[]): Record<string, unknown> {
  const model = resolveRequestModel(config.model, config.baseUrl);
  const body: Record<string, unknown> = {
    model,
    input: responseInput(messages),
    max_output_tokens: config.maxOutputTokens ?? config.maxTokens,
    stream: false,
  };
  if (config.reasoningEffort) body.reasoning = { effort: config.reasoningEffort };
  if (tools?.length) {
    body.tools = tools.map(tool => ({
      type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters,
    }));
    body.tool_choice = 'auto';
  }
  return body;
}

function usageOf(value: unknown): ChatResponse['usage'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const usage = value as Record<string, unknown>;
  const prompt = Number(usage.input_tokens ?? 0);
  const completion = Number(usage.output_tokens ?? 0);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) return undefined;
  const total = Number(usage.total_tokens ?? prompt + completion);
  if (!Number.isFinite(total) || total < 0 || (prompt === 0 && completion === 0 && total === 0)) return undefined;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

function outputItems(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : [];
}

function messageFromItems(items: Array<Record<string, unknown>>, id: string, model: string): ChatResponse {
  let content = '';
  const calls: ToolCall[] = [];
  for (const item of items) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content as Array<Record<string, unknown>>) {
        if (part.type === 'output_text' && typeof part.text === 'string') content += part.text;
      }
    } else if (item.type === 'function_call' && typeof item.call_id === 'string' && typeof item.name === 'string') {
      const args = typeof item.arguments === 'string' ? item.arguments : '{}';
      calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: args } });
    }
  }
  const response = {
    id,
    model,
    choices: [{
      index: 0 as const,
      message: {
        role: 'assistant' as const,
        content: calls.length ? null : content || null,
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(items.length ? { responsesItems: items } : {}),
      },
      finish_reason: calls.length ? 'tool_calls' as const : 'stop' as const,
    }],
  };
  return response;
}

function errorMessage(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const error = (value as Record<string, unknown>).error;
    if (typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>).message === 'string') {
      return (error as Record<string, unknown>).message as string;
    }
  }
  return 'Responses API returned an error';
}

function signalWithTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(120_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function chatResponses(
  config: ModelConfig,
  messages: Message[],
  tools?: FunctionDef[],
  externalSignal?: AbortSignal,
): Promise<ChatResponse> {
  const body = requestBody(config, messages, tools);
  const response = await fetch(responsesUrl(config.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify(body),
    signal: signalWithTimeout(externalSignal),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`API error ${response.status}: ${text.slice(0, 500)}`);
  }
  const data = await response.json() as Record<string, unknown>;
  if (data.status === 'failed') throw new Error(errorMessage(data));
  const model = typeof data.model === 'string' ? data.model : String(body.model);
  const normalized = messageFromItems(outputItems(data.output), typeof data.id === 'string' ? data.id : '', model);
  if (data.status === 'incomplete') normalized.choices[0]!.finish_reason = 'length';
  const usage = usageOf(data.usage);
  return { ...normalized, ...(usage ? { usage } : {}) };
}

function parseEventBlock(block: string): { event: string; data: string } | null {
  let event = '';
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

export async function chatStreamResponses(
  config: ModelConfig,
  messages: Message[],
  tools: FunctionDef[] | undefined,
  callbacks: StreamCallbacks,
  externalSignal?: AbortSignal,
): Promise<void> {
  const body = { ...requestBody(config, messages, tools), stream: true };
  const idleController = new AbortController();
  const idleError = new DOMException(`Model stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS / 1000} seconds without data.`, 'TimeoutError');
  const signal = externalSignal ? AbortSignal.any([externalSignal, idleController.signal]) : idleController.signal;
  const timer = setTimeout(() => idleController.abort(idleError), STREAM_IDLE_TIMEOUT_MS).unref();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(responsesUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`API error ${response.status}: ${text.slice(0, 500)}`);
    }
    if (!response.body) throw new Error('Streaming API response has no body');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let finalResponse: Record<string, unknown> | undefined;
    let finishReason: string | undefined;
    let ended = false;
    const calls = new Map<string, ToolCall>();
    const callIdsByItemId = new Map<string, string>();
    const consume = (block: string): void => {
      const eventBlock = parseEventBlock(block);
      if (!eventBlock) return;
      if (eventBlock.data === '[DONE]') {
        ended = true;
        return;
      }
      let data: Record<string, unknown>;
      try { data = JSON.parse(eventBlock.data) as Record<string, unknown>; } catch { return; }
      const event = eventBlock.event || (typeof data.type === 'string' ? data.type : '');
      if (event === 'response.output_text.delta' && typeof data.delta === 'string') {
        content += data.delta;
        callbacks.onToken(data.delta);
      } else if (event === 'response.function_call_arguments.delta') {
        const itemId = typeof data.item_id === 'string' ? data.item_id : '';
        const id = typeof data.call_id === 'string' ? data.call_id : callIdsByItemId.get(itemId) ?? itemId;
        const call = calls.get(id);
        if (call && typeof data.delta === 'string') {
          call.function.arguments += data.delta;
          callbacks.onToolCall?.({ ...call, function: { ...call.function } });
        }
      } else if (event === 'response.output_item.added' || event === 'response.output_item.done') {
        const item = data.item as Record<string, unknown> | undefined;
        if (item?.type === 'function_call') {
          const id = String(item.call_id ?? item.id ?? '');
          if (id) {
            const call: ToolCall = {
              id, type: 'function',
              function: { name: String(item.name ?? ''), arguments: typeof item.arguments === 'string' ? item.arguments : '' },
            };
            calls.set(id, call);
            if (typeof item.id === 'string') callIdsByItemId.set(item.id, id);
            if (event === 'response.output_item.added') callbacks.onToolCall?.(call);
          }
        }
      } else if (event === 'response.completed' || event === 'response.incomplete' || event === 'response.failed') {
        const responseData = data.response as Record<string, unknown> | undefined;
        if (event === 'response.failed' || responseData?.status === 'failed') throw new Error(errorMessage(responseData ?? data));
        finalResponse = responseData ?? {};
        finishReason = event === 'response.incomplete' || responseData?.status === 'incomplete' ? 'length' : 'stop';
        ended = true;
      }
    };
    while (!ended) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength) timer.refresh();
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) consume(block);
    }
    if (!ended && buffer.trim()) consume(buffer);
    const model = typeof finalResponse?.model === 'string' ? finalResponse.model : config.model;
    const items = finalResponse ? outputItems(finalResponse.output) : [...calls.values()].map(call => ({
      type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments,
    }));
    const normalized = messageFromItems(items, typeof finalResponse?.id === 'string' ? finalResponse.id : '', model);
    if (!normalized.choices[0]!.message.content && content && !normalized.choices[0]!.message.tool_calls?.length) {
      normalized.choices[0]!.message.content = content;
    }
    const msg: Message = { ...normalized.choices[0]!.message, role: 'assistant' };
    const rawUsage = usageOf(finalResponse?.usage);
    const usage: TokenUsage | undefined = rawUsage ? {
      promptTokens: rawUsage.prompt_tokens,
      completionTokens: rawUsage.completion_tokens,
      finishReason,
    } : undefined;
    callbacks.onComplete(msg, usage, { finishReason, endedEarly: !ended && !finishReason });
  } catch (error) {
    callbacks.onError(signal.reason === idleError ? idleError : error instanceof Error ? error : new Error(String(error)));
  } finally {
    clearTimeout(timer);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
