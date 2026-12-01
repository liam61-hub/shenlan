/**
 * /model 命令 — 切换或查看当前模型
 */
import chalk from 'chalk';
import type { RoutingConfig, ShenlanConfig } from '@shenlan/core';
import type { Lang } from '@shenlan/core';
import { updateConfig, debugLog, hasProviderKey, getPrice, resolveModelProvider } from '@shenlan/core';
import type { ModelOption } from '../context.js';
import {
  enableAuto, setPolicy, getPolicy, getLockedModel, getEffectiveModel,
  routingInfo, resetSessionSticky, lockModel, getCatalog, getModelContextWindow,
} from '../router.js';
import { langOf, MODEL_UI } from '../i18n.js';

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

/** 价格段：'¥x/¥y per Mtok'，查不到价格数据时返回 ''（面板省略该段） */
function priceTextFor(model: string): string {
  const p = getPrice(model);
  if (!p) return '';
  const fmt = (n: number) => `¥${Number(n.toFixed(2))}`;
  return `${fmt(p.inputPrice)}/${fmt(p.outputPrice)} per Mtok`;
}

/**
 * 构建 /model 面板选项（对齐 Codex CLI 样式）：
 * 置顶 Default（自动路由）项，随后按目录顺序列出全部模型；
 * 手动锁定态下 ✔ 只在锁定模型行，自动路由态下 ✔ 在 Default 行。
 */
export function buildModelOptions(config: ShenlanConfig, language: Lang = langOf(config.language)): ModelOption[] {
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
      tag: ui.tags.auto('cost-first', getModel()),
      priceText: '',
    },
  ];

  for (const c of getCatalog()) {
    options.push({
      kind: 'model',
      model: c.model,
      provider: c.provider,
      group: groupFor(c.provider, lang),
      contextWindow: c.contextWindow,
      available: hasProviderKey(config, c.provider),
      current: manual && c.model === currentModel,
      tag: modelTag(c.thinking, c.tier, lang),
      priceText: priceTextFor(c.model),
    });
  }

  // 厂商接口动态发现的目录外模型：可手动选择，但不进入自动路由。
  for (const [provider, models] of Object.entries(config.providerModels ?? {})) {
    for (const model of models ?? []) {
      if (options.some((o) => o.model === model)) continue;
      options.push({
        kind: 'model',
        model,
        provider,
        group: groupFor(provider, lang),
        contextWindow: 0,
        available: hasProviderKey(config, provider),
        current: manual && model === currentModel,
        tag: ui.tags.discovered,
        priceText: '',
      });
    }
  }

  // 手动锁定的模型不在目录（自定义模型名）时追加为一项，保证选中态可见
  if (manual && locked && !options.some(o => o.model === locked)) {
    const provider = resolveModelProvider(config, locked);
    options.push({
      kind: 'model',
      model: locked,
      provider,
      group: groupFor(provider, lang),
      contextWindow: getModelContextWindow(locked),
      available: true,
      current: true,
      tag: ui.tags.custom,
      priceText: priceTextFor(locked),
    });
  }
  return options;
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
      persistRouting({ policy: 'cost-first', lockedModel: null });
      return chalk.dim(ui.routing) + chalk.green(ui.autoCostFirst);
    case 'cost-first':
      setPolicy('cost-first');
      resetSessionSticky();
      persistRouting({ policy: 'cost-first', lockedModel: null });
      return chalk.dim(ui.policy) + chalk.green(ui.costFirst);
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
