/**
 * /prices 命令 — 查看生效价格表 / 手动触发一次官方同步
 */
import type { Lang, ShenlanConfig } from '@shenlan/core';
import {
  fallbackPriceFor,
  getEffectivePrices,
  loadUserPrices,
  pricesFilePath,
  syncPrices,
  unpricedCatalogModels,
} from '@shenlan/core';
import type { PriceSyncResult } from '@shenlan/core';
import { langOf, REPORT_UI } from '../i18n.js';

/** 展示生效价格表（模型、高峰/空闲、有效期、来源标记、文件路径、last sync） */
export function formatPricesReport(config: ShenlanConfig, language?: Lang): string {
  const ui = REPORT_UI[langOf(language)].prices;
  const loaded = loadUserPrices();
  const lines: string[] = [];
  lines.push(ui.file(pricesFilePath()));
  if (loaded.parseError) lines.push(`  ⚠ ${loaded.parseError}`);
  for (const w of loaded.warnings) lines.push(`  ⚠ ${w}`);

  const table = getEffectivePrices();
  if (table.length === 0) {
    lines.push(ui.empty);
  }
  const fetched = table
    .map(p => p.fetchedAt)
    .filter((d): d is string => Boolean(d))
    .sort()
    .at(-1);
  if (fetched) lines.push(ui.lastSync(fetched));

  for (const p of table) {
    const src = p.source === 'builtin' ? ui.sourceBuiltin : p.source === 'manual' ? ui.sourceManual : ui.sourceAuto;
    const cache = p.cacheReadPrice > 0 ? ` · ${ui.cache(p.cacheReadPrice)}` : '';
    let line = `  ${p.model} [${src}] ${ui.peak} ${p.inputPrice}/${p.outputPrice}${cache}`;
    if (p.offPeakInputPrice !== undefined && p.offPeakOutputPrice !== undefined) {
      const offCache = p.offPeakCacheReadPrice ? ` · ${ui.cache(p.offPeakCacheReadPrice)}` : '';
      line += ` · ${ui.offPeak} ${p.offPeakInputPrice}/${p.offPeakOutputPrice}${offCache}`;
    }
    if (p.contextWindow) line += ` · ${ui.context(p.contextWindow)}`;
    line += ` · ${p.effectiveDate}`;
    lines.push(line);
  }

  const longContextPricing = table.find((price) => price.longContextPricing)?.longContextPricing;
  if (longContextPricing) {
    lines.push(ui.longContext(
      longContextPricing.inputTokenThreshold,
      longContextPricing.inputMultiplier,
      longContextPricing.outputMultiplier,
      longContextPricing.cacheReadMultiplier,
    ));
  }

  // 无内置价的目录模型：按同档回退估算计费，必须显式可见（否则用户以为账面 ¥0 = 免费）
  const unpriced = unpricedCatalogModels();
  if (unpriced.length > 0) {
    lines.push(ui.unpricedWarning);
    for (const model of unpriced) {
      const fb = fallbackPriceFor(model);
      lines.push(fb
        ? ui.estimated(model, fb.inputPrice, fb.outputPrice, fb.basedOn)
        : ui.cannotEstimate(model));
    }
  }
  return lines.join('\n');
}

/** 格式化同步结果（/prices check 与启动自动同步共用） */
export function formatSyncResult(result: PriceSyncResult, language?: Lang): string {
  const ui = REPORT_UI[langOf(language)].prices;
  const lines: string[] = [];
  if (result.updated.length > 0) {
    const sources = new Set(
      result.updated
        .map(m => result.updatedSources?.[m])
        .filter((source): source is string => Boolean(source)),
    );
    lines.push(ui.updated(result.updated, [...sources]));
  }
  if (result.added.length > 0) {
    lines.push(ui.added(result.added));
  }
  if (result.skippedManual.length > 0) {
    lines.push(ui.skippedManual(result.skippedManual));
  }
  if (result.notFound.length > 0) {
    lines.push(ui.notFound(result.notFound));
  }
  if (result.failed) {
    lines.push(ui.syncFailed(result.failed.provider, result.failed.reason));
  }
  if (lines.length === 0) lines.push(ui.latest);
  return lines.join('\n');
}

/** /prices check：手动触发一次官方同步并返回结果文本 */
export async function runPricesCheck(config: ShenlanConfig): Promise<string> {
  const result = await syncPrices(['qwen', 'deepseek'], { config });
  return formatSyncResult(result, langOf(config.language));
}
