import { resolve } from 'node:path';
import type { PermissionConfig } from '../config.js';
import { recordAuditEvent } from '../audit.js';
import { decidePermission, memorySaveDecision, type PermissionDecision } from '../permission.js';
import { executeToolWithTimeout } from './timeout.js';
import { getTool } from './index.js';
import { validateToolArguments } from './schema-validation.js';
import { executeShell, isHighRiskCommand, shellTaskStatus, stopBackgroundShellTask, type BackgroundShellTask } from './shell.js';
import type { ReadOnlyShellCommand } from './read-only-shell.js';
import { prepareShellCommand, verifyShellCommand, type PreparedShellCommand } from './direct-shell.js';
import { isPathSafe, isProtectedPath } from '../security.js';
import { expandHome } from './paths.js';
import { verifyDownloadProgressPathApproval, type DownloadProgressPathApproval } from '../download-progress.js';
import {
  isPlanSubagentTool,
  isPlanToolAllowed,
  runWithInheritedPlanPolicy,
  type PlanToolPolicy,
} from './plan-tool-policy.js';
import { checkHardPitfall } from './hard-pitfall.js';
import { scopedToolPermission, type ScopedPermissionContext } from '../scoped-tool-permission.js';
import type { PermissionEffect } from '../permission-rules.js';

export interface ToolApprovalRequest {
  toolName: string;
  args: Record<string, unknown>;
  decision: 'needs_confirmation';
}

export interface ToolExecutionOptions {
  permissions: PermissionConfig;
  cwd?: string;
  auditEnabled?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  approve?: (request: ToolApprovalRequest) => Promise<boolean>;
  readOnlyShell?: ReadOnlyShellCommand;
  planPolicy?: PlanToolPolicy | (() => PlanToolPolicy | undefined);
  ruleContext?: ScopedPermissionContext;
  /** Whether Auto Memory is enabled; false requires one-time confirmation for memory_save. */
  memoryAutoSave?: boolean;
  /** Whether the caller already verified a per-call high-risk confirmation phrase. */
  highRiskConfirmed?: boolean;
  /** Outcome of the bounded Auto assessment for this particular call. */
  autoAssessment?: { effect: PermissionEffect; source: 'auto-assessment' | 'classifier-unavailable' | 'auto-scope-review' };
  onBackgroundShellTask?: (task: BackgroundShellTask) => void;
  shellTaskOwner?: object;
  downloadProgressPathApproval?: DownloadProgressPathApproval;
  shellApproval?:
    | { source: 'manual'; command?: PreparedShellCommand; grantId?: string }
    | { source: 'session'; command?: PreparedShellCommand }
    | { source: 'saved'; command: PreparedShellCommand; grantId: string };
  additionalDecision?: (toolName: string, args: Record<string, unknown>) => PermissionDecision | Promise<PermissionDecision>;
}

export interface ToolExecutionResult {
  status: 'executed' | 'blocked' | 'denied' | 'cancelled' | 'failed';
  content: string;
  isError: boolean;
  images?: string[];
}

