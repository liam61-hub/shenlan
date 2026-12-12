import { AsyncLocalStorage } from 'node:async_hooks';
import { readOnlyInvocation, type ReadOnlyShellCommand } from './read-only-shell.js';

export interface PlanToolPolicy {
  /** Names selected in the user's global config, never inferred from tool annotations. */
  trustedMcpTools?: readonly string[];
  /**
   * Allow spawning sub-agents (`agent` / `background_agent`) that inherit and lock
   * this read-only Plan policy. Locked to false inside sub-agents and never set by
   * implementation-scope checks (`planEffect`).
   */
  allowReadOnlySubagents?: boolean;
}

const PLAN_TOOLS = new Set([
  'read', 'search', 'glob', 'view_image', 'web_search', 'web_fetch', 'tavily_search',
  'pitfall_search', 'ref_outline', 'ref_retrieve',
  'todo_write', 'update_plan', 'task_progress', 'ask_user_question',
]);

const PLAN_SUBAGENT_TOOLS = new Set(['agent', 'background_agent']);

const inheritedPlanPolicies = new AsyncLocalStorage<PlanToolPolicy | undefined>();

export function isPlanSubagentTool(name: string): boolean {
  return PLAN_SUBAGENT_TOOLS.has(name);
}

/** Lock a Plan policy for a sub-agent so it remains read-only and cannot spawn nested sub-agents. */
export function lockSubagentPlanPolicy(policy: PlanToolPolicy | undefined): PlanToolPolicy | undefined {
  if (!policy) return undefined;
  return { trustedMcpTools: policy.trustedMcpTools, allowReadOnlySubagents: false };
}

export function getInheritedPlanPolicy(): PlanToolPolicy | undefined {
  return inheritedPlanPolicies.getStore();
}

export function runWithInheritedPlanPolicy<T>(
  policy: PlanToolPolicy | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return inheritedPlanPolicies.run(lockSubagentPlanPolicy(policy), fn);
}

/** Tools exposed in a sub-agent's schema while running under read-only Plan policy. */
export function isPlanSubagentVisibleTool(name: string, policy: PlanToolPolicy): boolean {
  if (name === 'ask_user_question' || name === 'update_plan' || name === 'todo_write') return false;
  if (PLAN_TOOLS.has(name)) return true;
  if (name === 'shell') return true;
  return name.startsWith('mcp__') && policy.trustedMcpTools?.includes(name) === true;
}

/** Tools exposed to the interactive main agent while running in read-only Plan mode. */
export function isPlanInteractiveVisibleTool(
  name: string,
  policy: PlanToolPolicy,
  destructive = false,
): boolean {
  if (destructive) return false;
  if (name === 'exit_plan_mode' || name === 'shell' || PLAN_TOOLS.has(name)) return true;
  if (policy.allowReadOnlySubagents && isPlanSubagentTool(name)) return true;
  return name.startsWith('mcp__');
}

const SENSITIVE_SHELL = [
  /^\s*(?:env|printenv|set)\b/iu,
  /(?:^|&&)\s*['"]?(?:cat|type|get-content)\b[^\r\n]*\.env\b/iu,
  /\.ssh[/\\]|id_rsa|id_ed25519|\.pem\b|\.key\b|credentials|credential\.json/iu,
];

export function isPlanSensitiveCommand(command: string): boolean {
  return SENSITIVE_SHELL.some(pattern => pattern.test(command));
}

/** Check the closed set of Plan capabilities at the point of use. */
export function isPlanToolAllowed(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  policy: PlanToolPolicy,
  readOnlyShell?: ReadOnlyShellCommand,
  destructive = false,
): boolean {
  if (destructive) return false;
  if (PLAN_TOOLS.has(name)) return true;
  if (policy.allowReadOnlySubagents && isPlanSubagentTool(name)) return true;
  if (name.startsWith('mcp__')) return policy.trustedMcpTools?.includes(name) === true;
  return name === 'shell' && typeof args.command === 'string'
    && args.notify_on_completion !== true && args.download_progress === undefined
    && !isPlanSensitiveCommand(args.command)
    && !!readOnlyShell && !!readOnlyInvocation(readOnlyShell, args, cwd);
}
