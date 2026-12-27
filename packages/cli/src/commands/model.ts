/**
 * /model 命令 — 切换或查看当前模型
 */
import chalk from 'chalk';
import type { RoutingConfig, ShenlanConfig, ReasoningEffort, CatalogModel } from '@shenlan/core';
import type { Lang } from '@shenlan/core';
import {
  updateConfig,
  debugLog,
  hasProviderKey,
  resolveApiKey,
  resolveModelProvider,
  resolveActiveModelConnection,
  detectProviderFromUrl,
  modelEffortFor,
  providerModelAllowList,
  PROVIDER_PRESETS,
} from '@shenlan/core';
import type { ModelOption } from '../context.js';
import {
  enableAuto, setPolicy, getPolicy, getLockedModel, getEffectiveModel,
  routingInfo, resetSessionSticky, lockModel, getCatalog, getModelContextWindow,
} from '../router.js';
import { langOf, MODEL_UI } from '../i18n.js';
import { providerById, type ProviderDef } from '../providers.js';
import { saveProviderModels, testConnectivity, type ConnectivityResult } from '../keys.js';

/** 默认模型（自动路由时的基准模型，未手动锁定时生效） */
export const DEFAULT_MODEL = 'deepseek-v4-flash';

let currentModel: string = DEFAULT_MODEL;

export function setModel(model: string): void {
  currentModel = model;
}

export function getModel(): string {
  return currentModel;
}

/**
 * /model 面板分组标题：按「来源端点」分组（用户确认口径）——
 * 官方 deepseek API（api.deepseek.com，独立 key）一组；百炼 DashScope
 * （dashscope 端点 + 百炼 key）一组，qwen 全系与百炼托管的 deepseek 快照同组。
 */
function groupFor(provider: string, language: Lang): string {
  const ui = MODEL_UI[language];
  switch (provider) {
    case 'auto': return ui.automaticRouting;
    case 'deepseek': return ui.deepseekOfficial;
    case 'bailian': case 'qwen': return ui.bailian;
    case 'openai': return ui.openaiOfficial;
    case 'anthropic': return 'Anthropic (Claude)';
    case 'gemini': return 'Google (Gemini)';
    default: return provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : ui.other;
  }
}

/** 定位标签：从目录能力字段推导（不做营销文案） */
function modelTag(thinking: boolean, tier: number, language: Lang): string {
  const tags = MODEL_UI[language].tags;
  if (tier >= 4) return thinking ? tags.strongestReasoning : tags.strongest;
  if (tier === 3) return tags.reasoning;
  if (tier === 2) return tags.balanced;
  return tags.fast;
}

/** 排除 chat 模型（如 deepseek-chat、gpt-5-chat-latest、chatgpt-4o-latest） */
const EXCLUDED_CHAT_MODEL_RE = /(?:^|[-_/.:])(?:chat|chatgpt)(?:$|[-_/.:])/i;

/** 排除非对话/辅助类模型（embedding、rerank、语音、生图/视频、审核、老式补全模型） */
const EXCLUDED_NON_AGENT_MODEL_RE = /(?:^|[-_/.:])(?:embed(?:ding)?s?|rerank(?:er)?|moderation|whisper|tts|transcribe|realtime|audio|speech|paraformer|cosyvoice|sambert|sensevoice|dall-e|sora|imagen|veo|wanx|flux|image|video|babbage|davinci|curie|ada)(?:$|[-_/.:])/i;

/** 判断联网/发现的模型 ID 是否应被排除（chat 模型与非对话辅助模型） */
export function isExcludedLiveModel(model: string): boolean {
  return EXCLUDED_CHAT_MODEL_RE.test(model) || EXCLUDED_NON_AGENT_MODEL_RE.test(model);
}

/** 清洗联网拉取或缓存发现的模型列表：去空白、去重、排除 chat 及非对话模型 */
export function filterLiveModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    const model = raw.trim();
    if (!model || seen.has(model) || isExcludedLiveModel(model)) continue;
    seen.add(model);
    result.push(model);
  }
  return result;
}

