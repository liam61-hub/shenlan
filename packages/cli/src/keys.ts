/**
 * /keys 密钥管理面板 — 共享逻辑（条目构建 / 保存 / 删除 / 连通性测试）
 *
 * 密钥只显示掩码（尾 4 位）；Enter 进入输入模式（支持粘贴），
 * 保存后做连通性测试（失败仅黄色提示不阻塞）；Esc 取消。
 * Custom OpenAI-compatible 行走三步录入（baseUrl → key → 模型名，派生 provider）。
 * 底部显示当前作用域，g/p 切换全局/项目级（默认全局）。
 */
import type { Lang, ShenlanConfig } from '@shenlan/core';
import { updateConfig, readRawConfig, writeConfigFile, globalConfigPath, projectConfigPath, detectProvider, normalizeBaseUrl, isDashScopeHost, envVarForProvider, providerEnvVars, type ConfigScope } from '@shenlan/core';
import { PROVIDERS, providerById, DISCOVERED_MODEL_LIST_LIMIT, type ProviderDef } from './providers.js';
import { KEYS_UI, langOf } from './i18n.js';
import { verifyModelTools } from './connections.js';

export interface KeyProviderEntry {
  id: string;
  name: string;
  /** 掩码展示：尾 4 位 */
  masked: string;
  /** 配置文件中已有 key（providerKeys） */
  configured: boolean;
  /** 环境变量已设置（覆盖配置文件，显示提示） */
  envSet: boolean;
  envVar: string;
  /** 端点覆盖 providerBaseUrls[<id>]（内置行 = 覆盖值，空 = 未覆盖；派生行 = 该 provider 的端点） */
  baseUrl?: string;
  /** 配置派生的自定义行（不在 PROVIDERS 内，如 llama） */
  derived?: boolean;
}

export function maskKey(key: string): string {
  const s = key.trim();
  if (s.length <= 4) return '****';
  return `****${s.slice(-4)}`;
}

/** 环境变量 key（SHENLAN_API_KEY 优先，其次 provider 规范名/别名） */
function envKeyFor(id: string): string {
  if (process.env.SHENLAN_API_KEY) return process.env.SHENLAN_API_KEY;
  for (const n of providerEnvVars(id)) {
    const v = process.env[n];
    if (v) return v;
  }
  return '';
}

/** 构建 /keys 面板条目：内置 provider 行 + 配置派生的自定义行 + custom 入口行 */
export function buildKeyProviders(config: ShenlanConfig, language: Lang = langOf(config.language)): KeyProviderEntry[] {
  const notSet = KEYS_UI[langOf(language)].notSet;
  const entries: KeyProviderEntry[] = [];
  // 1. Built-in providers.
  for (const p of PROVIDERS) {
    if (p.custom) continue;
    const configured = Boolean(config.providerKeys?.[p.id]);
    const envKey = envKeyFor(p.id);
    const envSet = Boolean(envKey);
    entries.push({
      id: p.id,
      name: p.name,
      masked: configured ? maskKey(config.providerKeys![p.id]!) : envSet ? maskKey(envKey) : notSet,
      configured,
      envSet,
      envVar: p.envVar,
      baseUrl: config.providerBaseUrls?.[p.id] ?? '',
    });
  }
  // 2. 配置派生的自定义行（providerKeys/providerBaseUrls 中不在 PROVIDERS 的 id）
  const derivedIds = new Set<string>([
    ...Object.keys(config.providerKeys ?? {}),
    ...Object.keys(config.providerBaseUrls ?? {}),
  ]);
  for (const id of [...derivedIds].sort()) {
    if (PROVIDERS.some((p) => p.id === id)) continue;
    const key = config.providerKeys?.[id] ?? '';
    const baseUrl = config.providerBaseUrls?.[id] ?? '';
    const envKey = envKeyFor(id);
    entries.push({
      id,
      name: id.charAt(0).toUpperCase() + id.slice(1),
      masked: key ? maskKey(key) : envKey ? maskKey(envKey) : notSet,
      configured: Boolean(key),
      envSet: Boolean(envKey),
      envVar: envVarForProvider(id),
      baseUrl,
      derived: true,
    });
  }
  // 3. Custom OpenAI-compatible 入口行（尾部）
  const customDef = providerById('custom')!;
  entries.push({
    id: customDef.id,
    name: customDef.name,
    masked: notSet,
    configured: false,
    envSet: false,
    envVar: '',
  });
  return entries;
}