/** Shared policy and execution boundary for registered core tools. */
export async function executeToolCall(
  toolName: string,
  args: unknown,
  options: ToolExecutionOptions,
): Promise<ToolExecutionResult> {
  const cwd = options.cwd ?? process.cwd();
  const tool = getTool(toolName);
  if (!tool) {
    return finishWithoutExecution(toolName, args, options, 'blocked', 'Unknown tool', 'tool-lookup', 'blocked');
  }

  const validation = validateToolArguments(tool.inputSchema, args);
  if (!validation.valid) {
    return finishWithoutExecution(toolName, args, options, 'blocked', validation.error ?? 'Invalid tool arguments', 'argument-validation', 'blocked');
  }
  const validArgs = args as Record<string, unknown>;
  const currentPlanPolicy = () => typeof options.planPolicy === 'function' ? options.planPolicy() : options.planPolicy;
  const blockedByPlan = () => finishWithoutExecution(
    toolName, validArgs, options, 'blocked', 'This tool is blocked in read-only Plan mode.', 'plan-mode', 'blocked',
  );
  let plan: PlanToolPolicy | undefined;
  const planAllowsTool = () => {
    try {
      plan = currentPlanPolicy() ?? plan;
      return !plan || isPlanToolAllowed(toolName, validArgs, cwd, plan, options.readOnlyShell, tool.annotations?.destructiveHint);
    } catch {
      return false;
    }
  };
  if (!planAllowsTool()) return blockedByPlan();

  if (toolName === 'shell' && validArgs.download_progress !== undefined
    && !verifyDownloadProgressPathApproval(
      options.downloadProgressPathApproval,
      validArgs.download_progress,
      resolveShellWorkingDirectory(validArgs, options.cwd ?? process.cwd()),
    )) {
    return finishWithoutExecution(
      toolName, validArgs, options, 'blocked',
      'Download progress requires a per-call confirmation for the exact file path.',
      'download-path-confirmation', 'blocked',
    );
  }

  if (options.signal?.aborted) {
    return finishWithoutExecution(toolName, validArgs, options, 'cancelled', 'Tool execution cancelled', 'cancelled', 'blocked');
  }

  if (toolName === 'shell' && typeof validArgs.command === 'string' && !options.highRiskConfirmed
    && isHighRiskCommand(validArgs.command, prepareShellCommand(validArgs, cwd, options.ruleContext?.project ?? cwd))) {
    return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'High-risk Shell action blocked.', 'high-risk', 'blocked');
  }
  if ((toolName === 'write' || toolName === 'edit') && typeof validArgs.file_path === 'string') {
    const target = resolve(cwd, expandHome(validArgs.file_path));
    if (!isPathSafe(target).safe || isProtectedPath(target).blocked) {
      return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'File action denied by path protection.', 'protected-path', 'blocked');
    }
  }

  let decision = decidePermission(toolName, options.permissions, tool.annotations);
  if (plan && decision !== 'deny') decision = 'allow';
  let rule = decision === 'allow' ? 'permission' : decision === 'deny' ? 'permission-deny' : 'confirm';
  const scoped = options.ruleContext && decision !== 'deny'
    ? scopedToolPermission(tool, validArgs, cwd, options.ruleContext) : undefined;
  if (scoped?.status === 'error') {
    return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'Permission rules could not be validated.', 'scoped-rule-error', 'blocked');
  }
  const permissionRuleId = scoped?.status === 'matched' ? scoped.ruleId : undefined;
  if (scoped?.status === 'matched') {
    rule = 'scoped-rule-' + scoped.effect;
    if (scoped.effect === 'deny') decision = 'deny';
    else if (scoped.effect === 'ask') decision = 'needs_confirmation';
    else if (!(toolName.startsWith('mcp__') && tool.annotations?.destructiveHint)) decision = 'allow';
  } else if (!plan && decision === 'needs_confirmation' && options.permissions.mode === 'auto'
    && options.autoAssessment && !(toolName.startsWith('mcp__') && tool.annotations?.destructiveHint)) {
    rule = options.autoAssessment.source;
    decision = options.autoAssessment.effect === 'ask' ? 'needs_confirmation' : options.autoAssessment.effect;
  }
  if (toolName === 'memory_save' && !plan && decision !== 'deny') {
    const memoryDecision = memorySaveDecision(options.memoryAutoSave ?? true);
    decision = combineDecisions(decision, memoryDecision);
    if (memoryDecision === 'needs_confirmation' && decision === 'needs_confirmation') {
      rule = 'memory-autosave-off';
    }
  }
  if (options.additionalDecision && decision !== 'deny') {
    try {
      const extra = await options.additionalDecision(toolName, validArgs);
      if (extra === 'deny') rule = 'policy';
      else if (extra === 'needs_confirmation' && decision === 'allow') rule = 'confirm';
      decision = combineDecisions(decision, extra);
    } catch {
      return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'Tool blocked by policy evaluation error', 'policy-error', 'blocked');
    }
  }

  if (decision === 'deny') {
    return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'Tool denied by policy', rule, 'blocked', permissionRuleId);
  }

  const blockedByPitfall = () => {
    const reason = plan ? null : checkHardPitfall(toolName, validArgs, cwd);
    return reason ? finishWithoutExecution(toolName, validArgs, options, 'blocked', reason, 'pitfall', 'blocked') : undefined;
  };
  // A caller's async policy can enter Plan before the pitfall check records a hit.
  if (!planAllowsTool()) return blockedByPlan();
  const pitfallBlock = blockedByPitfall();
  if (pitfallBlock) return pitfallBlock;

  if (decision === 'needs_confirmation') {
    if (plan) {
      return finishWithoutExecution(toolName, validArgs, options, 'blocked',
        'This action requires permission and is blocked in Plan mode.', rule, 'blocked', permissionRuleId);
    }
    if (!options.approve) {
      return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'Tool requires confirmation; no approval handler is available', rule === 'confirm' ? 'confirm-required' : rule, 'blocked', permissionRuleId);
    }
    let approved = false;
    try {
      approved = await options.approve({ toolName, args: validArgs, decision: 'needs_confirmation' });
    } catch {
      return finishWithoutExecution(toolName, validArgs, options, 'blocked', 'Tool blocked because confirmation failed', 'confirm-error', 'blocked');
    }
    if (!approved) {
      return finishWithoutExecution(toolName, validArgs, options, 'denied', 'Permission denied', rule, 'denied', permissionRuleId);
    }
  }

  if (options.signal?.aborted) {
    return finishWithoutExecution(toolName, validArgs, options, 'cancelled', 'Tool execution cancelled', 'cancelled', 'blocked');
  }

  if (!planAllowsTool()) return blockedByPlan();
  if (decision === 'needs_confirmation') {
    const newPitfallBlock = blockedByPitfall();
    if (newPitfallBlock) return newPitfallBlock;
  }
  const readOnly = toolName === 'shell' ? options.readOnlyShell : undefined;
  const shellApproval = toolName === 'shell' && !plan && !readOnly
    ? options.shellApproval ?? (scoped?.status === 'matched' && scoped.shell
      ? { source: 'saved' as const, command: scoped.shell, grantId: scoped.ruleId }
      : undefined)
    : undefined;
  const onBackgroundTask = toolName === 'shell' ? options.onBackgroundShellTask : undefined;
  const grantId = shellApproval && 'grantId' in shellApproval ? shellApproval.grantId : undefined;
  if (!permissionRuleId && readOnly) rule = 'shell-read-only';
  else if (!permissionRuleId && shellApproval) rule = 'shell-' + shellApproval.source;
  if (shellApproval?.command && !verifyShellCommand(shellApproval.command, validArgs, cwd)) {
    writeAudit(toolName, validArgs, rule, 'blocked', cwd, options.auditEnabled ?? true, grantId, permissionRuleId);
    return { status: 'blocked', content: 'The approved executable or working directory changed. Request a new confirmation.', isError: true };
  }
  if (!writeAudit(toolName, validArgs, rule, 'allowed', cwd, options.auditEnabled ?? true, grantId, permissionRuleId)) {
    return { status: 'blocked', content: 'Tool blocked because the audit record could not be written', isError: true };
  }

  try {
    let executable = tool;
    if (readOnly || shellApproval?.command || onBackgroundTask || options.downloadProgressPathApproval
      || (toolName === 'shell' && options.highRiskConfirmed)) {
      executable = { ...tool, execute: (params, signal) => executeShell(params, signal, {
        readOnly, approved: shellApproval?.command, workspace: cwd, onBackgroundTask, owner: options.shellTaskOwner,
        downloadProgressPathApproval: options.downloadProgressPathApproval,
        highRiskConfirmed: options.highRiskConfirmed,
      }) };
    } else if (options.shellTaskOwner && (toolName === 'shell_status' || toolName === 'shell_kill')) {
      const execute = toolName === 'shell_status' ? shellTaskStatus : stopBackgroundShellTask;
      executable = { ...tool, execute: params => execute(params, options.shellTaskOwner) };
    }
    const runTool = () => executeToolWithTimeout(executable, validArgs, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    const result = plan && isPlanSubagentTool(toolName)
      ? await runWithInheritedPlanPolicy(plan, runTool)
      : await runTool();
    if (options.signal?.aborted) {
      return { status: 'cancelled', content: result.content || 'Tool execution cancelled', isError: true };
    }
    return {
      status: result.isError ? 'failed' : 'executed',
      content: result.content,
      isError: !!result.isError,
      images: result.images,
    };
  } catch {
    return { status: options.signal?.aborted ? 'cancelled' : 'failed', content: options.signal?.aborted ? 'Tool execution cancelled' : 'Tool execution failed', isError: true };
  }
}