/**
 * 面板 provider 分组优先级：纯粹的官方模型厂商靠前，百炼等模型聚合平台往后排，自定义网关垫底。
 * bailian 与 qwen 紧邻以保证同属「百炼 DashScope」组且不分裂。
 */
const PURE_PROVIDER_ORDER: readonly string[] = [
  'deepseek',
  'openai',
  'anthropic',
  'gemini',
  'doubao',
  'zhipu',
  'kimi',
];

const PLATFORM_PROVIDER_ORDER: readonly string[] = [
  'bailian',
  'qwen',
];

function providerSortOrder(provider: string): number {
  const pureIdx = PURE_PROVIDER_ORDER.indexOf(provider);
  if (pureIdx >= 0) return pureIdx;
  const platformIdx = PLATFORM_PROVIDER_ORDER.indexOf(provider);
  if (platformIdx >= 0) return 100 + platformIdx;
  return 200;
}

/** 实时拉取模型列表的会话级缓存 TTL（5 分钟内打开 /model 秒开复用，按 r 可强制刷新） */
export const LIVE_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

interface LiveModelCacheEntry {
  models: string[];
  fetchedAt: number;
}

const liveModelCache = new Map<string, LiveModelCacheEntry>();

function cacheKeyFor(provider: string, baseUrl?: string): string {
  return `${provider}\0${baseUrl ?? ''}`;
}

export function clearLiveModelCache(): void {
  liveModelCache.clear();
}

export interface LiveProviderTarget {
  provider: string;
  apiKey: string;
  baseUrl?: string;
  def: ProviderDef;
}

/** 枚举当前配置中已配置 key 且具备模型探测端点的提供商（按纯粹原厂优先排序） */
export function configuredLiveProviders(config: ShenlanConfig): LiveProviderTarget[] {
  const activeConnection = resolveActiveModelConnection(config);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (id?: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    candidates.push(id);
  };
  for (const preset of PROVIDER_PRESETS) addCandidate(preset.id);
  for (const id of Object.keys(config.providerKeys ?? {})) addCandidate(id);
  for (const id of Object.keys(config.providerBaseUrls ?? {})) addCandidate(id);
  for (const id of Object.keys(config.providerModels ?? {})) addCandidate(id);
  if (activeConnection?.id) addCandidate(activeConnection.id);

  candidates.sort((a, b) => providerSortOrder(a) - providerSortOrder(b));

  const targets: LiveProviderTarget[] = [];
  const explicitCustomUrl = config.model.baseUrl && !detectProviderFromUrl(config.model.baseUrl)
    ? config.model.baseUrl
    : undefined;

  for (const provider of candidates) {
    if (!hasProviderKey(config, provider)) continue;
    const credential = activeConnection?.id === provider && activeConnection.apiKey
      ? activeConnection.apiKey
      : resolveApiKey(config, provider);
    if (!credential) continue;
    const def = providerById(provider) ?? providerById('custom')!;
    const baseUrl = activeConnection?.id === provider
      ? activeConnection.baseUrl
      : config.providerBaseUrls?.[provider] || (provider === 'custom' ? explicitCustomUrl : undefined);
    if (!def.testUrl && !baseUrl) continue;
    targets.push({ provider, apiKey: credential, baseUrl, def });
  }
  return targets;
}

/** 同步读取当前会话缓存的联网模型结果（用于 /model 秒开，并判断是否需要后台刷新） */
export function getCachedLiveModels(
  config: ShenlanConfig,
  now = Date.now(),
): { liveModels: Record<string, string[]>; needsRefresh: boolean; hasTargets: boolean } {
  const targets = configuredLiveProviders(config);
  const liveModels: Record<string, string[]> = {};
  let needsRefresh = false;

  for (const target of targets) {
    const entry = liveModelCache.get(cacheKeyFor(target.provider, target.baseUrl));
    if (entry) {
      liveModels[target.provider] = entry.models;
      if (now - entry.fetchedAt >= LIVE_MODEL_CACHE_TTL_MS) {
        needsRefresh = true;
      }
    } else {
      needsRefresh = true;
    }
  }
  return { liveModels, needsRefresh, hasTargets: targets.length > 0 };
}

