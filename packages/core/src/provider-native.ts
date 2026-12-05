import type { ModelConfig } from './config.js';
import type { ChatResponse, ContentPart, FunctionDef, Message, StreamCallbacks, ToolCall } from './provider.js';

const REQUEST_TIMEOUT_MS = 300_000;
const ANTHROPIC_VERSION = '2023-06-01';

function endpoint(baseUrl: string, suffix: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (base.endsWith(suffix)) return base;
  if (suffix.startsWith('/v1/') && base.endsWith('/v1')) return `${base}${suffix.slice(3)}`;
  if (suffix.startsWith('/v1beta/') && base.endsWith('/v1beta')) return `${base}${suffix.slice(7)}`;
  return `${base}${suffix}`;
}

function mergeSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function contentText(content: Message['content']): string {
  if (content === null) return '';
  if (typeof content === 'string') return content;
  return content.filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map(part => part.text).join('');
}

function dataUrlImage(url: string): { mimeType: string; data: string } | null {
  const match = url.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i);
  return match ? { mimeType: match[1]!, data: match[2]! } : null;
}

function anthropicMessages(messages: Message[]): { system?: string; messages: Array<Record<string, unknown>> } {
  const system = messages.filter(message => message.role === 'system').map(message => contentText(message.content)).join('\n\n');
  const converted: Array<Record<string, unknown>> = [];
  let pendingToolResults: Array<Record<string, unknown>> | null = null;
  for (const message of messages) {
    if (message.role === 'system') {
      pendingToolResults = null;
      continue;
    }
    if (message.role === 'tool') {
      const result = { type: 'tool_result', tool_use_id: message.tool_call_id, content: contentText(message.content) };
      if (pendingToolResults) {
        pendingToolResults.push(result);
      } else {
        pendingToolResults = [result];
        converted.push({ role: 'user', content: pendingToolResults });
      }
      continue;
    }
    pendingToolResults = null;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    if (message.tool_calls?.length) {
      const content: Array<Record<string, unknown>> = [];
      if (message.content) content.push({ type: 'text', text: contentText(message.content) });
      for (const call of message.tool_calls) {
        let input: unknown = {};
        try { input = JSON.parse(call.function.arguments || '{}'); } catch { input = {}; }
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
      converted.push({ role, content });
      continue;
    }
    if (Array.isArray(message.content)) {
      const content: Array<Record<string, unknown>> = [];
      for (const part of message.content) {
        if (part.type === 'text') content.push({ type: 'text', text: part.text });
        else {
          const image = dataUrlImage(part.image_url.url);
          if (image) content.push({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } });
          else content.push({ type: 'image', source: { type: 'url', url: part.image_url.url } });
        }
      }
      converted.push({ role, content });
    } else {
      converted.push({ role, content: message.content ?? '' });
    }
  }
  return { ...(system ? { system } : {}), messages: converted };
}

function anthropicBody(config: ModelConfig, messages: Message[], tools: FunctionDef[] | undefined, stream: boolean): Record<string, unknown> {
  const converted = anthropicMessages(messages);
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: config.maxTokens,
    messages: converted.messages,
    stream,
  };
  if (converted.system) body.system = converted.system;
  if (tools?.length) {
    body.tools = tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
  }
  return body;
}

function geminiParts(message: Message): Array<Record<string, unknown>> {
  if (!Array.isArray(message.content)) return typeof message.content === 'string' && message.content
    ? [{ text: message.content }]
    : [];
  return message.content.map(part => {
    if (part.type === 'text') return { text: part.text };
    const image = dataUrlImage(part.image_url.url);
    return image
      ? { inlineData: { mimeType: image.mimeType, data: image.data } }
      : { fileData: { mimeType: 'image/jpeg', fileUri: part.image_url.url } };
  });
}

function geminiContents(messages: Message[]): { systemInstruction?: Record<string, unknown>; contents: Array<Record<string, unknown>> } {
  const system = messages.filter(message => message.role === 'system').map(message => contentText(message.content)).join('\n\n');
  const contents: Array<Record<string, unknown>> = [];
  let pendingToolResponses: Array<Record<string, unknown>> | null = null;
  for (const message of messages) {
    if (message.role === 'system') {
      pendingToolResponses = null;
      continue;
    }
    if (message.role === 'tool') {
      const part = { functionResponse: {
        id: message.tool_call_id,
        name: message.name || message.tool_call_id || 'tool',
        response: { content: contentText(message.content) },
      } };
      if (pendingToolResponses) {
        pendingToolResponses.push(part);
      } else {
        pendingToolResponses = [part];
        contents.push({ role: 'user', parts: pendingToolResponses });
      }
      continue;
    }
    pendingToolResponses = null;
    const parts = geminiParts(message);
    if (message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        let args: unknown = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
        parts.push({
          functionCall: { id: call.id, name: call.function.name, args },
          ...(call.geminiThoughtSignature ? { thoughtSignature: call.geminiThoughtSignature } : {}),
        });
      }
    }
    contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
  }
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
  };
}

