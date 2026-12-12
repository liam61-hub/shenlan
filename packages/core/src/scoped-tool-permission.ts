import { evaluatePermissionRules, type PermissionEvaluation, type PermissionRule } from './permission-rules.js';
import { listPermissionRules } from './permission-store.js';
import { prepareShellCommand, type PreparedShellCommand } from './tools/direct-shell.js';
import type { Tool } from './tools/index.js';

export interface ScopedPermissionContext {
  project: string;
  sessionId?: string;
  sessionRules?: readonly PermissionRule[];
}

export type ScopedToolPermission =
  | (Extract<PermissionEvaluation, { status: 'matched' }> & { shell?: PreparedShellCommand })
  | Extract<PermissionEvaluation, { status: 'no-match' }>
  | { status: 'error'; error: 'invalid_rule' | 'invalid_store' };

/** Re-read saved grants so revocation takes effect before the next invocation. */
export function scopedToolPermission(
  tool: Pick<Tool, 'name' | 'mcp'>,
  args: Record<string, unknown>,
  cwd: string,
  context: ScopedPermissionContext,
): ScopedToolPermission {
  const user = listPermissionRules('user');
  const project = listPermissionRules('project', context.project);
  if (user.error || project.error) return { status: 'error', error: 'invalid_store' };
  const rules = [...user.rules, ...project.rules, ...(context.sessionRules ?? [])];
  if (rules.length === 0) return { status: 'no-match' };
  const shell = tool.name === 'shell' ? prepareShellCommand(args, cwd, context.project) : undefined;
  const result = evaluatePermissionRules({
    toolName: tool.name, args, cwd: shell?.cwd ?? cwd, project: context.project, sessionId: context.sessionId,
    executable: shell && { file: shell.file, identity: shell.identity, argv: [...shell.argv] },
    mcp: tool.mcp,
  }, rules);
  if (result.status !== 'matched' || tool.name !== 'shell' || result.effect !== 'allow') return result;
  return shell ? { ...result, shell } : { status: 'no-match' };
}