/** 保存 provider key 到指定作用域（0600 原子写，保留其他字段） */
export function saveProviderKey(
  provider: string,
  apiKey: string,
  scope: ConfigScope,
  cwd = process.cwd(),
  language: Lang = 'en',
): { file: string } {
  const key = apiKey.trim();
  if (!key) throw new Error(KEYS_UI[langOf(language)].apiKeyEmpty);
  const patch: Record<string, unknown> = {
    providerKeys: { [provider]: key },
  };
  const r = updateConfig(patch as unknown as Partial<ShenlanConfig>, { scope, cwd });
  return { file: r.file };
}

/** Verify using the same official endpoint and protocol that will serve agent requests. */
export async function verifyPresetModel(provider: ProviderDef, credential: string, model: string): Promise<boolean> {
  if (!provider.protocol || !provider.baseUrl || !/^[\w.-]{1,200}$/.test(model)) return false;
  return verifyModelTools({
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    apiKey: credential,
    model,
    maxTokens: 8192,
  });
}

export function savePresetModel(
  provider: ProviderDef,
  credential: string,
  model: string,
  models: string[],
  scope: ConfigScope,
): void {
  if (!provider.baseUrl || !provider.protocol) throw new Error('Native provider preset is required');
  updateConfig({
    providerKeys: { [provider.id]: credential },
    providerBaseUrls: { [provider.id]: provider.baseUrl },
    providerModels: { [provider.id]: [...new Set([model, ...models])] },
    model: { model } as ShenlanConfig['model'],
    routing: { policy: 'manual', lockedModel: model },
  }, { scope });
}

/**
 * 自定义 provider 三步录入落盘：provider 按模型名派生（detectProvider，如 gpt-5.4 → openai）；
 * baseUrl 归一化后写入 providerBaseUrls（留空不写，走内置默认端点）；默认模型同步更新。
 */
export function saveCustomProvider(
  input: { baseUrl: string; apiKey: string; model: string; provider?: string },
  scope: ConfigScope,
  cwd = process.cwd(),
  language: Lang = 'en',
): { provider: string; file: string } {
  const ui = KEYS_UI[langOf(language)];
  const apiKey = input.apiKey.trim();
  const model = input.model.trim();
  if (!apiKey) throw new Error(ui.apiKeyEmpty);
  if (!model) throw new Error(ui.modelNameEmpty);
  const provider = input.provider?.trim() || detectProvider(model);
  const patch: Record<string, unknown> = {
    providerKeys: { [provider]: apiKey },
    model: { model },
  };
  const baseUrl = normalizeBaseUrl(input.baseUrl.trim());
  if (baseUrl) patch.providerBaseUrls = { [provider]: baseUrl };
  const r = updateConfig(patch as unknown as Partial<ShenlanConfig>, { scope, cwd });
  return { provider, file: r.file };
}

/** 保存厂商模型清单；去重、排序并限制异常响应规模。 */
export function saveProviderModels(
  provider: string,
  models: string[],
  scope: ConfigScope,
  cwd = process.cwd(),
): { file: string; count: number } {
  const normalized = [...new Set(models.map((m) => m.trim()).filter((m) => m && m.length <= 200))]
    .sort()
    .slice(0, 1000);
  const r = updateConfig({ providerModels: { [provider]: normalized } }, { scope, cwd });
  return { file: r.file, count: normalized.length };
}

