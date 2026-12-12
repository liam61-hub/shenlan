/**
 * Interactive permission modes and the transition into Plan.
 */
import { createHash } from 'node:crypto';
import { canonicalizePermissionPath, expandHome, getPlan, isPlanToolAllowed, maskSensitive, type PermissionMode } from '@shenlan/core';
import type { PlanToolPolicy, ReadOnlyShellCommand, ShenlanConfig } from '@shenlan/core';

/** Interactive modes. Plan uses its own execution gate. */
export type RunMode = PermissionMode | 'plan';

let currentMode: RunMode = 'auto';
let revision = 0;
let planProse = '';
let planFiles: string[] = [];
let planActions: PlanAction[] = [];
let approvedPlan: PlanHandoffScope | undefined;

export interface PlanAction {
  id: string;
  detail: string;
}

type PlanEffect = { file: string; action?: never } | { action: PlanAction; file?: never };

export interface PlanHandoffScope {
  prose: string;
  steps: Array<{ step: string; group?: string }>;
  files: string[];
  actions: PlanAction[];
}

export function getMode(): RunMode {
  return currentMode;
}

export function currentPlanPolicy(config: ShenlanConfig): PlanToolPolicy | undefined {
  return currentMode === 'plan'
    ? { trustedMcpTools: config.planMode?.trustedReadOnlyMcpTools, allowReadOnlySubagents: true }
    : undefined;
}

export function setMode(mode: RunMode): void {
  if (mode !== currentMode) {
    revision++;
    if (mode === 'plan' || currentMode === 'plan') clearPlanHandoff();
  }
  currentMode = mode;
}

export function capturePlanScope(prose = planProse): PlanHandoffScope {
  return {
    prose: prose.trim(),
    steps: getPlan().map(({ step, group }) => ({ step, group })),
    files: [...planFiles],
    actions: [...planActions],
  };
}

function describePlanAction(tool: string, args: Record<string, unknown>, cwd: string): PlanAction {
  const directory = canonicalizePermissionPath(tool === 'shell' && typeof args.cwd === 'string'
    ? expandHome(args.cwd) : cwd, cwd);
  const identity = JSON.stringify([tool, directory, args], (_name, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
      : value);
  const id = createHash('sha256').update(identity).digest('hex');
  const hidden = /api.?key|secret|token|password|passwd|authorization|credential/iu;
  const parameters = JSON.stringify(args, (name, value: unknown) => {
    if (hidden.test(name)) return '[redacted]';
    if (typeof value === 'string') return maskSensitive(value);
    return value;
  });
  return { id, detail: tool + ' ' + parameters + (tool === 'shell' && directory ? ' @ ' + JSON.stringify(directory) : '') };
}

export function planEffect(
  tool: string, args: Record<string, unknown>, cwd: string,
  shell: ReadOnlyShellCommand | undefined, destructive: boolean | undefined, config: ShenlanConfig,
): PlanEffect | undefined {
  if (tool === 'goal_complete' || tool === 'shell_status' || isPlanToolAllowed(tool, args, cwd, {
    trustedMcpTools: config.planMode?.trustedReadOnlyMcpTools,
  }, shell, destructive)) return;
  if ((tool === 'write' || tool === 'edit') && typeof args.file_path === 'string') {
    const file = canonicalizePermissionPath(expandHome(args.file_path), cwd);
    if (file) return { file };
  }
  return { action: describePlanAction(tool, args, cwd) };
}

export function planEffectApproved(scope: PlanHandoffScope, effect: PlanEffect): boolean {
  return effect.file !== undefined ? scope.files.includes(effect.file)
    : scope.actions.some(({ id }) => id === effect.action.id);
}

export function planActionInScope(
  scope: PlanHandoffScope, tool: string, args: Record<string, unknown>, cwd: string,
  shell: ReadOnlyShellCommand | undefined, destructive: boolean | undefined, config: ShenlanConfig,
): boolean {
  if (tool === 'update_plan' && proposesPlanChange(scope, JSON.stringify(args))) return false;
  const effect = planEffect(tool, args, cwd, shell, destructive, config);
  return !effect || planEffectApproved(scope, effect);
}

export function presentPlan(
  prose: string, targets?: Pick<PlanHandoffScope, 'files' | 'actions'>,
): PlanHandoffScope {
  if (prose.trim() && prose.trim() !== planProse) {
    planProse = prose.trim();
    planFiles = [];
    planActions = [];
  }
  if (targets) {
    planFiles = [...new Set(targets.files)];
    planActions = [...targets.actions];
  }
  return capturePlanScope();
}

export function planStepsMatch(expected: PlanHandoffScope, current: PlanHandoffScope): boolean {
  return expected.steps.length === current.steps.length
    && expected.steps.every(({ step, group }, index) => step === current.steps[index]!.step
      && group === current.steps[index]!.group);
}

export function proposesPlanChange(scope: PlanHandoffScope, args: string): boolean {
  try {
    const parsed = JSON.parse(args) as { plan?: unknown } | null;
    if (!Array.isArray(parsed?.plan)) return false;
    const steps = parsed.plan
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        step: String(item.step ?? ''),
        group: typeof item.group === 'string' ? item.group.trim() || undefined : undefined,
      }));
    return !planStepsMatch(scope, { ...scope, steps });
  } catch {
    return false;
  }
}

