/**
 * 模式管理 — 四态循环 + Plan Mode
 *
 * default → acceptEdits → plan → bypassPermissions → default
 */
import type { PermissionMode } from '@shenlan/core';

/** plan 态无条件 deny 的敏感命令（防泄密；先于白名单判定） */
const SENSITIVE_COMMAND_PATTERNS: RegExp[] = [
  /^\s*env\b/i,                                   // env 变量导出
  /^\s*printenv\b/i,                              // printenv
  /^\s*set\b/i,                                   // shell set（Windows cmd 变量）
  /(?:^|&&)\s*['"]?(cat|type|get-content)\b[^\r\n]*\.env\b/i, // 读取 .env
  /\.ssh\//i,                                     // ~/.ssh 路径读取
  /id_rsa|id_ed25519/i,                           // 私钥文件名
  /\.pem\b|\.key\b/i,                             // 证书/密钥文件
  /credentials|credential\.json/i,                // 凭据文件
];

/** 运行模式（扩展了权限三态 + plan） */
export type RunMode = PermissionMode | 'plan';

let currentMode: RunMode = 'default';

export function getMode(): RunMode {
  return currentMode;
}

export function setMode(mode: RunMode): void {
  currentMode = mode;
}

/** 四态循环切换 */
export function cycleMode(): RunMode {
  const order: RunMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
  const idx = order.indexOf(currentMode);
  currentMode = order[(idx + 1) % order.length];
  return currentMode;
}

/** 模式显示名 */
export function modeLabel(mode: RunMode): string {
  switch (mode) {
    case 'default': return 'NORMAL';
    case 'acceptEdits': return 'ACCEPT EDITS';
    case 'bypassPermissions': return 'BYPASS';
    case 'plan': return 'PLAN';
  }
}

/** plan 模式下是否阻止某操作 */
export function isPlanBlocked(toolName: string): boolean {
  if (currentMode !== 'plan') return false;
  // plan 态阻止所有写操作
  return ['write', 'edit', 'shell'].includes(toolName);
}

export function isPlanSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND_PATTERNS.some(pattern => pattern.test(command.trim()));
}