/** 从指定作用域删除 provider key（providerKeys 置空串，不触碰其他字段） */
export function deleteProviderKey(
  provider: string,
  scope: ConfigScope,
  cwd = process.cwd(),
): { file: string } {
  const file = scope === 'global' ? globalConfigPath() : projectConfigPath(cwd);
  const raw = readRawConfig(file) || {};
  const keys = { ...((raw.providerKeys as Record<string, unknown>) || {}) };
  delete keys[provider];
  writeConfigFile(file, { ...raw, providerKeys: keys });
  return { file };
}

/**
 * 保存 provider 端点覆盖（providerBaseUrls.<id>）：
 * 空串 = 删除覆盖、恢复内置默认端点。
 * OpenAI 兼容/Responses 类端点按 normalizeBaseUrl 归一化（剥 /v1、/anthropic 后缀，
 * 避免与 responsesUrl 拼出重复路径）；原生协议（anthropic / gemini）端点只去尾部斜杠 ——
 * 那类 baseUrl 会由 provider-native 直接拼 /v1/messages 或 /v1beta/models/...，
 * 归一化会把合法的 /apps/anthropic 改写成 /compatible-mode。
 */
export function saveProviderBaseUrl(
  provider: string,
  baseUrl: string,
  scope: ConfigScope,
  cwd = process.cwd(),
): { file: string; cleared: boolean; baseUrl: string } {
  const url = baseUrl.trim();
  if (!url) {
    const r = deleteProviderBaseUrl(provider, scope, cwd);
    return { file: r.file, cleared: true, baseUrl: '' };
  }
  const wire = providerDef(provider)?.protocol;
  const native = wire === 'anthropic' || wire === 'gemini';
  const normalized = native ? url.replace(/\/+$/, '') : normalizeBaseUrl(url);
  const r = updateConfig(
    { providerBaseUrls: { [provider]: normalized } } as unknown as Partial<ShenlanConfig>,
    { scope, cwd },
  );
  return { file: r.file, cleared: false, baseUrl: normalized };
}

/** 从指定作用域删除 provider 的 baseUrl（自定义派生行删除时连带清理） */
export function deleteProviderBaseUrl(
  provider: string,
  scope: ConfigScope,
  cwd = process.cwd(),
): { file: string } {
  const file = scope === 'global' ? globalConfigPath() : projectConfigPath(cwd);
  const raw = readRawConfig(file) || {};
  const urls = { ...((raw.providerBaseUrls as Record<string, unknown>) || {}) };
  delete urls[provider];
  writeConfigFile(file, { ...raw, providerBaseUrls: urls });
  return { file };
}

/** /v1/models 连通性探测结果（失败仅提示，不阻塞保存） */
export interface ConnectivityResult {
  ok: boolean;
  status?: number;
  error?: string;
  /** Models available through the provider's discovery endpoint. */
  models?: string[];
}

/**
 * 模型清单探测地址：
 *  - DashScope 家族（共享域名与业务空间专属域名 *.maas.aliyuncs.com）→
 *    <origin>/compatible-mode/v1/models（OpenAI 形状 data[].id，一次返回全量；
 *    原生 /api/v1/models 是 output.models 分页结构，解析器读不出且只有 20 条/页）
 *  - 其余 OpenAI 兼容端点：根路径已带版本段（如方舟 /api/v3、智谱 /api/paas/v4）
 *    只补 /models，否则补 /v1/models
 */
export function discoveryUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (isDashScopeHost(url.hostname)) {
      const base = url.pathname.replace(/\/+$/, '');
      return `${url.origin}${base.startsWith('/compatible-mode') ? base : '/compatible-mode'}/v1/models`;
    }
  } catch { /* 非法 URL 交给下面统一处理 */ }
  const base = normalizeBaseUrl(baseUrl);
  return /\/v\d+(?:\.\d+)?$/.test(base) ? `${base}/models` : `${base}/v1/models`;
}

