/**
 * Shell 命令执行工具
 *
 * 超时语义对齐 Claude Code / Codex：
 *  - 默认超时 120s（单次可调 timeout，上限 600s，对齐 BASH_DEFAULT_TIMEOUT_MS / BASH_MAX_TIMEOUT_MS）
 *  - 命令超过超时后**不杀进程**：自动转入后台继续运行，工具立即返回
 *    "Command timed out after N seconds — still running in the background (id: bg-xxx)"
 *    + 已捕获的部分输出（不再输出 "Command exited with code null" 这种误导性错误）
 *  - 配套 shell_status（按 id 查询后台命令状态/输出，对齐 BashOutput）与
 *    shell_kill（按 id 终止，对齐 KillBash）
 *  - 用户中止（abort）时按进程组整体终止，避免子进程泄漏（对齐 Codex #4337 教训）
 *
 * Windows 编码处理：cmd.exe 输出为 GBK（代码页 936），Node.js 默认 UTF-8 解码会乱码。
 * 使用原始 Buffer 累积 + 检测到 UTF-8 解码失败时自动回退到 GBK。
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  readOnlyInvocation, readOnlyProgram, workspaceGitDirectory, type ReadOnlyShellCommand,
} from './read-only-shell.js';
import { splitShellWords } from './shell-words.js';
import { verifyShellCommand, type PreparedShellCommand } from './direct-shell.js';
import { maskSensitive } from '../security.js';
import {
  formatDownloadProgress,
  prepareFileDownloadMonitor,
  type DownloadProgress,
  type DownloadProgressPathApproval,
  type FileDownloadMonitor,
} from '../download-progress.js';
import { registerTool, type ToolResult } from './index.js';

const gitNullDevice = process.platform === 'win32' ? 'NUL' : devNull;

/** 默认超时（对齐 Claude Code BASH_DEFAULT_TIMEOUT_MS = 120s） */
export const SHELL_DEFAULT_TIMEOUT_MS = 120_000;
/** 单次命令最大超时（对齐 Claude Code BASH_MAX_TIMEOUT_MS = 600s） */
export const SHELL_MAX_TIMEOUT_MS = 600_000;
/** 单任务保留输出上限（超出丢旧保新，避免后台任务长期挂机撑爆内存） */
const TASK_OUTPUT_CAP = 10 * 1024 * 1024;
/** 单次返回的最大输出长度 */
const MAX_RETURN_CHARS = 8000;
const STOP_CONFIRMATION_MS = 1500;
/** 后台任务完成后保留时长（超出即清理，防止长会话内存膨胀） */
const BG_TASK_RETENTION_MS = 10 * 60 * 1000;

/** 高危命令模式表（独立于权限模式，始终生效；shell 执行内拦截与 CLI 预检共用） */
export const HIGH_RISK_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)\b/i,  // rm -rf / rm -fr
  /\bdd\s+if=/i,                                                // dd 写设备
  /\bmkfs\./,                                                   // mkfs 格式化
  /\bformat\s+[a-z]:/i,                                         // Windows format C: 等
  /\bdel\s+\/[sfq]\s+.*[\*\\]/i,                               // Windows 强制删除通配符
  /\bgit\s+push\s+--force\b/i,                                  // force push
  /\bgit\s+reset\s+--hard\b/i,                                  // hard reset
  /\bchmod\s+(-R\s+)?777\b/i,                                   // chmod 777
  /\bsudo\s+(rm|dd|mkfs|shutdown|reboot)\b/i,                   // sudo + 危险命令
  />\s*\/dev\/sd[a-z]/i,                                        // 写磁盘设备
  /\brmdir\s+\/[a-z]/i,                                         // 删除系统目录
  /\bdel\s+\/[a-z]\s+%[A-Z]+%/i,                                // Windows 删除环境变量路径
];

