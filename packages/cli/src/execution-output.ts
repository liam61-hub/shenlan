/**
 * execution-output.ts — Display-only classification & compact execution formatting.
 *
 * Pure functions (zero React/Ink dependency) for:
 *  - Distinguishing milestone commands, read-only exploration commands, and stateful commands
 *    (strictly for UI presentation; NEVER used for permission/security authorization)
 *  - Aggregating consecutive exploratory tools into a single live/frozen summary
 *  - Parsing task_progress events into structured MilestoneCard records
 *  - Formatting decisive Bash(...) cards for milestone, stateful, and failed shell runs
 */
import { maskSensitive, type Lang, type TodoItem } from '@shenlan/core';
import { shellActivities, shellActivityLines, type ShellActivity } from './shell-activity.js';
import { truncateWidth } from './tool-summary.js';
import { EXECUTION_UI, formatDuration, langOf } from './i18n.js';

export type ShellDisplayClass = 'milestone' | 'explore' | 'action';

export type ToolDisplayKind =
  | 'milestone-tool'
  | 'meta-hidden'
  | 'file-change'
  | 'explore'
  | 'bash'
  | 'tool';

export interface MilestoneCard {
  kind: 'stage' | 'verification' | 'todo' | 'commit';
  status: 'started' | 'in_progress' | 'completed' | 'passed' | 'failed' | 'updated';
  title: string;
  details?: string;
}

export interface BashCard {
  command: string;
  label?: string;
  outcome: 'done' | 'failed' | 'background';
  durationMs?: number;
  lines: string[];
  extraLines?: number;
}

export interface ExplorationSummary {
  reads: number;
  searches: number;
  commands: number;
  web?: number;
  durationMs?: number;
  singleFile?: string;
}

export interface LiveExplorationState {
  reads: number;
  searches: number;
  commands: number;
  web?: number;
  startedAt: number;
  currentAction: string;
  singleFile?: string;
}

const READ_ONLY_EXECUTABLES = new Set([
  'ls', 'dir', 'tree', 'pwd', 'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack',
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'where', 'type', 'readlink', 'realpath',
  'du', 'df', 'uname', 'whoami', 'hostname', 'env', 'printenv', 'echo', 'printf',
  'sort', 'uniq', 'cut', 'awk', 'tr', 'jq', 'yq', 'diff', 'cmp', 'md5sum', 'shasum', 'sha256sum',
  'date', 'ps', 'lsof', 'true', 'false', 'test', '[', 'cd',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'grep',
  'blame', 'describe', 'shortlog', 'symbolic-ref', 'check-ignore', 'name-rev', 'merge-base',
]);

const VERSION_CHECK_EXECUTABLES = new Set([
  'node', 'npm', 'pnpm', 'yarn', 'python', 'python3', 'rustc', 'cargo', 'go', 'java', 'git', 'tsc',
]);

const EXTENDED_MILESTONE_PATTERNS: Array<{ pattern: RegExp; label: (match: RegExpMatchArray) => string }> = [
  { pattern: /^git\s+(?:-[Cc]\s+\S+\s+)*(push|merge|rebase|cherry-pick)\b/i, label: m => `git ${m[1]!.toLowerCase()}` },
  { pattern: /^(npm|pnpm|yarn)\s+(install|ci|add|remove)\b/i, label: m => `${m[1]!.toLowerCase()} ${m[2]!.toLowerCase()}` },
  { pattern: /^(?:npx\s+)?(tsc|eslint|biome|mypy|ruff|jest|mocha)\b/i, label: m => m[1]!.toLowerCase() },
  { pattern: /^go\s+(test|build|vet)\b/i, label: m => `go ${m[1]!.toLowerCase()}` },
  { pattern: /^dotnet\s+(test|build)\b/i, label: m => `dotnet ${m[1]!.toLowerCase()}` },
];