function resolveShellWorkingDirectory(args: Record<string, unknown>, workspace: string): string {
  return typeof args.cwd === 'string' ? resolve(workspace, args.cwd) : workspace;
}

function combineDecisions(base: PermissionDecision, extra: PermissionDecision): PermissionDecision {
  if (base === 'deny' || extra === 'deny') return 'deny';
  if (base === 'needs_confirmation' || extra === 'needs_confirmation') return 'needs_confirmation';
  return 'allow';
}

function finishWithoutExecution(
  toolName: string,
  args: unknown,
  options: ToolExecutionOptions,
  status: ToolExecutionResult['status'],
  content: string,
  rule: string,
  auditResult: 'denied' | 'blocked',
  permissionRuleId?: string,
): ToolExecutionResult {
  writeAudit(toolName, args, rule, auditResult, options.cwd ?? process.cwd(), options.auditEnabled ?? true, undefined, permissionRuleId);
  return { status, content, isError: true };
}

function writeAudit(
  toolName: string,
  args: unknown,
  rule: string,
  result: 'allowed' | 'denied' | 'blocked',
  cwd: string,
  enabled: boolean,
  grantId?: string,
  permissionRuleId?: string,
): boolean {
  try {
    const argumentCount = args !== null && typeof args === 'object' && !Array.isArray(args)
      ? Object.keys(args).length
      : 0;
    recordAuditEvent({ tool: toolName, args: grantId ? {} : { argumentCount }, rule, result, grantId, permissionRuleId }, cwd, enabled);
    return true;
  } catch {
    return false;
  }
}