/** 高危命令检测：命中返回对应 pattern（供错误提示），否则 null */
export function isHighRiskCommand(command: string, prepared?: PreparedShellCommand): RegExp | null {
  if (!command) return null;
  const normalized = (program: string, args: readonly string[]) =>
    [basename(program).replace(/\.(?:exe|com)$/iu, ''), ...args].join(' ');
  const literalCommands = splitShellWords(command)?.map(([program, ...args]) => normalized(program!, args)) ?? [];
  if (prepared) literalCommands.push(normalized(prepared.file, prepared.argv));
  for (const pattern of HIGH_RISK_PATTERNS) {
    if (pattern.test(command) || literalCommands.some(literal => pattern.test(literal))) return pattern;
  }
  return null;
}

export interface BackgroundShellOutcome {
  id: string;
  status: 'completed' | 'failed' | 'killed';
  exitCode: number | null;
}

export interface BackgroundShellTask {
  id: string;
  completion: Promise<BackgroundShellOutcome>;
  download?: Pick<FileDownloadMonitor, 'readProgress'>;
}

type BackgroundShellObserver = (task: BackgroundShellTask) => void;
type ShellTaskObservation = {
  onBackgroundTask?: BackgroundShellObserver;
  owner?: object;
  download?: FileDownloadMonitor;
  downloadProgressPathApproval?: DownloadProgressPathApproval;
};

/** 后台任务（超时后继续运行，可 shell_status / shell_kill） */
export interface BackgroundTask {
  id: string;
  command: string;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | BackgroundShellOutcome['status'];
  exitCode: number | null;
  chunks: Buffer[];
  totalBytes: number;
  child?: ChildProcess;
  completion: Promise<BackgroundShellOutcome>;
  download?: FileDownloadMonitor;
  stopRequested?: boolean;
  owner?: object;
  sanitizeOutput?: (text: string) => string;
}

/** 进程级后台任务注册表（模块内共享，TUI / headless / sub-agent 共用） */
const backgroundTasks = new Map<string, BackgroundTask>();

/** 人类可读的超时时长（对齐 Codex "command timed out after X" 文案） */
export function formatTimeout(timeoutMs: number): string {
  if (timeoutMs < 1000) return `${timeoutMs}ms`;
  const seconds = timeoutMs / 1000;
  return `${seconds >= 10 ? Math.round(seconds) : Math.round(seconds * 10) / 10}s`;
}

/** 注册后台任务前清理过期/已完成任务 */
function pruneBackgroundTasks(): void {
  const cutoff = Date.now() - BG_TASK_RETENTION_MS;
  for (const [id, task] of backgroundTasks) {
    if (task.finishedAt !== undefined && task.finishedAt < cutoff) {
      backgroundTasks.delete(id);
    }
  }
}

/** 查询后台任务（供测试与诊断） */
export function listBackgroundTasks(): BackgroundTask[] {
  return Array.from(backgroundTasks.values());
}

/**
 * 将 Buffer 解码为字符串，自动处理 Windows GBK 编码
 */
function decodeBuffer(buf: Buffer): string {
  const utf8 = buf.toString('utf-8');
  // 检查是否有 UTF-8 解码失败的替换字符
  if (utf8.includes('\uFFFD')) {
    try {
      // 尝试 GBK（Windows 中文代码页 936）
      return buf.toString('gbk' as BufferEncoding);
    } catch {
      // 无 GBK 支持时回退
    }
  }
  return utf8;
}

/** 读取任务输出（脱敏 + 取末尾 N 字符，避免撑爆上下文） */
function readTaskOutput(task: BackgroundTask, maxChars: number): string {
  const text = decodeBuffer(Buffer.concat(task.chunks));
  return maskSensitive(task.sanitizeOutput?.(text) ?? text).slice(-maxChars);
}

function sanitizeGitRemoteOutput(text: string): string {
  return text.split('\n').map(line => {
    if (!line.trim()) return line;
    const match = /^([^\s]+\t)(.+?)( \((?:fetch|push)\)\r?)$/u.exec(line);
    if (!match) return '[Unrecognized remote output omitted]';
    const [, name = '', address = '', operation = ''] = match;
    if (/^[a-z][a-z0-9+.-]*::/iu.test(address)) return name + '[Remote helper URL omitted]' + operation;
    if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(address)) return line;
    try {
      const parsed = new URL(address);
      if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return line;
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return name + parsed.href + operation;
    } catch {
      return name + '[Invalid remote URL omitted]' + operation;
    }
  }).join('\n');
}