function geminiBody(config: ModelConfig, messages: Message[], tools: FunctionDef[] | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...geminiContents(messages),
    generationConfig: { maxOutputTokens: config.maxTokens },
  };
  if (tools?.length) {
    body.tools = [{ functionDeclarations: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })) }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }
  return body;
}

function requestUrl(config: ModelConfig, stream: boolean): string {
  if (config.protocol === 'anthropic') return endpoint(config.baseUrl, '/v1/messages');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const encodedModel = encodeURIComponent(config.model);
  return endpoint(config.baseUrl, `/v1beta/models/${encodedModel}:${action}`);
}

function headers(config: ModelConfig): Record<string, string> {
  return config.protocol === 'anthropic'
    ? { 'Content-Type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': ANTHROPIC_VERSION }
    : { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey };
}

async function checkedFetch(config: ModelConfig, body: Record<string, unknown>, stream: boolean, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(requestUrl(config, stream), {
    method: 'POST',
    redirect: 'error',
    headers: headers(config),
    body: JSON.stringify(body),
    signal: mergeSignal(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`API error ${response.status}: ${text.slice(0, 500)}`);
  }
  return response;
}

function jsonArguments(value: unknown): string {
  try { return JSON.stringify(value ?? {}); } catch { return '{}'; }
}

function geminiToolCall(part: Record<string, unknown>, index: number): ToolCall | undefined {
  const call = part.functionCall as Record<string, unknown> | undefined;
  if (typeof call?.name !== 'string') return undefined;
  return {
    id: typeof call.id === 'string' ? call.id : `call_${index}_${Date.now()}`,
    type: 'function',
    function: { name: call.name, arguments: jsonArguments(call.args) },
    ...(typeof part.thoughtSignature === 'string' ? { geminiThoughtSignature: part.thoughtSignature } : {}),
  };
}

function anthropicResponse(data: Record<string, unknown>, requestedModel: string): ChatResponse {
  const content = Array.isArray(data.content) ? data.content as Array<Record<string, unknown>> : [];
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: jsonArguments(block.input) } });
    }
  }
  const usage = data.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
  const promptTokens = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
  const completionTokens = usage?.output_tokens ?? 0;
  return {
    id: typeof data.id === 'string' ? data.id : '',
    model: typeof data.model === 'string' ? data.model : requestedModel,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: toolCalls.length ? null : text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length ? 'tool_calls' : data.stop_reason === 'max_tokens' ? 'length' : 'stop',
    }],
    ...(promptTokens || completionTokens ? { usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } } : {}),
  };
}

function geminiResponse(data: Record<string, unknown>, requestedModel: string): ChatResponse {
  const candidates = Array.isArray(data.candidates) ? data.candidates as Array<Record<string, unknown>> : [];
  const candidate = candidates[0] ?? {};
  const content = candidate.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts as Array<Record<string, unknown>> : [];
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const part of parts) {
    if (typeof part.text === 'string') text += part.text;
    const call = geminiToolCall(part, toolCalls.length);
    if (call) toolCalls.push(call);
  }
  const usage = data.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
  const promptTokens = usage?.promptTokenCount ?? 0;
  const completionTokens = usage?.candidatesTokenCount ?? 0;
  const finishReason = candidate.finishReason;
  return {
    id: '',
    model: requestedModel,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: toolCalls.length ? null : text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length ? 'tool_calls' : finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
    }],
    ...(promptTokens || completionTokens ? { usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } } : {}),
  };
}

export async function chatNative(
  config: ModelConfig,
  messages: Message[],
  tools?: FunctionDef[],
  signal?: AbortSignal,
): Promise<ChatResponse> {
  const body = config.protocol === 'anthropic'
    ? anthropicBody(config, messages, tools, false)
    : geminiBody(config, messages, tools);
  const response = await checkedFetch(config, body, false, signal);
  const data = await response.json() as Record<string, unknown>;
  return config.protocol === 'anthropic'
    ? anthropicResponse(data, config.model)
    : geminiResponse(data, config.model);
}

function parseSseBlocks(buffer: string): Array<{ event: string; data: string }> {
  return buffer.split(/\r?\n\r?\n/).flatMap(block => {
    if (!block.trim()) return [];
    let event = '';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    return data.length ? [{ event, data: data.join('\n') }] : [];
  });
}

function jsonArgumentsFromString(value: string): string {
  try { return JSON.stringify(JSON.parse(value || '{}')); } catch { return '{}'; }
}

function completeMessage(content: string, calls: ToolCall[]): Message {
  return { role: 'assistant', content: calls.length ? null : content || null, ...(calls.length ? { tool_calls: calls } : {}) };
}