export interface LiveModelRefreshResult {
  /** 联网可用（含有效缓存）的 provider -> 过滤后的模型列表 */
  liveModels: Record<string, string[]>;
  /** 本次实际联网拉取成功的 provider */
  succeeded: string[];
  /** 本次实际联网拉取失败或未返回有效列表的 provider */
  failed: Array<{ provider: string; reason: string }>;
  /** 本次是否全部命中未过期缓存（未发出网络请求） */
  fromCache: boolean;
}

export type ModelProbeFn = (
  provider: ProviderDef,
  apiKey: string,
  baseUrl?: string,
) => Promise<ConnectivityResult>;

/**
 * 并行向所有已配置 key 的提供商实时拉取开放模型列表：
 *  - 排除 chat 模型与非对话辅助模型
 *  - 成功后写入会话缓存并持久化到全局 config.providerModels（写失败仅记调试日志）
 *  - 离线或单厂商失败时静默回退到已有缓存/内置目录，不清空可用模型
 */
export async function refreshLiveModels(
  config: ShenlanConfig,
  options: { force?: boolean; probe?: ModelProbeFn; now?: number } = {},
): Promise<LiveModelRefreshResult> {
  const force = options.force ?? false;
  const probe = options.probe ?? testConnectivity;
  const now = options.now ?? Date.now();
  const targets = configuredLiveProviders(config);
  const liveModels: Record<string, string[]> = {};
  const toFetch: LiveProviderTarget[] = [];

  for (const target of targets) {
    const entry = liveModelCache.get(cacheKeyFor(target.provider, target.baseUrl));
    if (!force && entry && now - entry.fetchedAt < LIVE_MODEL_CACHE_TTL_MS) {
      liveModels[target.provider] = entry.models;
    } else {
      toFetch.push(target);
    }
  }

  if (toFetch.length === 0) {
    return { liveModels, succeeded: [], failed: [], fromCache: true };
  }

  const succeeded: string[] = [];
  const failed: Array<{ provider: string; reason: string }> = [];

  const results = await Promise.all(toFetch.map(async (target) => {
    try {
      const res = await probe(target.def, target.apiKey, target.baseUrl);
      return { target, res };
    } catch (err) {
      return { target, res: { ok: false, error: (err as Error).message } as ConnectivityResult };
    }
  }));

  for (const { target, res } of results) {
    const key = cacheKeyFor(target.provider, target.baseUrl);
    if (!res.ok) {
      const reason = res.status ? `HTTP ${res.status}` : (res.error ?? 'network error');
      failed.push({ provider: target.provider, reason });
      debugLog('/model live refresh failed', { provider: target.provider, reason });
      continue;
    }
    const filtered = filterLiveModels(res.models ?? []);
    if (filtered.length === 0) {
      failed.push({ provider: target.provider, reason: 'empty model list' });
      debugLog('/model live refresh returned no selectable models', { provider: target.provider });
      continue;
    }
    liveModelCache.set(key, { models: filtered, fetchedAt: now });
    liveModels[target.provider] = filtered;
    succeeded.push(target.provider);
    config.providerModels = { ...(config.providerModels ?? {}), [target.provider]: filtered };
    try {
      saveProviderModels(target.provider, filtered, 'global');
    } catch (err) {
      debugLog('/model live cache persistence failed', {
        provider: target.provider,
        error: (err as Error).message,
      });
    }
  }

  return { liveModels, succeeded, failed, fromCache: false };
}

/**
 * 构建 /model 面板选项（对齐 Codex CLI 样式）：
 * 置顶 Default（自动路由）项，随后按「纯粹模型原厂 → 百炼等聚合平台 → 自定义网关」分组列出已配置 key 的模型；
 *  - 联网成功（liveModels[provider] 过滤后非空）：以接口返回的可用模型为准，内置目录仅补全能力/上下文/effort 元信息
 *  - 离线或接口失败：回退到内置目录 + 本地缓存 providerModels（同样排除 chat 与非对话模型）
 * 手动锁定态下 ✔ 只在锁定模型行，自动路由态下 ✔ 在 Default 行。
 */