/** 按进程组整体终止（Windows 用 taskkill /T，POSIX 用负 pid 发信号） */
function killProcessGroup(child: ChildProcess | undefined): boolean {
  if (!child?.pid) return false;
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      // taskkill can report successful descendant stops on stdout even when the wrapper exits before it can be stopped.
      return result.status === 0 || (result.status !== null && !result.error && result.stdout.length > 0);
    } catch { return false; }
  }
  try {
    // detached 启动时 child 是进程组组长：负 pid 杀整组（含子进程树）
    return process.kill(-child.pid, 'SIGTERM');
  } catch { /* 进程组已不存在 */ }
  try {
    return child.kill('SIGTERM');
  } catch { return false; }
}

export function createProcessTerminationRequest(
  child: ChildProcess,
  terminate: (child: ChildProcess | undefined) => boolean = killProcessGroup,
): () => void {
  let terminationRequested = false;
  return () => {
    if (terminationRequested) return;
    try {
      terminationRequested = terminate(child);
    } catch {
      terminationRequested = false;
    }
  };
}

interface DirectCommand {
  file: string;
  argv: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  sanitizeOutput?: (text: string) => string;
  pipe?: boolean;
  stdinText?: string;
}

async function directCommand(
  invocation: NonNullable<ReturnType<typeof readOnlyInvocation>>,
  command: NonNullable<ReturnType<typeof readOnlyInvocation>>['commands'][number],
  signal?: AbortSignal,
): Promise<DirectCommand | undefined> {
  const { cwd } = invocation;
  const { name, argv, pipe } = command;
  const { file, env } = readOnlyProgram(name, invocation.workspace);
  if (!file && name === 'pwd' && process.platform === 'win32') {
    return { file: process.execPath, argv: ['-e', 'console.log(process.cwd())'], cwd, env, pipe };
  }
  if (!file) return;
  if (name !== 'git') return { file, argv, cwd, env, pipe };
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === 'version')) {
    return { file, argv, cwd, env, pipe };
  }

  const root = workspaceGitDirectory(invocation.workspace, cwd);
  if (!root) return;
  const gitDir = join(root, '.git');
  const config = join(gitDir, 'config');
  if (!lstatSync(config, { throwIfNoEntry: false })?.isFile() ||
      lstatSync(join(gitDir, 'commondir'), { throwIfNoEntry: false }) ||
      lstatSync(join(gitDir, 'objects', 'info', 'alternates'), { throwIfNoEntry: false })) return;
  const metadata = await readdir(gitDir, { withFileTypes: true, recursive: true });
  if (metadata.some(entry => entry.isSymbolicLink()) || signal?.aborted) return;

  const gitEnv = {
    ...env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: root,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitNullDevice,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_LITERAL_PATHSPECS: '1',
  };
  // Inspect local config without following includes. Git can invoke clean filters
  // during status/diff even with external diff and textconv turned off.
  const localConfig = await new Promise<string | undefined>(resolve => {
    execFile(file, ['--no-pager', 'config', '--file', config, '--no-includes', '--null', '--name-only', '--list'], {
      cwd, env: gitEnv, windowsHide: true, encoding: 'utf8', timeout: 2_000, signal,
    }, (error, stdout) => resolve(error ? undefined : stdout));
  });
  if (localConfig === undefined || localConfig.split('\0').some(key =>
    /^(?:include(?:if)?\.|filter\.|core\.fsmonitor$|extensions\.(?:worktreeconfig|partialclone)$|remote\..+\.promisor$)/iu.test(key))) return;

  return {
    file, cwd, env: gitEnv,
    sanitizeOutput: argv[0] === 'remote' && argv.length > 1 ? sanitizeGitRemoteOutput : undefined,
    argv: ['--no-pager', '-c', 'submodule.recurse=false', '-c', 'color.ui=false',
      '-c', 'diff.orderFile=' + gitNullDevice, '-c', 'core.attributesFile=' + gitNullDevice,
      '-c', 'core.excludesFile=' + gitNullDevice, '-c', 'mailmap.file=' + gitNullDevice,
      '-c', 'core.hooksPath=' + gitNullDevice, ...argv],
  };
}