async function readSse(response: Response, onEvent: (event: string, data: string) => void, signal?: AbortSignal): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Streaming API response has no body');
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() ?? '';
      for (const block of chunks) {
        for (const item of parseSseBlocks(block)) onEvent(item.event, item.data);
      }
    }
    buffer += decoder.decode();
    for (const item of parseSseBlocks(buffer)) onEvent(item.event, item.data);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function chatStreamNative(
  config: ModelConfig,
  messages: Message[],
  tools: FunctionDef[] | undefined,
  callbacks: StreamCallbacks,
  externalSignal?: AbortSignal,
): Promise<void> {
  const body = config.protocol === 'anthropic'
    ? anthropicBody(config, messages, tools, true)
    : { ...geminiBody(config, messages, tools), contents: geminiContents(messages).contents };
  const signal = mergeSignal(externalSignal);
  try {
    const response = await checkedFetch(config, body, true, externalSignal);
    if (config.protocol === 'anthropic') {
      let content = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let stopReason: string | undefined;
      let error: Error | null = null;
      const calls = new Map<number, { id: string; name: string; args: string }>();
      await readSse(response, (event, raw) => {
        if (event === 'error') {
          try {
            const parsed = JSON.parse(raw) as { error?: { message?: string } };
            error = new Error(parsed.error?.message || 'Anthropic stream returned an error');
          } catch { error = new Error('Anthropic stream returned an error'); }
          return;
        }
        let data: Record<string, unknown>;
        try { data = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
        if (event === 'message_start') {
          const message = data.message as Record<string, unknown> | undefined;
          const usage = message?.usage as Record<string, unknown> | undefined;
          inputTokens = Number(usage?.input_tokens ?? 0) + Number(usage?.cache_read_input_tokens ?? 0) + Number(usage?.cache_creation_input_tokens ?? 0);
        } else if (event === 'content_block_start') {
          const index = Number(data.index ?? 0);
          const block = data.content_block as Record<string, unknown> | undefined;
          if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
            calls.set(index, { id: block.id, name: block.name, args: jsonArguments(block.input) });
            callbacks.onToolCall?.({ id: block.id, type: 'function', function: { name: block.name, arguments: '{}' } });
          }
        } else if (event === 'content_block_delta') {
          const index = Number(data.index ?? 0);
          const delta = data.delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            content += delta.text;
            callbacks.onToken(delta.text);
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const call = calls.get(index);
            if (call) {
              call.args = call.args === '{}' ? delta.partial_json : call.args + delta.partial_json;
              callbacks.onToolCall?.({ id: call.id, type: 'function', function: { name: call.name, arguments: delta.partial_json } });
            }
          }
        } else if (event === 'message_delta') {
          const usage = data.usage as Record<string, unknown> | undefined;
          outputTokens = Number(usage?.output_tokens ?? outputTokens);
          if (typeof data.delta === 'object' && data.delta !== null) {
            const delta = data.delta as Record<string, unknown>;
            if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason;
          }
        }
      }, signal);
      if (error) throw error;
      const toolCalls = [...calls.values()].map(call => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: jsonArgumentsFromString(call.args) },
      }));
      callbacks.onComplete(completeMessage(content, toolCalls), inputTokens || outputTokens
        ? { promptTokens: inputTokens, completionTokens: outputTokens, finishReason: stopReason === 'max_tokens' ? 'length' : stopReason }
        : undefined, { finishReason: stopReason });
      return;
    }

    let content = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let finishReason: string | undefined;
    const calls: ToolCall[] = [];
    await readSse(response, (_event, raw) => {
      if (!raw || raw === '[DONE]') return;
      let data: Record<string, unknown>;
      try { data = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
      const candidates = Array.isArray(data.candidates) ? data.candidates as Array<Record<string, unknown>> : [];
      for (const candidate of candidates) {
        const candidateContent = candidate.content as Record<string, unknown> | undefined;
        const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts as Array<Record<string, unknown>> : [];
        for (const part of parts) {
          if (typeof part.text === 'string') {
            content += part.text;
            callbacks.onToken(part.text);
          }
          const call = geminiToolCall(part, calls.length);
          if (call) {
            calls.push(call);
            callbacks.onToolCall?.(call);
          }
        }
        if (typeof candidate.finishReason === 'string') finishReason = candidate.finishReason;
      }
      const usage = data.usageMetadata as Record<string, unknown> | undefined;
      promptTokens = Number(usage?.promptTokenCount ?? promptTokens);
      completionTokens = Number(usage?.candidatesTokenCount ?? completionTokens);
    }, signal);
    callbacks.onComplete(completeMessage(content, calls), promptTokens || completionTokens
      ? { promptTokens, completionTokens, finishReason: finishReason === 'MAX_TOKENS' ? 'length' : finishReason }
      : undefined, { finishReason: finishReason === 'MAX_TOKENS' ? 'length' : finishReason });
  } catch (error) {
    callbacks.onError(error instanceof Error ? error : new Error(String(error)));
  }
}
