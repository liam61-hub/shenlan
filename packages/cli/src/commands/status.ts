import { estimateTotalTokens, type Lang, type Message } from '@shenlan/core';
import type { RunMode } from '../mode.js';
import { formatTokens } from '../render.js';
import { langOf, REPORT_UI } from '../i18n.js';

function safeDisplayValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

export interface StatusReportInput {
  model: string;
  provider: string;
  routing: string;
  mode: RunMode;
  cwd: string;
  sessionId?: string;
  messages: Message[];
  contextWindow: number;
  usage: { promptTokens: number; completionTokens: number; calls: number };
}

export function buildStatusReport(input: StatusReportInput, language?: Lang): string[] {
  const ui = REPORT_UI[langOf(language)].status;
  const contextTokens = estimateTotalTokens(input.messages);
  const model = safeDisplayValue(input.model) || ui.unavailable;
  const provider = safeDisplayValue(input.provider) || ui.unavailable;
  const routing = safeDisplayValue(input.routing);
  const mode = safeDisplayValue(input.mode);
  const cwd = safeDisplayValue(input.cwd);
  const sessionId = input.sessionId ? safeDisplayValue(input.sessionId) : '';
  const context = input.contextWindow > 0
    ? ui.context(formatTokens(contextTokens), formatTokens(input.contextWindow), Math.round(contextTokens / input.contextWindow * 100))
    : ui.contextWindowUnavailable(formatTokens(contextTokens));
  const tokenUsage = input.usage.calls > 0
    ? ui.tokenUsage(
      formatTokens(input.usage.promptTokens + input.usage.completionTokens),
      formatTokens(input.usage.promptTokens),
      formatTokens(input.usage.completionTokens),
      input.usage.calls,
    )
    : ui.tokenUsageNotReported;

  return [
    `  ${ui.model}: ${model}`,
    `  ${ui.provider}: ${provider}`,
    `  ${ui.routing}: ${routing}`,
    `  ${ui.permissionMode}: ${mode}`,
    `  ${ui.workspace}: ${cwd}`,
    ...(sessionId ? [`  ${ui.sessionId}: ${sessionId}`] : []),
    context,
    tokenUsage,
  ];
}