async function readOnlyCommands(
  prepared: ReadOnlyShellCommand, params: Record<string, unknown>, workspace: string, signal?: AbortSignal,
): Promise<DirectCommand[] | undefined> {
  try {
    const invocation = readOnlyInvocation(prepared, params, workspace);
    if (!invocation) return;
    const commands: DirectCommand[] = [];
    for (const command of invocation.commands) {
      const direct = await directCommand(invocation, command, signal);
      if (!direct || signal?.aborted) return;
      commands.push(direct);
    }
    return commands;
  } catch {
    return;
  }
}

async function recheckReadOnlyCommand(
  prepared: ReadOnlyShellCommand, params: Record<string, unknown>, workspace: string, index: number, signal?: AbortSignal,
): Promise<DirectCommand | undefined> {
  try {
    const invocation = readOnlyInvocation(prepared, params, workspace);
    if (invocation) return await directCommand(invocation, invocation.commands[index]!, signal);
  } catch {
    return;
  }
}

export async function canExecuteReadOnlyShell(
  prepared: ReadOnlyShellCommand, params: Record<string, unknown>, workspace: string, signal?: AbortSignal,
): Promise<boolean> {
  return !!await readOnlyCommands(prepared, params, workspace, signal);
}

export async function executeShell(
  params: Record<string, unknown>,
  signal?: AbortSignal,
  direct?: ShellTaskObservation & {
    readOnly?: ReadOnlyShellCommand;
    approved?: PreparedShellCommand;
    workspace: string;
    highRiskConfirmed?: boolean;
  },
): Promise<ToolResult> {
  const command = params.command as string;
  const cwd = params.cwd as string | undefined;
  const timeoutParam = Number(params.timeout);
  const timeoutMs = Number.isFinite(timeoutParam) && timeoutParam > 0
    ? Math.min(timeoutParam, SHELL_MAX_TIMEOUT_MS)
    : SHELL_DEFAULT_TIMEOUT_MS;

  // 高危命令拦截（独立于权限模式，始终生效；仅在调用方已校验高危确认短语时放行一次）
  const hit = direct?.highRiskConfirmed ? null : isHighRiskCommand(command, direct?.approved);
  if (hit) {
    return {
      content: `HIGH RISK COMMAND BLOCKED: "${command.slice(0, 100)}" matched security pattern "${hit.source.slice(0, 40)}". This action is blocked regardless of permission mode.`,
      isError: true,
    };
  }

  const commandCwd = direct?.approved?.cwd ?? resolve(direct?.workspace ?? process.cwd(), cwd ?? '.');
  const download = params.download_progress === undefined ? undefined
    : prepareFileDownloadMonitor(params.download_progress, commandCwd, direct?.downloadProgressPathApproval);
  if (params.download_progress !== undefined && !download) {
    return { content: 'Invalid or unapproved download progress file. Confirm a regular file path that is not protected and is under the command directory, or explicitly approve the displayed external path.', isError: true };
  }
  const observation = { ...direct, download };

  if (direct?.approved) {
    const { approved, workspace } = direct;
    if (!verifyShellCommand(approved, params, workspace)) {
      return { content: 'The approved executable or working directory changed. Request a new confirmation.', isError: true };
    }
    return runShellCommand(command, cwd, timeoutMs, signal, { file: approved.file, cwd: approved.cwd, argv: [...approved.argv] }, false, observation);
  }
  if (!direct?.readOnly) return runShellCommand(command, commandCwd, timeoutMs, signal, undefined, false, observation);

  const commands = await readOnlyCommands(direct.readOnly, params, direct.workspace, signal);
  if (signal?.aborted) return { content: 'Command aborted', isError: true };
  if (!commands) {
    return { content: 'Read-only command could not be executed safely. Use read, search, glob, or web_fetch where applicable.', isError: true };
  }

  const deadline = performance.now() + timeoutMs;
  let output = '';
  let pipelineOutput = '';
  for (const [index, validated] of commands.entries()) {
    const invocation = commands.length === 1 ? validated
      : await recheckReadOnlyCommand(direct.readOnly, params, direct.workspace, index, signal);
    const remaining = deadline - performance.now();
    if (signal?.aborted) return { content: 'Command aborted', isError: true };
    if (remaining <= 0) return { content: 'Read-only command timed out.\n' + output, isError: true };
    if (!invocation || !readOnlyInvocation(direct.readOnly, params, direct.workspace)) {
      return {
        content: (output ? output.trimEnd() + '\n' : '')
          + 'Read-only command could not be executed safely. Use read, search, glob, or web_fetch where applicable.',
        isError: true,
      };
    }
    const nextIsPipe = commands[index + 1]?.pipe === true;
    const effectiveInvocation = invocation.pipe
      ? { ...invocation, stdinText: pipelineOutput }
      : invocation;
    const result = await runShellCommand(command, cwd, remaining, signal, effectiveInvocation, commands.length > 1, observation);
    if (commands.length === 1) return result;
    if (result.isError) {
      const combined = output ? (output.trimEnd() + '\n' + result.content) : result.content;
      return { content: combined.slice(-MAX_RETURN_CHARS), isError: true };
    }
    const stageOut = result.content === '(no output)' ? '' : result.content;
    if (nextIsPipe) {
      pipelineOutput = stageOut;
    } else {
      pipelineOutput = '';
      if (stageOut) output = (output + (output && !output.endsWith('\n') ? '\n' : '') + stageOut).slice(-MAX_RETURN_CHARS);
    }
  }
  return { content: output || '(no output)' };
}

