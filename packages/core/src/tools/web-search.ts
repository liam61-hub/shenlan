/**
 * 联网搜索 — 按当前模型 provider 自动选择原生搜索，无原生适配器时走 Tavily
 *
 * deepseek → Responses API（deepseek-flash + deepseek_web_search）
 * qwen     → DashScope Responses API + web_search
 * 其他     → Tavily（通用）
 *
 * DeepSeek 原生搜索优先；仅原生请求失败或明确无法核实最新信息时降级 Tavily；
 * 每次原生查询附带当前系统时区日期，帮助模型正确解释“昨天/今天”等相对日期。
 * 其他 provider 的原生搜索失败仍明确报错，不静默降级；
 * 无原生适配器或对应 provider 没配 key 时才落到 Tavily。
 *
 * 活动模型注入：CLI router 在 /model 切换、自动路由、会话粘性时调用 setActiveModel
 * 同步「实际生效模型」到 core 模块态；web_search 优先用它做 provider 路由，
 * 未注入时回退 loadConfig().model.model（独立使用 core 的场景）。
 */
import { registerTool } from './index.js';
import type { ShenlanConfig } from '../config.js';
import { responsesUrl, detectProvider, loadConfig, resolveActiveModelConnection, resolveApiKey, resolveBaseUrl, resolveModelConfig, resolveModelProvider, envVarForProvider } from '../config.js';
import { searchWithNativeProtocol, supportsNativeSearch } from './native-search.js';

/** 搜索结果（文本）或错误；timeout 标记供适配器决定是否走快速回退路径 */
type SearchResult = { text: string } | { error: string; timeout?: boolean };

/** provider 原生搜索适配器 */
interface NativeSearchAdapter {
  provider: string;
  execute: (
    query: string,
    apiKey: string,
    config: ShenlanConfig,
    signal?: AbortSignal,
  ) => Promise<SearchResult>;
}

/** 错误提示里的 provider 展示名 */
const PROVIDER_LABELS: Record<string, string> = {
  deepseek: 'DeepSeek',
  qwen: 'qwen',
  bailian: 'DeepSeek(百炼)',
  openai: 'OpenAI',
};

/** CLI 运行时注入的实际生效模型（沿用 setAgentConfig 模式；null = 未注入） */
let activeModel: string | null = null;

/** 注入实际生效模型（CLI router 在 /model 切换 / 自动路由 / 会话粘性时同步） */
export function setActiveModel(model: string | null): void {
  activeModel = model;
}

/** 获取注入的实际生效模型；未注入返回 null（调用方回退配置 model.model） */
export function getActiveModel(): string | null {
  return activeModel;
}

/** DeepSeek 原生搜索单次请求超时（实测约 20s，历史偶发超时；60s + 超时重试 1 次） */
const DEEPSEEK_TIMEOUT_MS = 60_000;