function unquote(word: string): string {
  return word.replace(/^(['"])([\s\S]*)\1$/, '$2');
}

function executableOf(word: string): string {
  return unquote(word).split(/[\\/]/).at(-1)!.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

function hasOutputRedirection(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') {
      // Allow harmless stderr-to-stdout merging (2>&1) and /dev/null discard for display classification.
      const rest = command.slice(i);
      if (/^>&\s*1(?:\s|$|[;&|])/.test(rest)) continue;
      if (/^>\s*\/dev\/null(?:\s|$|[;&|])/.test(rest)) continue;
      return true;
    }
  }
  return false;
}

function isReadOnlySegment(group: string[]): boolean {
  if (!group.length) return true;
  // Strip leading VAR=val assignments.
  let offset = 0;
  while (offset < group.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(group[offset]!)) offset++;
  const rest = group.slice(offset);
  if (!rest.length) return true;

  const first = executableOf(rest[0]!);
  const args = rest.slice(1).map(unquote);

  if (first === 'sed') {
    return !args.some(arg => arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place='));
  }
  if (first === 'find') {
    return !args.some(arg => arg === '-delete' || arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir');
  }
  if (first === 'git') {
    let sub = 0;
    while (['-C', '-c', '--git-dir', '--work-tree'].includes(args[sub] ?? '')) sub += 2;
    const subcommand = args[sub];
    if (!subcommand) return true;
    if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return true;
    if (subcommand === 'branch') {
      const branchArgs = args.slice(sub + 1);
      return branchArgs.every(arg => /^(-[arlv]|--all|--remotes|--list|--verbose|--show-current|--contains|--merged|--no-merged)$/.test(arg));
    }
    if (subcommand === 'tag') {
      const tagArgs = args.slice(sub + 1);
      return tagArgs.length === 0 || (tagArgs.includes('-l') || tagArgs.includes('--list'))
        && !tagArgs.some(arg => /^(-[dasfm]|--delete|--annotate|--sign|--force|--message)$/.test(arg));
    }
    if (subcommand === 'stash') {
      const op = args[sub + 1];
      return op === 'list' || op === 'show';
    }
    if (subcommand === 'remote') {
      const op = args[sub + 1];
      return !op || op === '-v' || op === '--verbose' || op === 'show';
    }
    if (subcommand === 'config') {
      return args.slice(sub + 1).some(arg => arg === '--get' || arg === '--list' || arg === '-l');
    }
    return false;
  }
  if (VERSION_CHECK_EXECUTABLES.has(first) && args.length === 1 && /^(-v|-V|--version|version)$/.test(args[0]!)) {
    return true;
  }
  return READ_ONLY_EXECUTABLES.has(first);
}

/**
 * Display-only shell classification. NEVER use this for security or permission checks.
 */
export function classifyShellForDisplay(command: string): ShellDisplayClass {
  const trimmed = command.trim();
  if (!trimmed) return 'explore';
  if (shellActivities(trimmed).length > 0) return 'milestone';

  const tokens = trimmed.match(/"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||[;|\n]|[^\s;|]+/g) ?? [];
  const groups: string[][] = [[]];
  for (const token of tokens) {
    if (/^(?:&&|\|\||[;|\n])$/.test(token)) groups.push([]);
    else groups.at(-1)!.push(token);
  }

  // Check extended milestone patterns on each segment.
  for (const group of groups) {
    const seg = group.join(' ').trim();
    if (!seg) continue;
    for (const entry of EXTENDED_MILESTONE_PATTERNS) {
      if (entry.pattern.test(seg)) return 'milestone';
    }
  }

  if (hasOutputRedirection(trimmed) || /\$\(|`/.test(trimmed)) return 'action';

  const nonEmpty = groups.filter(group => group.length > 0);
  const hasRealCommand = nonEmpty.some(group => executableOf(group[0]!) !== 'cd');
  if (hasRealCommand && nonEmpty.every(isReadOnlySegment)) {
    return 'explore';
  }
  return 'action';
}

export function classifyToolForDisplay(name: string, shellCommand?: string): ToolDisplayKind {
  if (name === 'task_progress') return 'milestone-tool';
  if (name === 'todo_write' || name === 'update_plan') return 'meta-hidden';
  if (name === 'write' || name === 'edit') return 'file-change';
  if (name === 'read' || name === 'glob' || name === 'search' || name === 'web_search' || name === 'web_fetch' || name === 'tavily_search') return 'explore';
  if (name === 'shell') {
    return classifyShellForDisplay(shellCommand ?? '') === 'explore' ? 'explore' : 'bash';
  }
  return 'tool';
}

/** Parse `task_progress` tool result text into a structured milestone card. */
export function parseTaskProgressResult(content: string): MilestoneCard | null {
  const line = content.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  const match = line.match(
    /^(?:task_progress:\s*)?Progress recorded:\s*(stage|verification|todo|commit)\s+(started|in_progress|completed|passed|failed|updated)\s+[—-]\s+(.+)$/,
  );
  if (!match) return null;
  const kind = match[1] as MilestoneCard['kind'];
  const status = match[2] as MilestoneCard['status'];
  const rawTitle = match[3]!.trim();
  const detailMatch = rawTitle.match(/^(.+?)\s*\(([^()]+)\)$/);
  if (detailMatch && detailMatch[1]!.trim()) {
    return { kind, status, title: detailMatch[1]!.trim(), details: detailMatch[2]!.trim() };
  }
  return { kind, status, title: rawTitle };
}

/** Build a compact BashCard from a finished shell command (milestone, stateful, or failed). */
export function buildBashCard(params: {
  command: string;
  output: string;
  failed?: boolean;
  durationMs?: number;
  activities?: ShellActivity[];
  language?: Lang;
}): BashCard {
  const { command, output, failed = false, durationMs, language } = params;
  const activities = params.activities ?? shellActivities(command);
  const ui = EXECUTION_UI[langOf(language)];
  const sanitized = maskSensitive(output ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const background = /still running in the background|^\[bg-[^\]]+\] running/m.test(sanitized);

  if (activities.length > 0) {
    const activity = shellActivityLines({
      id: 'bash-card',
      activities,
      phase: 'finished',
      output,
      failed,
    });
    const label = activities.map(a => a.label).join(' / ');
    const outcome: BashCard['outcome'] = background ? 'background' : activity.failed ? 'failed' : 'done';
    const maxEvidence = outcome === 'failed' ? 5 : 3;
    const body = activity.lines.slice(1);
    const shown = body.length > 0 ? body.slice(0, maxEvidence) : [activity.lines[0]!];
    const extra = Math.max(0, body.length - maxEvidence);
    return {
      command: compactCommandTitle(command),
      label,
      outcome,
      durationMs,
      lines: shown,
      extraLines: extra > 0 ? extra : undefined,
    };
  }

  const outcome: BashCard['outcome'] = background ? 'background' : failed ? 'failed' : 'done';
  const nonEmpty = sanitized
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  if (nonEmpty.length === 0) {
    return {
      command: compactCommandTitle(command),
      outcome,
      durationMs,
      lines: [ui.noOutput],
    };
  }

  const maxLines = outcome === 'failed' ? 4 : 2;
  const shown = nonEmpty.slice(0, maxLines).map(line => truncateWidth(line, 140));
  const extra = Math.max(0, nonEmpty.length - maxLines);
  return {
    command: compactCommandTitle(command),
    outcome,
    durationMs,
    lines: shown,
    extraLines: extra > 0 ? extra : undefined,
  };
}

export function compactCommandTitle(command: string): string {
  const collapsed = command.replace(/\s+/g, ' ').trim();
  return truncateWidth(collapsed, 96);
}

/** Extract path basename for single-file exploration summaries. */
export function shortPathName(detail: string): string {
  const trimmed = detail.trim();
  if (!trimmed) return '';
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

/** Format a frozen ExplorationSummary line for `<Static>`. */
export function formatExplorationSummary(summary: ExplorationSummary, language?: Lang): string {
  const lang = langOf(language);
  const ui = EXECUTION_UI[lang];
  const elapsed = summary.durationMs !== undefined ? ` (${formatDuration(summary.durationMs, lang)})` : '';
  const web = summary.web ?? 0;

  if (summary.reads === 1 && summary.searches === 0 && summary.commands === 0 && web === 0 && summary.singleFile) {
    return `${ui.readSingle(summary.singleFile)}${elapsed}`;
  }
  if (summary.reads === 0 && summary.searches === 0 && summary.commands === 0 && web > 0) {
    return `${ui.webCount(web)}${elapsed}`;
  }

  const parts: string[] = [];
  if (summary.reads > 0) parts.push(ui.readsCount(summary.reads));
  if (summary.searches > 0) parts.push(ui.searchesCount(summary.searches));
  if (summary.commands > 0) parts.push(ui.commandsCount(summary.commands));
  if (web > 0) parts.push(ui.webCount(web));
  const sep = lang === 'zh-CN' ? '，' : ', ';
  const body = parts.join(sep);
  return lang === 'zh-CN'
    ? `${ui.exploredPrefix}：${body}${elapsed}`
    : `${ui.exploredPrefix} ${body}${elapsed}`;
}

/** Format the live in-place exploration line for `<DynamicRegion>`. */
export function formatLiveExplorationLine(
  live: LiveExplorationState,
  elapsedMs: number,
  milestoneHeadline?: string | null,
  language?: Lang,
): string {
  const lang = langOf(language);
  const ui = EXECUTION_UI[lang];
  const parts: string[] = [];
  if (live.reads > 0) parts.push(ui.readsCount(live.reads));
  if (live.searches > 0) parts.push(ui.searchesCount(live.searches));
  if (live.commands > 0) parts.push(ui.commandsCount(live.commands));
  if ((live.web ?? 0) > 0) parts.push(ui.webCount(live.web!));
  const counts = parts.length > 0 ? ` · ${parts.join(lang === 'zh-CN' ? ' / ' : ', ')}` : '';
  const current = live.currentAction ? ` · ${ui.currentPrefix}: ${truncateWidth(live.currentAction, 48)}` : '';
  const prefix = milestoneHeadline ? `[${truncateWidth(milestoneHeadline, 28)}] ` : '';
  return `${prefix}${ui.exploring}${counts}${current} (${formatDuration(elapsedMs, lang)})`;
}

/** Derive a concise active milestone headline from the task tree or latest milestone event. */
export function activeMilestoneHeadline(
  items: TodoItem[],
  currentMilestone?: MilestoneCard | null,
): string | null {
  if (items.length > 0) {
    const activeIndex = items.findIndex(item => item.status === 'in_progress');
    if (activeIndex >= 0) {
      const active = items[activeIndex]!;
      const doneCount = items.filter(item => item.status === 'completed').length;
      const prefix = `${doneCount + 1}/${items.length}`;
      const label = active.group ? `${active.group}: ${active.content}` : active.content;
      return `${prefix} ${label}`;
    }
  }
  if (currentMilestone && currentMilestone.kind === 'stage' && currentMilestone.status !== 'completed') {
    return currentMilestone.title;
  }
  return null;
}