export function buildModelOptions(
  config: ShenlanConfig,
  language: Lang = langOf(config.language),
  liveModels?: Readonly<Record<string, readonly string[]>>,
): ModelOption[] {
  const lang = langOf(language);
  const ui = MODEL_UI[lang];
  const manual = getPolicy() === 'manual';
  const locked = getLockedModel();
  const currentModel = manual ? (locked || getEffectiveModel()) : getEffectiveModel();

  const options: ModelOption[] = [
    {
      kind: 'auto',
      model: 'Default',
      provider: 'auto',
      group: ui.automaticRouting,
      contextWindow: 0,
      available: true,
      current: !manual,
      tag: ui.tags.auto('auto', getModel()),
      priceText: '',
    },
  ];

  const catalogByProvider = new Map<string, CatalogModel[]>();
  const providerOrder: string[] = [];
  const seenProviders = new Set<string>();
  const registerProvider = (provider: string) => {
    if (!provider || seenProviders.has(provider)) return;
    seenProviders.add(provider);
    providerOrder.push(provider);
  };

  for (const c of getCatalog()) {
    let list = catalogByProvider.get(c.provider);
    if (!list) {
      list = [];
      catalogByProvider.set(c.provider, list);
    }
    list.push(c);
    registerProvider(c.provider);
  }
  for (const provider of Object.keys(liveModels ?? {})) registerProvider(provider);
  for (const provider of Object.keys(config.providerModels ?? {})) registerProvider(provider);

  providerOrder.sort((a, b) => providerSortOrder(a) - providerSortOrder(b));

  const seenModels = new Set<string>();
  const pushCatalogModel = (c: CatalogModel) => {
    if (seenModels.has(c.model)) return;
    seenModels.add(c.model);
    options.push({
      kind: 'model',
      model: c.model,
      provider: c.provider,
      group: groupFor(c.provider, lang),
      contextWindow: c.contextWindow,
      available: true,
      current: manual && c.model === currentModel,
      tag: modelTag(c.thinking, c.tier, lang),
      priceText: '',
      ...(c.effortLevels?.length ? {
        effortLevels: c.effortLevels,
        ...(modelEffortFor(config, c.model) ? { effort: modelEffortFor(config, c.model) } : {}),
      } : {}),
    });
  };
  const pushDiscoveredModel = (provider: string, model: string) => {
    if (seenModels.has(model)) return;
    seenModels.add(model);
    options.push({
      kind: 'model',
      model,
      provider,
      group: groupFor(provider, lang),
      contextWindow: 0,
      available: true,
      current: manual && model === currentModel,
      tag: ui.tags.discovered,
      priceText: '',
    });
  };

  for (const provider of providerOrder) {
    if (!hasProviderKey(config, provider)) continue;
    const catalogEntries = catalogByProvider.get(provider) ?? [];
    const liveList = liveModels?.[provider] ? filterLiveModels(liveModels[provider]!) : [];
    const startIdx = options.length;

    if (liveList.length > 0) {
      // 方案 C：联网成功时以接口实际返回为准，目录内模型置前并保留能力元信息
      const liveSet = new Set(liveList);
      for (const c of catalogEntries) {
        if (liveSet.has(c.model)) pushCatalogModel(c);
      }
      for (const model of liveList) {
        pushDiscoveredModel(provider, model);
      }
    } else {
      // 离线 / 接口失败回退：内置目录 + 本地缓存发现模型
      for (const c of catalogEntries) {
        pushCatalogModel(c);
      }
      const cached = filterLiveModels(config.providerModels?.[provider] ?? []);
      for (const model of cached) {
        pushDiscoveredModel(provider, model);
      }
    }

    // 模型白名单（providerModelAllow.<provider>）：接口通常返回整个业务空间的模型，
    // 但 API Key 可能在控制台配了「访问模型范围」——按白名单裁剪，并补上名单里
    // 点名但这次没返回的模型，保证用户配置的模型一定可选。
    const allow = providerModelAllowList(config, provider);
    if (allow) {
      const allowed = new Set(allow);
      for (let i = options.length - 1; i >= startIdx; i--) {
        if (!allowed.has(options[i]!.model)) options.splice(i, 1);
      }
      for (const model of allow) {
        if (!options.some(o => o.provider === provider && o.model === model)) {
          pushDiscoveredModel(provider, model);
        }
      }
    }
  }

  // 手动锁定的模型不在列表（自定义模型名/别名或被过滤项）时补一项，保证选中态可见。
  // 必须插进同 provider 组的末尾：追加到列表尾部会再起一个同名分组标题
  // （面板按组名生成 React key → duplicate key 告警，视觉上也是两段同名分组）。
  if (manual && locked && !options.some(o => o.model === locked)) {
    const provider = resolveModelProvider(config, locked);
    if (hasProviderKey(config, provider)) {
      let insertAt = options.length;
      for (let i = options.length - 1; i >= 1; i--) {
        if (options[i]!.provider === provider) {
          insertAt = i + 1;
          break;
        }
      }
      options.splice(insertAt, 0, {
        kind: 'model',
        model: locked,
        provider,
        group: groupFor(provider, lang),
        contextWindow: getModelContextWindow(locked),
        available: true,
        current: true,
        tag: ui.tags.custom,
        priceText: '',
      });
    }
  }
  return options;
}

