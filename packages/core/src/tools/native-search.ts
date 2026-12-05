import type { ModelConfig, NativeSearchProtocol } from '../config.js';

export type NativeSearchResult = { text: string } | { error: string };
export type ConfiguredNativeSearch = Exclude<NativeSearchProtocol, 'none'>;
type JsonPostResult = { data: Record<string, unknown> } | NativeSearchResult;

const SEARCH_TIMEOUT_MS = 60_000;
const ANTHROPIC_VERSION = '2023-06-01';

function localDateContext(query: string): string {
  const formatter = new Intl.DateTimeFormat('en', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = formatter.formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find(part => part.type === type)?.value ?? '';
  return [
    `Current local date (${formatter.resolvedOptions().timeZone}): ${value('year')}-${value('month')}-${value('day')}.`,
    'Resolve relative dates such as today and yesterday against this date. Search for recent events, prioritize the latest reliable sources, and state publication dates when available. Do not answer from training knowledge alone.',
    `Search query: ${query}`,
  ].join('\n\n');
}

function apiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (/^\/v\d+(?:beta)?\//.test(path) && /\/v\d+(?:beta)?$/.test(base)) {
    return `${base}${path.slice(path.indexOf('/', 1))}`;
  }
  return `${base}${path}`;
}

function mergeSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function safeSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function formatSources(values: Array<{ url?: unknown; title?: unknown }>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const source of values) {
    const url = safeSourceUrl(source.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof source.title === 'string' && !/[\u0000-\u001f\u007f-\u009f]/u.test(source.title)
      ? source.title.slice(0, 240)
      : url;
    result.push(`${result.length + 1}. ${title}\n   ${url}`);
  }
  return result;
}

function limited(text: string, sources: Array<{ url?: unknown; title?: unknown }>): NativeSearchResult {
  const formattedSources = formatSources(sources);
  const lines = [text.trim(), ...(formattedSources.length ? ['', 'Sources:', ...formattedSources] : [])].filter(Boolean);
  const value = lines.join('\n');
  if (!value) return { error: 'Native search returned no verifiable result.' };
  return { text: value.length > 5000 ? `${value.slice(0, 5000)}...(truncated)` : value };
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<JsonPostResult> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(body),
      signal: mergeSignal(signal),
    });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    const data: unknown = await response.json();
    return data && typeof data === 'object' && !Array.isArray(data)
      ? { data: data as Record<string, unknown> }
      : { error: 'Native search returned an invalid response.' };
  } catch (error) {
    if (signal?.aborted) return { error: 'Search was cancelled.' };
    const value = error as Error;
    return { error: value.name === 'TimeoutError' || /timeout/i.test(value.message) ? 'Native search timed out.' : 'Native search request failed.' };
  }
}

function isError(value: JsonPostResult): value is NativeSearchResult {
  return 'error' in value;
}

function responseText(output: unknown): string {
  if (!Array.isArray(output)) return '';
  const result: string[] = [];
  for (const raw of output) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.type === 'reasoning') continue;
    if (!Array.isArray(item.content)) continue;
    for (const rawContent of item.content) {
      if (!rawContent || typeof rawContent !== 'object') continue;
      const content = rawContent as Record<string, unknown>;
      if (typeof content.text === 'string') result.push(content.text);
    }
  }
  return result.join('\n\n').trim();
}

function responseSources(output: unknown): Array<{ url?: unknown; title?: unknown }> {
  if (!Array.isArray(output)) return [];
  const sources: Array<{ url?: unknown; title?: unknown }> = [];
  for (const raw of output) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const action = item.action && typeof item.action === 'object' ? item.action as Record<string, unknown> : {};
    if (Array.isArray(action.sources)) {
      for (const source of action.sources) {
        if (source && typeof source === 'object') sources.push(source as { url?: unknown; title?: unknown });
      }
    }
    if (!Array.isArray(item.content)) continue;
    for (const rawContent of item.content) {
      if (!rawContent || typeof rawContent !== 'object') continue;
      const content = rawContent as Record<string, unknown>;
      if (!Array.isArray(content.annotations)) continue;
      for (const annotation of content.annotations) {
        if (!annotation || typeof annotation !== 'object') continue;
        const value = annotation as Record<string, unknown>;
        if (value.type === 'url_citation') sources.push({ url: value.url, title: value.title });
      }
    }
  }
  return sources;
}

