import { chat, recordUsage, resolveApiKey, resolveBaseUrl, resolveModelProvider, type ChatResponse, type Message, type ShenlanConfig } from '@shenlan/core';

export interface AuxiliaryRequestOptions {
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Shared cancellation and usage-accounting boundary for auxiliary model calls. */
export async function requestAuxiliary(
  config: ShenlanConfig,
  model: string,
  messages: Message[],
  options: AuxiliaryRequestOptions = {},
): Promise<ChatResponse | null> {
  options.signal?.throwIfAborted();
  const maxTokens = options.maxTokens ?? config.model.maxTokens;
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new RangeError('maxTokens must be a positive safe integer');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be a positive safe integer');
  const apiKey = resolveApiKey(config, resolveModelProvider(config, model));
  if (!apiKey) return null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Auxiliary request deadline exceeded', 'TimeoutError')), timeoutMs);
  timer.unref?.();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    const response = await chat({
      ...config.model, model, apiKey, maxTokens, baseUrl: resolveBaseUrl(config, model),
    }, messages, undefined, signal);
    const usage = response.usage;
    if (usage && Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= 0
      && Number.isSafeInteger(usage.completion_tokens) && usage.completion_tokens >= 0) {
      recordUsage(response.model || model, usage.prompt_tokens, usage.completion_tokens);
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}
