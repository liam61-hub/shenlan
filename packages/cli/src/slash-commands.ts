/**
 * 斜杠命令路由 — 只有已注册命令名开头的输入才走命令处理，
 * 其他以 / 开头的输入（如绝对路径 /Users/...）按普通用户消息提交，
 * 避免粘贴路径被误判为未知命令。
 */
import { slashDescriptions } from './i18n.js';
import type { Lang } from '@shenlan/core';

/** 已注册斜杠命令（含别名），命令路由与 Tab 补全共用 */
export const SLASH_COMMANDS = [
  '/help', '/h',
  '/model',
  '/keys',
  '/security',
  '/goal',
  '/mcp',
  '/skills',
  '/memory',
  '/config',
  '/permissions',
  '/sessions',
  '/plan',
  '/agents', '/a',
  '/status',
  '/cost',
  '/update',
  '/context',
  '/compact',
  '/verbose',
  '/undo',
  '/pitfall',
  '/trash',
  '/temp', '/audit',
  '/cleanup',
  '/clear',
  '/stop',
  '/quit', '/exit', '/q',
  '/queue',
] as const;

/** English default for callers that need a stable description table. */
export const SLASH_COMMAND_DESCRIPTIONS = slashDescriptions('en');

/** Returns command descriptions in the selected UI language. */
export function slashCommandDescriptions(language: Lang = 'en'): Record<string, string> {
  return slashDescriptions(language);
}

const SLASH_COMMAND_SET = new Set<string>(SLASH_COMMANDS);

/** 输入是否为已注册斜杠命令（按首词匹配，大小写不敏感） */
export function isSlashCommand(input: string): boolean {
  const first = input.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  // Keep retired commands on the slash path so they receive a local “Unknown” message.
  return SLASH_COMMAND_SET.has(first) || first === '/budget' || first === '/prices';
}

/**
 * 解析带引号的命令行参数（用于 /mcp add 等斜杠子命令）。
 * 支持双引号/单引号，双引号内反斜杠可转义 " 与 \，其余字符原样保留。
 */
export function parseShellArgs(input: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        cur += input[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === ' ' || ch === '\t') {
      if (started) {
        tokens.push(cur);
        cur = '';
        started = false;
      }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) tokens.push(cur);
  return tokens;
}