async function responsesSearch(config: ModelConfig, protocol: 'deepseek' | 'openai-responses', query: string, signal?: AbortSignal): Promise<NativeSearchResult> {
  const deepseek = protocol === 'deepseek';
  const url = apiUrl(config.baseUrl, deepseek ? '/responses' : '/v1/responses');
  const response = await postJson(url, {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${config.apiKey}`,
  }, {
    model: deepseek ? 'deepseek-flash' : config.model,
    input: localDateContext(query),
    tools: [{ type: deepseek ? 'deepseek_web_search' : 'web_search' }],
  }, signal);
  if (isError(response)) return response;
  const data = response.data;
  const output = Array.isArray(data.output) ? data.output as Array<Record<string, unknown>> : [];
  const completed = output.some(item => item.type === 'web_search_call' && item.status === 'completed' &&
    (!item.action || (typeof item.action === 'object' && (item.action as Record<string, unknown>).type === 'search')));
  if (!completed) return { error: 'The model did not complete a native web search.' };
  return limited(responseText(output), responseSources(output));
}

async function anthropicSearch(config: ModelConfig, query: string, signal?: AbortSignal): Promise<NativeSearchResult> {
  const url = apiUrl(config.baseUrl, '/v1/messages');
  const response = await postJson(url, {
    'Content-Type': 'application/json',
    'x-api-key': config.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  }, {
    model: config.model,
    max_tokens: Math.min(config.maxTokens, 4096),
    messages: [{ role: 'user', content: localDateContext(query) }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
  }, signal);
  if (isError(response)) return response;
  const data = response.data;
  const content = Array.isArray(data.content) ? data.content as Array<Record<string, unknown>> : [];
  const usedSearch = content.some(block => block.type === 'server_tool_use' && block.name === 'web_search');
  const resultBlocks = content.filter(block => block.type === 'web_search_tool_result');
  if (!usedSearch || resultBlocks.length === 0 || resultBlocks.some(block => typeof block.error_code === 'string')) {
    return { error: 'The model did not return completed native search results.' };
  }
  const text = content.filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string).join('\n\n');
  const sources: Array<{ url?: unknown; title?: unknown }> = [];
  for (const block of resultBlocks) {
    if (!Array.isArray(block.content)) continue;
    for (const result of block.content) {
      if (!result || typeof result !== 'object') continue;
      const item = result as Record<string, unknown>;
      if (item.type === 'web_search_result') sources.push({ url: item.url, title: item.title });
    }
  }
  return limited(text, sources);
}

async function geminiSearch(config: ModelConfig, query: string, signal?: AbortSignal): Promise<NativeSearchResult> {
  const model = encodeURIComponent(config.model);
  const url = apiUrl(config.baseUrl, `/v1beta/models/${model}:generateContent`);
  const response = await postJson(url, {
    'Content-Type': 'application/json',
    'x-goog-api-key': config.apiKey,
  }, {
    contents: [{ role: 'user', parts: [{ text: localDateContext(query) }] }],
    tools: [{ google_search: {} }],
    generationConfig: { maxOutputTokens: Math.min(config.maxTokens, 4096) },
  }, signal);
  if (isError(response)) return response;
  const data = response.data;
  const candidates = Array.isArray(data.candidates) ? data.candidates as Array<Record<string, unknown>> : [];
  const candidate = candidates[0];
  if (!candidate) return { error: 'Gemini returned no search candidate.' };
  const metadata = candidate.groundingMetadata && typeof candidate.groundingMetadata === 'object'
    ? candidate.groundingMetadata as Record<string, unknown>
    : {};
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];
  const queries = Array.isArray(metadata.webSearchQueries) ? metadata.webSearchQueries : [];
  if (chunks.length === 0 && queries.length === 0) return { error: 'Gemini did not return native search grounding evidence.' };
  const content = candidate.content && typeof candidate.content === 'object' ? candidate.content as Record<string, unknown> : {};
  const parts = Array.isArray(content.parts) ? content.parts as Array<Record<string, unknown>> : [];
  const text = parts.map(part => typeof part.text === 'string' ? part.text : '').filter(Boolean).join('');
  const sources: Array<{ url?: unknown; title?: unknown }> = [];
  for (const raw of chunks) {
    if (!raw || typeof raw !== 'object') continue;
    const web = (raw as Record<string, unknown>).web;
    if (!web || typeof web !== 'object') continue;
    const item = web as Record<string, unknown>;
    sources.push({ url: item.uri, title: item.title });
  }
  return limited(text, sources);
}

export function supportsNativeSearch(protocol: NativeSearchProtocol | undefined): protocol is ConfiguredNativeSearch {
  return protocol !== undefined && protocol !== 'none';
}

export async function searchWithNativeProtocol(
  config: ModelConfig,
  protocol: NativeSearchProtocol,
  query: string,
  signal?: AbortSignal,
): Promise<NativeSearchResult> {
  switch (protocol) {
    case 'deepseek':
    case 'openai-responses':
      return responsesSearch(config, protocol, query, signal);
    case 'anthropic':
      return anthropicSearch(config, query, signal);
    case 'gemini':
      return geminiSearch(config, query, signal);
    case 'qwen':
      return { error: 'Qwen native search requires the DashScope search adapter.' };
    case 'none':
      return { error: 'Native search is disabled for this model.' };
  }
}