/** Give native search providers a local date anchor for relative-date queries. */
function localDateSearchInput(query: string): string {
  const formatter = new Intl.DateTimeFormat('en', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const dateParts = formatter.formatToParts(new Date());
  const systemTimeZone = formatter.resolvedOptions().timeZone;
  const datePart = (type: Intl.DateTimeFormatPartTypes): string => dateParts.find(part => part.type === type)?.value ?? '';
  const currentDate = `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
  return [
    `Current local date (${systemTimeZone}): ${currentDate}.`,
    'Resolve relative dates such as “today” and “yesterday” against this date. For current or recent events, use web search to prioritize the latest reliable sources and include their publication dates. Do not answer from training knowledge alone.',
    `Search query: ${query}`,
  ].join('\n\n');
}

/** DeepSeek's Responses request uses a system-local date anchor. */
function deepseekSearchInput(query: string): string {
  return localDateSearchInput(query);
}

/** 只把明确声明知识截止或无法核实实时信息的 DeepSeek 回答视为过期。 */
function isStaleDeepSeekSearchText(text: string): boolean {
  return [
    /\bknowledge[\s-]+cutoff\b/iu,
    /\bas of my (?:last )?update\b/iu,
    /\b(?:can't|cannot|unable to)\s+(?:verify|confirm|access)[\s\S]{0,80}\b(?:live|current|latest|real[- ]time)\b/iu,
    /\b(?:don't|do not) have (?:access to )?(?:live|real[- ]time) information\b/iu,
    /截至.{0,24}(?:知识截止|知识更新)/u,
    /截至.{0,24}我(?:可|能)核实的公开记录/u,
    /无法.{0,12}(?:核实|确认).{0,12}(?:实时|当前|最新)/u,
  ].some(pattern => pattern.test(text));
}

/** DeepSeek Responses API 原生搜索 */
function deepseekResponsesUrl(baseUrl?: string): string {
  return responsesUrl(baseUrl || 'https://api.deepseek.com');
}

async function deepseekSearch(query: string, apiKey: string, signal?: AbortSignal, baseUrl?: string): Promise<SearchResult> {
  let lastError = '';
  // 超时重试一次：查询幂等（同 query 重搜）；外部 abort（用户中止/外层工具超时）不重试
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const timeoutSignal = AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS);
      const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const resp = await fetch(deepseekResponsesUrl(baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'deepseek-flash',
          input: deepseekSearchInput(query),
          tools: [{ type: 'deepseek_web_search' }],
        }),
        signal: merged,
      });
      if (!resp.ok) return { error: `HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}` };

      const data = await resp.json() as DeepSeekResponsesSearchResponse;
      const parsed = parseDeepSeekSearchResponse(data);
      if (!parsed) return { error: 'API did not return an answer with completed native search results' };
      const joined = parsed.sources.length
        ? `${parsed.text}\n\nSources:\n${parsed.sources.map((source, index) => {
          const title = source.title || source.url;
          const published = source.published_at ? ` — ${source.published_at}` : '';
          return `${index + 1}. ${title}${published}\n   ${source.url}`;
        }).join('\n')}`
        : parsed.text;
      // Limit output to prevent token waste (max ~2000 chars)
      return { text: joined.length > 2000 ? joined.slice(0, 2000) + '...(truncated)' : joined };
    } catch (err) {
      const e = err as Error;
      lastError = e.message;
      // 仅超时可重试一次；外部 abort 立即返回
      const isTimeout = e.name === 'TimeoutError' || /timeout/i.test(e.message);
      if (!isTimeout || signal?.aborted) break;
    }
  }
  return { error: lastError };
}

interface DeepSeekSearchSource {
  url: string;
  title?: string;
  published_at?: string | null;
}

interface DeepSeekResponsesSearchResponse {
  output?: Array<{
    type: string;
    kind?: string;
    status?: string;
    action?: { type?: string; sources?: DeepSeekSearchSource[] };
    content?: Array<{ type: string; text?: string }>;
  }>;
}

/** Only accept an answer when the response proves the native search tool ran successfully. */
function parseDeepSeekSearchResponse(data: DeepSeekResponsesSearchResponse): { text: string; sources: DeepSeekSearchSource[] } | null {
  const output = data.output ?? [];
  const text = parseResponsesText(data);
  const sources: DeepSeekSearchSource[] = [];
  let completedSearch = false;
  for (const item of output) {
    if (item.type !== 'web_search_call' || item.action?.type !== 'search') continue;
    if (item.status !== 'completed') continue;
    completedSearch = true;
    for (const source of item.action.sources ?? []) {
      try {
        const url = new URL(source.url);
        if ((url.protocol === 'https:' || url.protocol === 'http:') && !sources.some(existing => existing.url === url.href)) {
          sources.push({ ...source, url: url.href });
        }
      } catch {
        // Ignore malformed URLs in untrusted search output.
      }
    }
  }
  if (!completedSearch || !text) return null;
  return { text, sources };
}

/** 解析 Responses API 输出：跳过 reasoning/thinking，拼接 message 文本（deepseek 与 qwen 共用） */
function parseResponsesText(
  data: { output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> },
): string {
  const texts: string[] = [];
  for (const item of data.output || []) {
    // Skip reasoning/thinking content — only keep search results and output
    if (item.type === 'reasoning') continue;
    if (item.content) for (const c of item.content) { if (c.text) texts.push(c.text); }
  }
  return texts.join('\n\n');
}

/** qwen native search always uses the DashScope Responses endpoint. */
export async function qwenSearch(
  query: string,
  apiKey: string,
  model: string,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SearchResult> {
  return dashscopeResponsesSearch(query, apiKey, model, baseUrl, signal, QWEN_RESPONSES_TIMEOUT_MS);
}

/**
 * Legacy export retained for callers; it is empty because Chat Completions is no longer used.
 */
export const QWEN_CHAT_SEARCH_MODELS = new Set<string>();

/** Exact Qwen models tested for Responses web search; other names use qwen-plus. */
export const QWEN_RESPONSES_MODELS = new Set(['qwen3.8-max', 'qwen3.7-max', 'qwen3.8-2.4t-a95b']);

/**
 * qwen Responses API 单次请求超时（实测延迟波动 24s–90s+）。
 */
const QWEN_RESPONSES_TIMEOUT_MS = 30_000;

/**
 * 百炼托管模型（deepseek-v4-pro-0813）Responses API 单次请求超时：
 * 实测简单查询 ~16s、复杂法律查询 ~39s；无回退路径（qwen 免费额度已耗尽），
 * 60s 覆盖观察到的耗时，超时则明确报错。
 */
const BAILIAN_RESPONSES_TIMEOUT_MS = 60_000;

/**
 * DashScope Responses API 原生搜索 — compatible-mode/v1/responses + web_search 工具。
 * qwen Max 系列（qwen3.7-max 及之后）与百炼托管的第三方模型（deepseek-v4-pro-0813）
 * 共用此路径，返回最终文本。
 */
export async function dashscopeResponsesSearch(
  query: string,
  apiKey: string,
  model: string,
  baseUrl: string,
  signal?: AbortSignal,
  timeoutMs: number = QWEN_RESPONSES_TIMEOUT_MS,
): Promise<SearchResult> {
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch(responsesUrl(baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        input: localDateSearchInput(query),
        tools: [{ type: 'web_search' }],
      }),
      signal: merged,
    });
    if (!resp.ok) return { error: `HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}` };

    const data = await resp.json() as { output?: Array<{ type: string; status?: string; content?: Array<{ type: string; text?: string }> }> };
    const output = data.output ?? [];
    const completedSearch = output.some(item => item.type === 'web_search_call' &&
      (item.status === undefined || item.status === 'completed'));
    if (!completedSearch) return { error: 'The model did not complete a native web search.' };
    const joined = parseResponsesText(data);
    if (!joined) return { error: 'API returned no text content (empty response)' };
    return { text: joined.length > 2000 ? joined.slice(0, 2000) + '...(truncated)' : joined };
  } catch (err) {
    const e = err as Error;
    const isTimeout = !signal?.aborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message));
    return isTimeout ? { error: e.message, timeout: true } : { error: e.message };
  }
}

/**
 * qwen 搜索按 Responses API 模型白名单选择活动模型；不支持的模型使用 qwen-plus，
 * 所有路径均调用 Responses API。
 */
export function qwenSearchModel(active: string): { model: string; viaResponses: boolean } {
  if (QWEN_RESPONSES_MODELS.has(active)) return { model: active, viaResponses: true };
  return { model: QWEN_CHAT_SEARCH_MODELS.has(active) ? active : 'qwen-plus', viaResponses: true };
}

/** Use the native endpoint supported by each Qwen model; only retry Responses timeouts via qwen-plus. */
async function qwenNativeSearch(
  query: string,
  apiKey: string,
  activeModelName: string,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const selected = qwenSearchModel(activeModelName);
  const result = await dashscopeResponsesSearch(query, apiKey, selected.model, baseUrl, signal);
  if ('text' in result || !result.timeout || signal?.aborted) return result;
  return dashscopeResponsesSearch(query, apiKey, 'qwen-plus', baseUrl, signal);
}

/** 原生搜索适配器表：新增 provider 时在此登记 */
const NATIVE_SEARCH_ADAPTERS: Record<string, NativeSearchAdapter> = {
  deepseek: {
    provider: 'deepseek',
    execute: (query, apiKey, config, signal) => {
      const active = getActiveModel() ?? resolveModelConfig(config).model;
      return deepseekSearch(query, apiKey, signal, resolveBaseUrl(config, active));
    },
  },
  /** 百炼托管的第三方模型（如 deepseek-v4-pro-0813）：DashScope Responses API + web_search */
  bailian: {
    provider: 'bailian',
    execute: (query, apiKey, config, signal) => {
      const active = getActiveModel() ?? config.model.model;
      const model = detectProvider(active) === 'bailian' ? active : 'deepseek-v4-pro-0813';
      const baseUrl = resolveBaseUrl(config, model);
      return dashscopeResponsesSearch(query, apiKey, model, baseUrl, signal, BAILIAN_RESPONSES_TIMEOUT_MS);
    },
  },
  qwen: {
    provider: 'qwen',
    execute: async (query, apiKey, config, signal) => {
      const active = getActiveModel() ?? config.model.model;
      const model = detectProvider(active) === 'qwen' ? active : 'qwen-plus';
      const baseUrl = resolveBaseUrl(config, model);
      return qwenNativeSearch(query, apiKey, model, baseUrl, signal);
    },
  },
};

/** Tavily Search API（通用 fallback 与 DeepSeek 过期/失败时的备用路径） */
async function tavilySearch(query: string, apiKey: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const timeoutSignal = AbortSignal.timeout(15000);
    const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, search_depth: 'basic', max_results: 5 }),
      signal: merged,
    });
    if (!resp.ok) return null;
    const data = await resp.json() as { results?: Array<{ title: string; url: string; content: string }> };
    return data.results?.map((r, i) =>
      `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.content.slice(0, 200)}`
    ).join('\n\n') || null;
  } catch { return null; }
}

registerTool({
  name: 'web_search',
  description: 'Search the web for current information. Prefer the active model native search. For DeepSeek, use Tavily only if native search fails or explicitly reports a knowledge cutoff or inability to verify current information. Use Tavily for providers without native search.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Search query string' } },
    required: ['query'],
  },
  async execute(params, signal?) {
    const query = params.query as string;
    const config = loadConfig();
    // 优先使用 CLI 注入的实际生效模型（/model 切换后 web_search 与主循环一致），
    // 未注入（独立 core 使用）时回退配置里的 model.model
    let activeConnection;
    try {
      activeConnection = resolveActiveModelConnection(config);
    } catch (error) {
      return { content: `Web search unavailable: ${(error as Error).message}`, isError: true };
    }
    const selectedModel = getActiveModel();
    const modelConfig = resolveModelConfig(config, activeConnection ? undefined : selectedModel ?? undefined);
    const model = activeConnection ? modelConfig.model : selectedModel ?? modelConfig.model;
    const provider = activeConnection?.id ?? detectProvider(model);
    const tvKey = resolveApiKey(config, 'tavily');

    const nativeResult = async (result: SearchResult, label: string): Promise<{ content: string; isError?: boolean }> => {
      if ('text' in result && !isStaleDeepSeekSearchText(result.text)) return { content: result.text };
      const stale = 'text' in result;
      const reason = stale ? 'Native search returned a response that could not verify current information.' : result.error;
      if (tvKey && !signal?.aborted) {
        const fallback = await tavilySearch(query, tvKey, signal);
        if (fallback) return { content: `${fallback}\n\n_(via Tavily fallback)_` };
        return { content: `${label} search could not be verified and the Tavily fallback failed.`, isError: true };
      }
      return { content: `${label} search error: ${reason}; no usable Tavily fallback is available.`, isError: true };
    };

    // Explicit API profiles (and direct protocol settings) use their declared native
    // search protocol before any generic search provider or Tavily fallback.
    const configuredNativeSearch = modelConfig.nativeSearch;
    if (configuredNativeSearch === 'qwen' || supportsNativeSearch(configuredNativeSearch)) {
      let nativeConfig = modelConfig;
      if (!activeConnection) {
        try { nativeConfig = { ...nativeConfig, baseUrl: resolveBaseUrl(config, model) }; }
        catch (error) { return { content: `Web search unavailable: ${(error as Error).message}`, isError: true }; }
      }
      if (!activeConnection) {
        nativeConfig = {
          ...nativeConfig,
          model,
          apiKey: resolveApiKey(config, resolveModelProvider(config, model)),
        };
      }
      if (nativeConfig.apiKey) {
        let result: SearchResult;
        if (configuredNativeSearch === 'deepseek') {
          const baseUrl = nativeConfig.baseUrl || resolveBaseUrl(config, model);
          result = await deepseekSearch(query, nativeConfig.apiKey, signal, baseUrl);
        } else if (configuredNativeSearch === 'qwen') {
          result = await qwenNativeSearch(query, nativeConfig.apiKey, model, nativeConfig.baseUrl, signal);
        } else {
          result = await searchWithNativeProtocol(nativeConfig, configuredNativeSearch, query, signal);
        }
        return nativeResult(result, activeConnection?.name ?? PROVIDER_LABELS[provider] ?? provider);
      }
    }

    // 1. 有原生搜索适配器且配置了 key → 首先调用原生搜索。
    const adapter = activeConnection ? undefined : NATIVE_SEARCH_ADAPTERS[provider];
    if (adapter) {
      const key = resolveApiKey(config, adapter.provider);
      if (key) {
        const result = await adapter.execute(query, key, config, signal);
        return nativeResult(result, PROVIDER_LABELS[provider] || provider);
      }
    }

    // 2. 通用 fallback: Tavily（key 统一解析：TAVILY_API_KEY 环境变量 > providerKeys.tavily）
    if (tvKey) {
      const result = await tavilySearch(query, tvKey, signal);
      if (result) return { content: result + '\n\n_(via Tavily)_' };
    }

    // 3. 全部失败：按实际 provider 提示（有原生适配器 → 提示其 key 环境变量；
    //    无适配器（openai/自定义）→ 说明无原生搜索，统一给 Tavily 出口）
    const label = PROVIDER_LABELS[provider] || provider;
    const nativeHint = NATIVE_SEARCH_ADAPTERS[provider]
      ? `Set ${envVarForProvider(provider)} env var to enable ${label} native search`
      : `no native search adapter for ${label} (${model})`;
    return {
      content: `Web search unavailable: ${nativeHint}; or set TAVILY_API_KEY env var (or providerKeys.tavily) to enable the Tavily fallback`,
      isError: true,
    };
  },
});
