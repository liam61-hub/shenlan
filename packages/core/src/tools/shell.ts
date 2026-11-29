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
import { basename, join } from 'node:path';
import {
  readOnlyInvocation, readOnlyProgram, workspaceGitDirectory, type ReadOnlyShellCommand,
} from './read-only-shell.js';
import { splitShellWords } from './shell-words.js';
import { verifyShellCommand, type PreparedShellCommand } from './direct-shell.js';
import { maskSensitive } from '../security.js';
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

/** 后台任务（超时后继续运行，可 shell_status / shell_kill） */
export interface BackgroundTask {
  id: string;
  command: string;
  startedAt: number;
  status: 'running' | 'completed' | 'failed' | 'killed';
  exitCode: number | null;
  chunks: Buffer[];
  totalBytes: number;
  child?: ChildProcess;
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
    if (task.status !== 'running' && task.startedAt < cutoff) {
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
function killProcessGroup(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } catch { /* 已退出 */ }
    return;
  }
  try {
    // detached 启动时 child 是进程组组长：负 pid 杀整组（含子进程树）
    process.kill(-child.pid, 'SIGTERM');
    return;
  } catch { /* 进程组已不存在 */ }
  try {
    child.kill('SIGTERM');
  } catch { /* 已退出 */ }
}

interface DirectCommand {
  file: string;
  argv: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  sanitizeOutput?: (text: string) => string;
}

async function directCommand(
  invocation: NonNullable<ReturnType<typeof readOnlyInvocation>>,
  command: NonNullable<ReturnType<typeof readOnlyInvocation>>['commands'][number],
  signal?: AbortSignal,
): Promise<DirectCommand | undefined> {
  const { cwd } = invocation;
  const { name, argv } = command;
  const { file, env } = readOnlyProgram(name, invocation.workspace);
  if (!file && name === 'pwd' && process.platform === 'win32') {
    return { file: process.execPath, argv: ['-e', 'console.log(process.cwd())'], cwd, env };
  }
  if (!file) return;
  if (name !== 'git') return { file, argv, cwd, env };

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
  direct?: { readOnly?: ReadOnlyShellCommand; approved?: PreparedShellCommand; workspace: string },
): Promise<ToolResult> {
  const command = params.command as string;
  const cwd = params.cwd as string | undefined;
  const timeoutParam = Number(params.timeout);
  const timeoutMs = Number.isFinite(timeoutParam) && timeoutParam > 0
    ? Math.min(timeoutParam, SHELL_MAX_TIMEOUT_MS)
    : SHELL_DEFAULT_TIMEOUT_MS;

  // 高危命令拦截（独立于权限模式，始终生效；检测函数提取供 CLI 预检复用）
  const hit = isHighRiskCommand(command, direct?.approved);
  if (hit) {
    return {
      content: `HIGH RISK COMMAND BLOCKED: "${command.slice(0, 100)}" matched security pattern "${hit.source.slice(0, 40)}". This action is blocked regardless of permission mode.`,
      isError: true,
    };
  }

  if (direct?.approved) {
    const { approved, workspace } = direct;
    if (!verifyShellCommand(approved, params, workspace)) {
      return { content: 'The approved executable or working directory changed. Request a new confirmation.', isError: true };
    }
    return runShellCommand(command, cwd, timeoutMs, signal, { file: approved.file, cwd: approved.cwd, argv: [...approved.argv] });
  }
  if (!direct?.readOnly) return runShellCommand(command, cwd, timeoutMs, signal);

  const commands = await readOnlyCommands(direct.readOnly, params, direct.workspace, signal);
  if (signal?.aborted) return { content: 'Command aborted', isError: true };
  if (!commands) {
    return { content: 'Read-only command could not be executed safely. Use read, search, glob, or web_fetch where applicable.', isError: true };
  }

  const deadline = performance.now() + timeoutMs;
  let output = '';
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
    const result = await runShellCommand(command, cwd, remaining, signal, invocation, commands.length > 1);
    if (commands.length === 1) return result;
    if (result.content) output = (output + (output && !output.endsWith('\n') ? '\n' : '') + result.content).slice(-MAX_RETURN_CHARS);
    if (result.isError) return { content: output, isError: true };
  }
  return { content: output || '(no output)' };
}

function runShellCommand(
  command: string, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal,
  invocation?: DirectCommand, compound = false,
): Promise<ToolResult> {
  return new Promise((resolve) => {
    const task: BackgroundTask = {
      id: `bg-${randomUUID().slice(0, 8)}`,
      command,
      startedAt: Date.now(),
      status: 'running',
      exitCode: null,
      chunks: [],
      totalBytes: 0,
      sanitizeOutput: invocation?.sanitizeOutput,
    };
    let settled = false;
    let backgrounded = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (settled) return;
      killProcessGroup(child);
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
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    const child = invocation
      ? spawn(invocation.file, invocation.argv, { ...options, cwd: invocation.cwd, env: invocation.env, shell: false })
      : spawn(command, { ...options, cwd, shell: true });
    task.child = child;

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

    // 超时 → 转后台继续运行，不杀进程（Claude Code 方案）
    timer = setTimeout(() => {
      if (compound) {
        killProcessGroup(child);
        finish(`Read-only command timed out after ${formatTimeout(timeoutMs)}`, true);
        return;
      }
      backgrounded = true;
      pruneBackgroundTasks();
      backgroundTasks.set(task.id, task);
      const partial = readTaskOutput(task, 4000);
      const notice =
        `Command timed out after ${formatTimeout(timeoutMs)} — still running in the background (id: ${task.id}).\n` +
        `Check its status with shell_status(id), or terminate with shell_kill(id).` +
        (partial ? `\n--- partial output ---\n${partial}` : '');
      finish(notice, false);
    }, timeoutMs);

    // 用户中止：整组终止（前台未超时场景）
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      finish(`Command failed to start: ${err.message}`, true);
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
        task.exitCode = code;
        if (task.status !== 'killed') {
          task.status = code === 0 ? 'completed' : 'failed';
        }
      }
    });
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
  async execute(params) {
    const task = backgroundTasks.get(String(params.id || ''));
    if (!task) {
      return { content: `Unknown background command id: ${params.id}`, isError: true };
    }
    const elapsed = Math.round((Date.now() - task.startedAt) / 1000);
    const statusLine =
      `[${task.id}] ${task.status}${task.exitCode !== null ? ` (exit ${task.exitCode})` : ''} — ${elapsed}s elapsed — ${task.command}`;
    const output = readTaskOutput(task, MAX_RETURN_CHARS);
    return { content: output ? `${statusLine}\n--- output ---\n${output}` : statusLine };
  },
});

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
  async execute(params) {
    const task = backgroundTasks.get(String(params.id || ''));
    if (!task) {
      return { content: `Unknown background command id: ${params.id}`, isError: true };
    }
    if (task.status === 'running') {
      killProcessGroup(task.child);
      task.status = 'killed';
      task.exitCode = null;
      return { content: `Killed background command ${task.id}` };
    }
    return { content: `Background command ${task.id} is ${task.status}, not running` };
  },
});