export function planScopeIsCurrent(scope: PlanHandoffScope): boolean {
  const current = capturePlanScope();
  return scope.prose === current.prose
    && planStepsMatch(scope, current)
    && scope.files.length === current.files.length
    && scope.files.every((file, index) => file === current.files[index])
    && scope.actions.length === current.actions.length
    && scope.actions.every((action, index) => action.id === current.actions[index]!.id);
}

/** 计划确认面板的精简明细：仅展示步骤（编号、按分组），不重复列出已在计划正文展示的待修改文件与动作。 */
export function planDetails(scope: PlanHandoffScope, language: 'en' | 'zh-CN' = 'en'): string[] {
  const zh = language === 'zh-CN';
  const lines: string[] = [];
  if (scope.steps.length) {
    lines.push(`▸ ${zh ? '步骤' : 'Steps'} (${scope.steps.length})`);
    let group: string | undefined;
    scope.steps.forEach((item, index) => {
      if (item.group && item.group !== group) lines.push(`  ${item.group}`);
      group = item.group;
      lines.push(`${item.group ? '    ' : '  '}${index + 1}. ${item.step}`);
    });
  }
  return lines;
}

export function approvePlanImplementation(mode: PermissionMode, scope: PlanHandoffScope): void {
  setMode(mode);
  if (scope.prose || scope.steps.length || scope.files.length || scope.actions.length) approvedPlan = scope;
}

export function getApprovedPlan(): PlanHandoffScope | undefined {
  return approvedPlan;
}

export function clearPlanHandoff(): void {
  planProse = '';
  planFiles = [];
  planActions = [];
  finishPlanImplementation();
}

const PROSE_PLAN_HEADING = /^\s*(?:#{1,6}\s*)?(?:(?:the\s+)?(?:implementation|action|execution|proposed|original|revised|updated|new|approved)\s+)?plan\b\s*[:：.]?|^\s*(?:#{1,6}\s*)?(?:(?:实施|执行|修改|重构|开发|修复|实现|行动|新|修订|调整)(?:计划|方案|步骤)|计划\s*[:：])/imu;
const PROSE_PLAN_CUE = /\b(?:plan\s+ready|proceed with (?:the )?(?:implementation|plan|changes)|ready to implement|shall i (?:implement|proceed|apply))\b|是否(?:开始|进入)?实施|要(?:开始)?实施吗|需要我开始(?:修改|实现|执行)吗|确认后(?:开始|即可)(?:修改|实施|执行)/iu;
const PROSE_TRAILING_QUESTION = /[?？]\s*$/u;
const PROSE_QUESTION_LINES = /[?？]\s*$/gmu;

/** 判断 Plan 模式下无工具调用的文本回复是否包含待实施计划，避免普通问答或待确认提问误弹切换确认框。 */
export function shouldOfferPlanHandoff(content: string, hasPendingAction: boolean): boolean {
  const trimmed = content.trim();
  if (!trimmed) return hasPendingAction;
  if (PROSE_PLAN_CUE.test(trimmed)) return true;
  if (PROSE_TRAILING_QUESTION.test(trimmed)) return false;
  const questionLines = trimmed.match(PROSE_QUESTION_LINES);
  if (questionLines && questionLines.length >= 2) return false;
  if (hasPendingAction) return true;
  return PROSE_PLAN_HEADING.test(trimmed);
}

export function finishPlanImplementation(): void {
  approvedPlan = undefined;
}

export function modeRevision(): number {
  return revision;
}

export function implementationMode(choice: unknown): PermissionMode | undefined {
  if (choice === 'allow') return 'auto';
  if (choice === 'allow_bypass') return 'bypassPermissions';
}

/** Cycle through Auto, Plan, and Bypass modes. */
export function cycleMode(): RunMode {
  const order: RunMode[] = ['auto', 'plan', 'bypassPermissions'];
  const idx = order.indexOf(currentMode);
  setMode(order[(idx + 1) % order.length]!);
  return currentMode;
}

/** 模式显示名 */
export function modeLabel(mode: RunMode): string {
  switch (mode) {
    case 'auto': return 'AUTO';
    case 'bypassPermissions': return 'BYPASS';
    case 'plan': return 'PLAN';
  }
}