function runShellCommand(
  command: string, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal,
  invocation?: DirectCommand, compound = false, observation?: ShellTaskObservation,
): Promise<ToolResult> {
  return new Promise((resolve) => {
    let resolveCompletion!: (outcome: BackgroundShellOutcome) => void;
    const completion = new Promise<BackgroundShellOutcome>(complete => { resolveCompletion = complete; });
    const task: BackgroundTask = {
      id: `bg-${randomUUID().slice(0, 8)}`,
      command,
      startedAt: Date.now(),
      status: 'running',
      exitCode: null,
      chunks: [],
      totalBytes: 0,
      completion,
      download: observation?.download,
      owner: observation?.download || observation?.onBackgroundTask ? observation.owner : undefined,
      sanitizeOutput: invocation?.sanitizeOutput,
    };
    let settled = false;
    let backgrounded = false;
    let timer: NodeJS.Timeout | undefined;
    let requestTermination = () => {};
    const onAbort = () => {
      if (settled) return;
      requestTermination();
      finish(`Command aborted: ${command.slice(0, 120)}`, true);
    };

    const finish = (content: string, isError: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ content, isError });
    };

    const options: SpawnOptions = {
      // POSIX process groups keep cancellation and background task behavior consistent.
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [invocation?.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    };
    const child = invocation
      ? spawn(invocation.file, invocation.argv, { ...options, cwd: invocation.cwd, env: invocation.env, shell: false })
      : spawn(command, { ...options, cwd, shell: true });
    if (invocation?.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE if downstream filter exits early */ });
      child.stdin.end(invocation.stdinText, 'utf8');
    }
    task.child = child;
    requestTermination = createProcessTerminationRequest(child);

    // 累积输出（丢旧保新，防后台任务无限增长）
    const pushChunk = (chunk: Buffer) => {
      let buf = chunk;
      if (task.totalBytes + buf.length > TASK_OUTPUT_CAP) {
        while (task.chunks.length > 1 && task.totalBytes + buf.length > TASK_OUTPUT_CAP) {
          task.totalBytes -= task.chunks.shift()!.length;
        }
        if (task.totalBytes + buf.length > TASK_OUTPUT_CAP && buf.length > 0) {
          buf = buf.slice(buf.length - (TASK_OUTPUT_CAP - task.totalBytes));
        }
      }
      task.chunks.push(buf);
      task.totalBytes += buf.length;
    };
    child.stdout?.on('data', pushChunk);
    child.stderr?.on('data', pushChunk);

    const enterBackground = (notice: string) => {
      if (settled || backgrounded) return;
      backgrounded = true;
      pruneBackgroundTasks();
      backgroundTasks.set(task.id, task);
      finish(notice, false);
      if (observation?.onBackgroundTask) {
        try {
          observation.onBackgroundTask({ id: task.id, completion, download: task.download });
        } catch { /* A session observer cannot interrupt Shell. */ }
      }
    };

    const onSpawn = () => {
      if (signal?.aborted) {
        // An abort can arrive before Node assigns the child PID. Retry after spawn.
        requestTermination();
        return;
      }
      if (observation?.download && !compound) {
        enterBackground(
          `Command started and is still running in the background (id: ${task.id}).\n` +
          'Check its status with shell_status(id), or terminate with shell_kill(id).',
        );
      }
    };

    child.on('error', (err) => {
      child.removeListener('spawn', onSpawn);
      if (!settled && !backgrounded) finish(`Command failed to start: ${err.message}`, true);
    });

    child.on('close', (code, sig) => {
      if (!settled) {
        // 前台正常结束（未超时）
        const output = readTaskOutput(task, MAX_RETURN_CHARS);
        if (code === 0) {
          finish(output || (compound ? '' : '(no output)'), false);
        } else {
          finish(
            `Command exited with code ${code}${sig ? ` (signal ${sig})` : ''}\n${output || `Command failed: ${command.slice(0, 100)}`}`,
            true,
          );
        }
        return;
      }
      // 已转后台：更新任务状态供 shell_status 查询
      if (backgrounded) {
        task.finishedAt = Date.now();
        task.exitCode = code;
        const stopped = task.stopRequested && (sig !== null || process.platform === 'win32' && code !== 0);
        const status = stopped ? 'killed' : code === 0 ? 'completed' : 'failed';
        task.status = status;
        resolveCompletion({ id: task.id, status, exitCode: code });
      }
    });

    child.once('spawn', onSpawn);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    if (!observation?.download || compound) {
      // Timeout moves ordinary long-running commands into the background without killing them.
      if (!settled) timer = setTimeout(() => {
        if (compound) {
          killProcessGroup(child);
          finish(`Read-only command timed out after ${formatTimeout(timeoutMs)}`, true);
          return;
        }
        const partial = readTaskOutput(task, 4000);
        const notice =
          `Command timed out after ${formatTimeout(timeoutMs)} — still running in the background (id: ${task.id}).\n` +
          `Check its status with shell_status(id), or terminate with shell_kill(id).` +
          (partial ? `\n--- partial output ---\n${partial}` : '');
        enterBackground(notice);
      }, timeoutMs);
    }
  });
}

