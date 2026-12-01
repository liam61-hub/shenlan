/**
 * /audit 与 shenlan audit 共享的格式化逻辑
 */
import { readAuditEvents, readConfigLanguage, type Lang } from '@shenlan/core';
import { langOf, REPORT_UI } from '../i18n.js';

/** 单条审计事件的展示行：时间 工具 规则 结果 参数摘要 */
export function formatAuditEvents(cwd: string, limit: number, language?: Lang): string[] {
  const locale = langOf(language) === 'zh-CN' ? 'zh-CN' : 'en-US';
  return readAuditEvents(cwd, limit).map((e) => {
    const t = new Date(e.time).toLocaleTimeString(locale, { hour12: false });
    const tool = e.tool.padEnd(8);
    const rule = e.rule.padEnd(12);
    const result = e.result.padEnd(7);
    return `${t} ${tool} ${rule} ${result} ${e.grantId ?? e.args.slice(0, 60)}`;
  });
}

/** /audit 报告：最近 10 条 + 总数 */
export function auditReport(cwd: string, language?: Lang): string {
  const ui = REPORT_UI[langOf(language)].audit;
  const total = readAuditEvents(cwd, Number.MAX_SAFE_INTEGER).length;
  if (total === 0) return ui.empty;
  const lines = formatAuditEvents(cwd, 10, language);
  return `${ui.heading(lines.length, total)}\n` + lines.map(l => `  ${l}`).join('\n');
}

/** shenlan audit 子命令：打印最近 20 条，退出码 0 */
export async function runAuditCommand(_args: string[]): Promise<number> {
  const cwd = process.cwd();
  const language = langOf(readConfigLanguage(cwd));
  const lines = formatAuditEvents(cwd, 20, language);
  if (lines.length === 0) {
    console.log(REPORT_UI[language].audit.empty);
    return 0;
  }
  for (const line of lines) console.log(`  ${line}`);
  return 0;
}