/** 连通性测试：GET <testUrl> with Bearer；baseUrl 提供时按 host 判定拼探测路径；失败仅提示不阻塞 */
export async function testConnectivity(
  provider: ProviderDef,
  apiKey: string,
  baseUrl?: string,
): Promise<ConnectivityResult> {
  // 有 baseUrl 时按它探测：OpenAI 兼容走 discoveryUrl，原生协议拼各自的 models 路径
  // （此前 protocol 非空的 provider 一律回落 provider.testUrl，自定义端点会被测到官方域名）
  const target = baseUrl
    ? provider.protocol === 'anthropic'
      ? `${baseUrl.replace(/\/+$/, '')}/v1/models`
      : provider.protocol === 'gemini'
        ? `${baseUrl.replace(/\/+$/, '')}/v1beta/models`
        : discoveryUrl(baseUrl)
    : provider.testUrl;
  if (!target) return { ok: false, error: 'no endpoint to verify (base URL required for unknown models)' };
  const headers: Record<string, string> = provider.protocol === 'anthropic'
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : provider.protocol === 'gemini'
      ? { 'x-goog-api-key': apiKey }
      : { Authorization: `Bearer ${apiKey}` };
  try {
    const resp = await fetch(target, {
      headers,
      ...(provider.protocol ? { redirect: 'error' } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.ok) {
      let models: string[] | undefined;
      try {
        const body = await resp.json() as {
          data?: Array<{ id?: unknown }>;
          models?: Array<{ name?: unknown; supportedGenerationMethods?: unknown }>;
          // DashScope 原生 /api/v1/models：{ output: { models: [{ model, name, … }], total } }
          output?: { models?: Array<{ model?: unknown }> };
        };
        const ids = provider.protocol === 'gemini'
          ? (Array.isArray(body.models) ? body.models : [])
            .filter(item => Array.isArray(item?.supportedGenerationMethods) && item.supportedGenerationMethods.includes('generateContent'))
            .map(item => typeof item.name === 'string' && item.name.startsWith('models/') ? item.name.slice(7) : '')
          : (Array.isArray(body.data) ? body.data : []).map(item => item?.id)
            .concat((Array.isArray(body.output?.models) ? body.output!.models! : []).map(item => item?.model));
        models = [...new Set(ids.filter((id): id is string => typeof id === 'string').map(id => id.trim())
          .filter(id => id.length > 0 && id.length <= 200 && !/[\u0000-\u001f\u007f-\u009f]/u.test(id)))].slice(0, 1000);
      } catch { /* 部分兼容端点成功但不返回 JSON：仅视为连通，不阻塞 */ }
      return { ok: true, status: resp.status, models };
    }
    return { ok: false, status: resp.status };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function providerDef(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** 第 3 步模型选择结果：命中模型名，或给出可读错误 */
export type ModelChoice = { model: string } | { error: string };

/**
 * 自定义 provider 第 3 步的模型解析（与向导的发现型单选同语义）：
 *  - 有发现清单且输入为纯数字 → 按序号（1-based，仅前 DISCOVERED_MODEL_LIST_LIMIT 项可选），越界报错；
 *  - 其余输入（含无清单时的纯数字）→ 一律当模型名，支持清单未覆盖/接口未返回的模型。
 */
export function resolveModelChoice(input: string, discovered: string[] = [], language: Lang = 'en'): ModelChoice {
  const ui = KEYS_UI[langOf(language)];
  const raw = input.trim();
  if (!raw) return { error: ui.modelNameEmpty };
  const shown = discovered.slice(0, DISCOVERED_MODEL_LIST_LIMIT);
  if (shown.length > 0 && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n < 1 || n > shown.length) {
      return { error: ui.modelChoiceOutOfRange(shown.length) };
    }
    return { model: shown[n - 1]! };
  }
  return { model: raw };
}

export const KEY_SCOPE_LABELS: Record<ConfigScope, string> = {
  project: '项目级',
  global: '全局',
};