registerTool({
  name: 'shell',
  description:
    'Execute a shell command and return its stdout/stderr. ' +
    'Default timeout: 120s, max 600s. If the command exceeds the timeout it is NOT killed — ' +
    'it keeps running in the background and the result tells you its id; use shell_status to check its output and shell_kill to terminate it. ' +
    'Use for build, test, git, and file operations.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to execute (use PowerShell on Windows)',
      },
      cwd: {
        type: 'string',
        description: 'Working directory for the command (optional)',
      },
      timeout: {
        type: 'integer',
        description: `Timeout in milliseconds (default: ${SHELL_DEFAULT_TIMEOUT_MS}, max: ${SHELL_MAX_TIMEOUT_MS}). On timeout the command keeps running in the background.`,
      },
      notify_on_completion: {
        type: 'boolean',
        description: 'In interactive sessions, monitor a background command and continue the conversation when it exits. Use for downloads and installations whose result should be verified and reported without another user message.',
      },
      download_progress: {
        type: 'object',
        description: 'Track a known partial download file even when the command emits no progress logs. Provide the path used by the command and its verified total size when known. The exact file path requires per-call user confirmation. In interactive sessions, this also enables completion notifications.',
        properties: {
          file_path: { type: 'string', description: 'Partial download file path, absolute or relative to the command directory' },
          total_bytes: { type: 'integer', description: 'Verified total size in bytes, if known' },
        },
        required: ['file_path'],
      },
    },
    required: ['command'],
  },
  execute: executeShell,
});

