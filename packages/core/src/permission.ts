/**
 * 权限决策 — 三态模式 + 规则引擎
 *
 * 模式：
 *   - auto: 明确安全的读操作自动允许，其他交由后续 Auto 评估或确认
 *   - bypassPermissions: 全部自动允许
 */
import type { PermissionConfig, PermissionMode } from './config.js';

/** 高风险工具（需要始终确认的操作） */
const HIGH_RISK_TOOLS: Set<string> = new Set([
  // shell 中的危险命令在 execute 阶段拦截，这里只做工具级控制
]);

/** 读操作工具 */
const READ_TOOLS = new Set([
  'read', 'search', 'glob', 'web_search', 'tavily_search', 'web_fetch',
  'pitfall_search', 'ref_outline', 'ref_retrieve', 'view_image',
  'transcribe_media', 'shell_status', 'todo_write', 'update_plan',
]);

export type PermissionDecision = 'allow' | 'deny' | 'needs_confirmation';

/** 写操作工具 */

/**
 * 判断工具调用的权限结果
 *
 * @returns allow, deny, or needs_confirmation
 */
export function decidePermission(
  toolName: string,
  config: PermissionConfig,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): PermissionDecision {
  // Explicit deny is authoritative and cannot be bypassed by allow lists or mode.
  if (config.deny.includes(toolName)) return 'deny';

  // Auto Memory is automatically allowed unless explicitly denied above.
  if (toolName === 'memory_save') return 'allow';

  // MCP annotations are advisory, but an unknown external tool must not execute
  // with default permissions without an explicit decision.
  if (toolName.startsWith('mcp__') && annotations?.destructiveHint) return 'needs_confirmation';

  // 明确允许
  if (config.allow.includes(toolName)) return 'allow';

  const mode: PermissionMode = config.mode;

  switch (mode) {
    case 'bypassPermissions':
      // 全部允许，但高风险工具仍需确认
      return HIGH_RISK_TOOLS.has(toolName) ? 'needs_confirmation' : 'allow';

    case 'auto':
    default:
      // 读操作自动允许，写操作需确认
      if (READ_TOOLS.has(toolName)) return 'allow';
      if (!toolName.startsWith('mcp__') && annotations?.readOnlyHint) return 'allow';
      return 'needs_confirmation';
  }
}

/** Backward-compatible prompt predicate; execution paths will migrate to decidePermission. */
export function needsConfirmation(
  toolName: string,
  config: PermissionConfig,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): boolean {
  return decidePermission(toolName, config, annotations) !== 'allow';
}

/** Decide whether a model-proposed memory_save call can run automatically. */
export function memorySaveDecision(autoSave = true): PermissionDecision {
  return autoSave ? 'allow' : 'needs_confirmation';
}

/**
 * 获取权限模式的可读描述
 */
export function describePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case 'auto':
      return '自动处理安全操作；不确定时请求确认';
    case 'bypassPermissions':
      return '全部允许';
  }
}