/** Save a catalog model's effort; session-only selections update memory without writing config. */
export function setModelEffort(
  config: ShenlanConfig,
  model: string,
  effort: ReasoningEffort | 'default',
  persist: boolean,
): void {
  const next = { ...(config.modelEfforts ?? {}) };
  if (effort === 'default') delete next[model];
  else next[model] = effort;
  config.modelEfforts = next;
  if (!persist) return;
  try {
    updateConfig({ modelEfforts: next }, { scope: 'global' });
  } catch (err) {
    debugLog('/model effort persistence failed', { model, error: (err as Error).message });
  }
}

/** 面板初始选中：当前项 → 首个可用项 → 0 */
export function initialModelSelection(models: ModelOption[]): number {
  const current = models.findIndex(m => m.current);
  if (current >= 0) return current;
  const available = models.findIndex(m => m.available);
  return available >= 0 ? available : 0;
}

/**
 * 把路由状态持久化到全局配置（~/.shenlan/config.json）。
 * 写失败不阻断切换（进程内已生效），记录调试日志即可。
 */
function persistRouting(routing: RoutingConfig): void {
  try {
    updateConfig({ routing }, { scope: 'global' });
  } catch (err) {
    debugLog('/model persistence failed', { routing, error: (err as Error).message });
  }
}

export function modelCommand(args: string, language: Lang = 'en'): string {
  const ui = MODEL_UI[langOf(language)].command;
  if (!args.trim()) {
    const locked = getLockedModel();
    const info = locked
      ? chalk.white(locked) + chalk.dim(` (${ui.locked})`)
      : chalk.white(getEffectiveModel()) + chalk.dim(ui.automatic(routingInfo()));
    return chalk.dim(ui.model) + info;
  }

  const val = args.trim();
  switch (val) {
    case 'auto':
      enableAuto();
      resetSessionSticky();
      persistRouting({ policy: 'auto', lockedModel: null });
      return chalk.dim(ui.routing) + chalk.green(ui.auto);
    case 'cost-first':
      // Backward-compatible alias for configurations and command history created by older versions.
      setPolicy('auto');
      resetSessionSticky();
      persistRouting({ policy: 'auto', lockedModel: null });
      return chalk.dim(ui.routing) + chalk.green(ui.auto);
    case 'quality-first':
      setPolicy('quality-first');
      resetSessionSticky();
      persistRouting({ policy: 'quality-first', lockedModel: null });
      return chalk.dim(ui.policy) + chalk.green(ui.qualityFirst);
    default:
      // 手动锁定指定模型（policy → manual，后续路由固定用它）
      lockModel(val);
      resetSessionSticky();
      persistRouting({ policy: 'manual', lockedModel: val });
      return chalk.dim(ui.switched) + chalk.white(currentModel) + chalk.dim(` (${ui.locked})`);
  }
}