/** 查询后台命令状态与输出（对齐 Claude Code BashOutput） */
registerTool({
  name: 'shell_status',
  description:
    'Check the status and latest output of a background shell command (created when a shell command timed out). ' +
    'Pass the id returned in the timeout message (e.g. bg-xxxx).',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Background command id (bg-xxxx)' },
    },
    required: ['id'],
  },
  execute: params => shellTaskStatus(params),
});

function visibleBackgroundTask(id: unknown, owner?: object): BackgroundTask | undefined {
  const task = backgroundTasks.get(String(id || ''));
  return task && (!task.owner || task.owner === owner) ? task : undefined;
}

export async function shellTaskStatus(params: Record<string, unknown>, owner?: object): Promise<ToolResult> {
  const task = visibleBackgroundTask(params.id, owner);
  if (!task) return { content: `Unknown background command id: ${params.id}`, isError: true };
  let download: DownloadProgress | undefined;
  if (task.download && task.status === 'running') {
    try {
      download = await task.download.currentProgress();
    } catch {
      download = { state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null };
    }
  }
  const elapsed = Math.round(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000);
  const statusLine =
    `[${task.id}] ${task.status}${task.exitCode !== null ? ` (exit ${task.exitCode})` : ''} — ${elapsed}s elapsed — ${task.command}`;
  const output = readTaskOutput(task, MAX_RETURN_CHARS);
  const progress = download && task.status === 'running' ? formatDownloadProgress(download) : '';
  return { content: [statusLine, progress, output && `--- output ---\n${output}`].filter(Boolean).join('\n') };
}

/** 终止后台命令（对齐 Claude Code KillBash） */
registerTool({
  name: 'shell_kill',
  description: 'Terminate a background shell command by its id (bg-xxxx).',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Background command id (bg-xxxx)' },
    },
    required: ['id'],
  },
  execute: params => stopBackgroundShellTask(params),
});

export async function stopBackgroundShellTask(params: Record<string, unknown>, owner?: object): Promise<ToolResult> {
  const task = visibleBackgroundTask(params.id, owner);
  if (!task) return { content: `Unknown background command id: ${params.id}`, isError: true };
  if (task.status !== 'running') return { content: `Background command ${task.id} is ${task.status}, not running` };
  const rootIsRunning = task.child?.exitCode === null && task.child.signalCode === null;
  if (task.download && !rootIsRunning) {
    return { content: `Background command ${task.id} has exited; waiting for its remaining output to close.`, isError: true };
  }
  const stopRequested = killProcessGroup(task.child);
  if (stopRequested && rootIsRunning) task.stopRequested = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const confirmation = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), STOP_CONFIRMATION_MS); });
    const outcome = await Promise.race([task.completion, confirmation]);
    if (!outcome) {
      return stopRequested
        ? { content: `Stop requested for ${task.id}. Process exit is not confirmed yet.` }
        : { content: `Could not stop background command ${task.id}. Check its status.`, isError: true };
    }
    return { content: outcome.status === 'killed' ? `Killed background command ${task.id}`
      : `Background command ${task.id} exited with status ${outcome.status}.` };
  } finally {
    clearTimeout(timer);
  }
}

/** End detached commands before their owning process discards its task registry. */
export async function stopAllBackgroundShellTasks(): Promise<void> {
  const running = [...backgroundTasks.values()].filter(task => task.status === 'running');
  await Promise.allSettled(running.map(task => stopBackgroundShellTask({ id: task.id }, task.owner)));
}
