import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Tool } from '../tools/index.js';
import { getTool } from '../tools/index.js';
import { executeToolCall } from '../tools/execute.js';
import { prepareShellCommand } from '../tools/direct-shell.js';
import { createDownloadProgressPathApproval } from '../download-progress.js';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  createProcessTerminationRequest,
  listBackgroundTasks,
  SHELL_DEFAULT_TIMEOUT_MS,
  SHELL_MAX_TIMEOUT_MS,
  type BackgroundShellTask,
} from '../tools/shell.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

// shell.ts 顶层副作用注册 shell / shell_status / shell_kill
await import('../tools/shell.js');

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractBgId(content: string): string {
  const m = content.match(/\(id: (bg-[a-z0-9]+)\)/);
  if (!m) throw new Error(`no bg id in: ${content}`);
  return m[1];
}

let shellTool: Tool;
beforeAll(() => {
  shellTool = getTool('shell')!;
  expect(shellTool).toBeTruthy();
});

afterEach(async () => {
  // 清理仍在运行的后台任务，避免测试泄漏进程
  const kill = getTool('shell_kill')!;
  for (const task of listBackgroundTasks()) {
    if (task.status === 'running') {
      await kill.execute({ id: task.id });
    }
  }
});

describe('shell 工具', () => {
  it('retries process termination after spawn only if the first request did not succeed', () => {
    const availableChild = { pid: 41 } as ChildProcess;
    const availablePidKill = vi.fn((child: ChildProcess | undefined) => child?.pid === 41);
    const terminateAvailablePid = createProcessTerminationRequest(availableChild, availablePidKill);
    terminateAvailablePid();
    terminateAvailablePid();
    expect(availablePidKill).toHaveBeenCalledTimes(1);

    const lateChildState = { pid: undefined as number | undefined };
    const lateChild = lateChildState as unknown as ChildProcess;
    const latePidKill = vi.fn((child: ChildProcess | undefined) => !!child?.pid);
    const terminateLatePid = createProcessTerminationRequest(lateChild, latePidKill);
    terminateLatePid();
    expect(latePidKill).toHaveBeenCalledTimes(1);
    lateChildState.pid = 42;
    terminateLatePid();
    terminateLatePid();
    expect(latePidKill).toHaveBeenCalledTimes(2);
  });

  it('快速命令正常返回输出', async () => {
    const r = await shellTool.execute({ command: 'echo hi' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('hi');
  });

  it('非零退出码返回明确错误（不再出现 Command exited with code null）', async () => {
    const r = await shellTool.execute({ command: 'exit 3' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Command exited with code 3');
    expect(r.content).not.toContain('code null');
  });

  it('超时后不杀进程：转后台并返回部分输出，shell_status 可查到最终结果', async () => {
    // Windows 走 cmd.exe（spawn shell:true）：`;` 不是分隔符且 sleep 不存在，
    // `echo start; sleep...` 会被当成 echo 的文本整体输出并立即退出；改用 cmd 语法
    const cmd = process.platform === 'win32'
      ? 'echo start & ping -n 2 127.0.0.1 >nul & echo done'
      : 'echo start; sleep 1.5; echo done';
    const r = await shellTool.execute({
      command: cmd,
      timeout: 300,
    });
    expect(r.isError).toBe(false);
    expect(r.content).toContain('Command timed out after');
    expect(r.content).toContain('Command timed out after 300ms'); // 亚秒级超时不再显示 "0 seconds"
    expect(r.content).toContain('still running in the background');
    expect(r.content).toContain('start'); // 已捕获的部分输出

    const id = extractBgId(r.content);
    expect(listBackgroundTasks().some((t) => t.id === id)).toBe(true);

    // 刚转后台时状态 running
    const running = await getTool('shell_status')!.execute({ id });
    expect(running.content).toContain('running');

    // 等待命令完成后，shell_status 反映 completed + exit 0
    await wait(2200);
    const done = await getTool('shell_status')!.execute({ id });
    expect(done.content).toContain('completed');
    expect(done.content).toContain('exit 0');
    expect(done.content).toContain('done');
  });

  it('shell_kill 可终止后台命令', async () => {
    const cmd = process.platform === 'win32'
      ? 'ping -n 31 127.0.0.1 >nul'
      : 'sleep 30';
    const r = await shellTool.execute({ command: cmd, timeout: 300 });
    const id = extractBgId(r.content);

    const killed = await getTool('shell_kill')!.execute({ id });
    expect(killed.content).toContain('Killed background command');

    const st = await getTool('shell_status')!.execute({ id });
    expect(st.content).toContain('killed');

    // 再 kill 一次：提示已非 running
    const again = await getTool('shell_kill')!.execute({ id });
    expect(again.content).toContain('not running');
  });

  it.each([0, 7])('delivers the terminal outcome for a background command exiting with %i', async exitCode => {
    const observed: BackgroundShellTask[] = [];
    const result = await executeToolCall('shell', {
      command: `"${process.execPath}" -e "setTimeout(() => process.exit(${exitCode}), 500)"`, timeout: 60,
    }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      auditEnabled: false,
      onBackgroundShellTask: task => observed.push(task),
    });

    const id = extractBgId(result.content);
    expect(observed.map(task => task.id)).toEqual([id]);
    await expect(observed[0]!.completion).resolves.toEqual({
      id, status: exitCode === 0 ? 'completed' : 'failed', exitCode,
    });
  });

  it('delivers cancellation only for the background command explicitly stopped', async () => {
    const observed: BackgroundShellTask[] = [];
    const result = await executeToolCall('shell', {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`, timeout: 60,
    }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      auditEnabled: false,
      onBackgroundShellTask: task => observed.push(task),
    });

    const id = extractBgId(result.content);
    expect(observed.map(task => task.id)).toEqual([id]);
    await getTool('shell_kill')!.execute({ id });
    const outcome = await observed[0]!.completion;
    expect(outcome).toMatchObject({ id, status: 'killed' });
    if (process.platform === 'win32') expect(outcome.exitCode).not.toBe(0);
    else expect(outcome.exitCode).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('observes a real exit code when cancellation overlaps process exit', async () => {
    const source = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(() => {}, 30000)'],{stdio:['ignore',1,2]}).unref(); setTimeout(() => process.exit(7), 250)";
    const command = `"${process.execPath}" -e "${source}"`;
    const prepared = prepareShellCommand({ command }, process.cwd());
    expect(prepared).toBeDefined();
    const observed: BackgroundShellTask[] = [];
    const result = await executeToolCall('shell', { command, timeout: 50 }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      shellApproval: { source: 'manual', command: prepared },
      auditEnabled: false,
      onBackgroundShellTask: task => observed.push(task),
    });
    const id = extractBgId(result.content);
    const task = listBackgroundTasks().find(entry => entry.id === id);
    await vi.waitFor(() => expect(task?.child?.exitCode).toBe(7));
    await getTool('shell_kill')!.execute({ id });
    await expect(observed[0]!.completion).resolves.toEqual({ id, status: 'failed', exitCode: 7 });
  });

  it.skipIf(process.platform === 'win32')('does not signal a monitored download after its root process exits', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-root-exit-'));
    const script = join(directory, 'exit-with-descendant.cjs');
    writeFileSync(script, [
      "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1200)'], {stdio: ['ignore', 1, 2]}).unref();",
      'setTimeout(() => process.exit(7), 150);',
    ].join('\n'));
    const args = {
      command: `"${process.execPath}" "${script}"`,
      timeout: 50,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    const observed: BackgroundShellTask[] = [];
    let id: string | undefined;
    try {
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        downloadProgressPathApproval: approval,
        onBackgroundShellTask: task => observed.push(task),
        auditEnabled: false,
      });
      id = extractBgId(result.content);
      const task = listBackgroundTasks().find(entry => entry.id === id)!;
      await vi.waitFor(() => expect(task.child?.exitCode).toBe(7));
      expect(task.status).toBe('running');

      const stop = await getTool('shell_kill')!.execute({ id });
      expect(stop).toMatchObject({ isError: true });
      expect(stop.content).toContain('has exited');
      await expect(observed[0]!.completion).resolves.toMatchObject({ id, status: 'failed', exitCode: 7 });
    } finally {
      if (id) await observed[0]?.completion;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves the background observer untouched when a command completes in the foreground', async () => {
    const observed: BackgroundShellTask[] = [];
    const result = await executeToolCall('shell', { command: 'echo ready' }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      auditEnabled: false,
      onBackgroundShellTask: task => observed.push(task),
    });
    expect(result.content).toContain('ready');
    expect(observed).toEqual([]);
  });

  it('retains the result of a long-running command from the time it actually exited', async () => {
    const originalNow = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => originalNow() + offset);
    const command = `"${process.execPath}" -e "setTimeout(() => {}, 300)"`;
    const observed: BackgroundShellTask[] = [];
    const options = {
      permissions: { mode: 'bypassPermissions' as const, allow: [], deny: [] },
      auditEnabled: false,
      onBackgroundShellTask: (task: BackgroundShellTask) => observed.push(task),
    };
    try {
      const first = await executeToolCall('shell', { command, timeout: 50 }, options);
      const id = extractBgId(first.content);
      offset = 11 * 60_000;
      await observed[0]!.completion;

      await executeToolCall('shell', { command, timeout: 50 }, options);
      expect((await getTool('shell_status')!.execute({ id })).content).toContain('completed (exit 0)');
      offset += 11 * 60_000;
      await executeToolCall('shell', { command, timeout: 50 }, options);
      expect((await getTool('shell_status')!.execute({ id })).content).toContain('Unknown background command');
    } finally {
      clock.mockRestore();
    }
  });

  it('limits watched task status and cancellation to its owning session', async () => {
    const owner = {};
    const options = { permissions: { mode: 'bypassPermissions' as const, allow: [], deny: [] }, auditEnabled: false };
    const result = await executeToolCall('shell', {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`, timeout: 50,
    }, { ...options, shellTaskOwner: owner, onBackgroundShellTask: () => {} });
    const id = extractBgId(result.content);

    try {
      for (const tool of ['shell_status', 'shell_kill']) {
        expect(await executeToolCall(tool, { id }, { ...options, shellTaskOwner: {} })).toMatchObject({ isError: true });
        expect(await getTool(tool)!.execute({ id })).toMatchObject({ isError: true });
      }
      expect(await executeToolCall('shell_status', { id }, { ...options, shellTaskOwner: owner })).toMatchObject({ isError: false });
    } finally {
      if (process.platform === 'win32') {
        const taskkill = vi.mocked(spawnSync);
        const terminate = taskkill.getMockImplementation()!;
        taskkill.mockImplementationOnce((file, args, spawnOptions) => {
          const result = terminate(file, args, spawnOptions);
          // The real command stops the process tree. Simulate the wrapper exiting during taskkill.
          return result.status === 0 ? { ...result, status: 255 } : result;
        });
      }
      expect(await executeToolCall('shell_kill', { id }, { ...options, shellTaskOwner: owner })).toMatchObject({ isError: false });
    }
  });

  it('keeps an opted-in download task scoped even without a notification observer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-owner-'));
    const owner = {};
    const args = {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`,
      timeout: 50,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    let id: string | undefined;
    try {
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        shellTaskOwner: owner,
        downloadProgressPathApproval: approval,
        auditEnabled: false,
      });
      id = extractBgId(result.content);

      expect(await executeToolCall('shell_status', { id }, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        shellTaskOwner: {},
        auditEnabled: false,
      })).toMatchObject({ isError: true });
      expect(await executeToolCall('shell_status', { id }, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        shellTaskOwner: owner,
        auditEnabled: false,
      })).toMatchObject({ isError: false });
    } finally {
      if (id) {
        await executeToolCall('shell_kill', { id }, {
          permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
          shellTaskOwner: owner,
          auditEnabled: false,
        });
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts an explicitly monitored installer in the background before the shell timeout', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-immediate-background-'));
    const script = join(directory, 'installer.cjs');
    const installed = join(directory, 'installed-version');
    writeFileSync(script, [
      "require('node:fs').writeFileSync('download.part', 'partial');",
      "setTimeout(() => require('node:fs').writeFileSync('installed-version', '1.2.3'), 800);",
      'setTimeout(() => {}, 4000);',
    ].join('\n'));
    const args = {
      command: `"${process.execPath}" "${script}"`,
      timeout: 2000,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    const owner = {};
    let task: BackgroundShellTask | undefined;
    try {
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        shellTaskOwner: owner,
        downloadProgressPathApproval: approval,
        onBackgroundShellTask: observed => { task = observed; },
        auditEnabled: false,
      });

      expect(result.status).toBe('executed');
      const id = extractBgId(result.content);
      expect(result.content).toContain('still running in the background');
      expect(task?.id).toBe(id);
      expect(existsSync(installed)).toBe(false);
      expect(await executeToolCall('shell_status', { id }, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        shellTaskOwner: owner,
        auditEnabled: false,
      })).toMatchObject({ isError: false });

      await expect(task!.completion).resolves.toMatchObject({ id, status: 'completed', exitCode: 0 });
      expect(readFileSync(installed, 'utf8')).toBe('1.2.3');
    } finally {
      if (task) await executeToolCall('shell_kill', { id: task.id }, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        shellTaskOwner: owner,
        auditEnabled: false,
      });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not report a monitored task when the approved executable fails to spawn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-spawn-error-'));
    const script = join(directory, 'missing-interpreter');
    writeFileSync(script, '#!/shenlan-test-interpreter-that-does-not-exist\n');
    chmodSync(script, 0o755);
    const args = {
      command: `"${script}"`,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approved = prepareShellCommand(args, directory);
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    const observed: BackgroundShellTask[] = [];
    try {
      expect(approved).toBeDefined();
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        shellApproval: { source: 'manual', command: approved! },
        downloadProgressPathApproval: approval,
        onBackgroundShellTask: task => observed.push(task),
        auditEnabled: false,
      });

      expect(result.status).toBe('failed');
      expect(result.content).toContain('Command failed to start');
      expect(observed).toHaveLength(0);
    } finally {
      await Promise.all(observed.map(task => task.completion));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('aborts an opted-in command before spawn without leaving a background task', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-abort-before-spawn-'));
    const script = join(directory, 'write-after-delay.cjs');
    const marker = join(directory, 'spawned-after-abort');
    writeFileSync(script, `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected'), 500);`);
    const args = {
      command: `"${process.execPath}" "${script}"`,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approved = prepareShellCommand(args, directory);
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    const controller = new AbortController();
    const observed: BackgroundShellTask[] = [];
    try {
      const resultPromise = executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        shellApproval: { source: 'manual', command: approved! },
        downloadProgressPathApproval: approval,
        onBackgroundShellTask: task => observed.push(task),
        signal: controller.signal,
        auditEnabled: false,
      });
      controller.abort();
      const result = await resultPromise;
      expect(result.status).toBe('cancelled');
      expect(observed).toHaveLength(0);
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(existsSync(marker)).toBe(false);
    } finally {
      await Promise.all(observed.map(task => task.completion));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('enforces an additional cancellation policy even in bypass mode', async () => {
    const owner = {};
    const options = {
      permissions: { mode: 'bypassPermissions' as const, allow: [], deny: [] },
      auditEnabled: false,
      shellTaskOwner: owner,
    };
    const command = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
    const started = await executeToolCall('shell', { command, timeout: 50 }, options);
    const id = extractBgId(started.content);

    try {
      const denied = await executeToolCall('shell_kill', { id }, {
        ...options, additionalDecision: () => 'deny',
      });
      expect(denied).toMatchObject({ status: 'blocked', isError: true });
      const status = await executeToolCall('shell_status', { id }, options);
      expect(status.content).toContain('running');
    } finally {
      await executeToolCall('shell_kill', { id }, options);
    }
  });

  it('blocks download telemetry without the per-call file path approval', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-confirmation-'));
    const sentinel = join(directory, 'command-ran');
    const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('command-ran', 'yes')"`;
    try {
      const result = await executeToolCall('shell', {
        command,
        cwd: directory,
        download_progress: { file_path: join(directory, 'download.part') },
      }, { permissions: { mode: 'bypassPermissions', allow: [], deny: [] }, cwd: directory, auditEnabled: false });
      expect(result).toMatchObject({ status: 'blocked', isError: true });
      expect(result.content).toContain('per-call confirmation');
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the background process status when download telemetry fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-status-fallback-'));
    const args = {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`,
      timeout: 50,
      download_progress: { file_path: join(directory, 'download.part') },
    };
    const approval = createDownloadProgressPathApproval(args.download_progress, directory);
    let id: string | undefined;
    let task: BackgroundShellTask | undefined;
    try {
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
        cwd: directory,
        downloadProgressPathApproval: approval,
        onBackgroundShellTask: observed => { task = observed; },
        auditEnabled: false,
      });
      id = extractBgId(result.content);
      const background = listBackgroundTasks().find(entry => entry.id === id)!;
      const originalMonitor = background.download!;
      background.download = {
        ...originalMonitor,
        currentProgress: async () => { throw new Error('path changed'); },
      };

      const status = await getTool('shell_status')!.execute({ id });
      expect(status.content).toContain(`[${id}] running`);
      expect(status.content).toContain('Download progress: unknown, file size unknown');
      background.download = originalMonitor;
    } finally {
      if (task) await getTool('shell_kill')!.execute({ id: task.id });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports a silent HTTP download and follows the same background command into installation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-shell-download-'));
    const file = join(directory, 'tool.download');
    const installed = join(directory, 'tool.installed');
    let response: ServerResponse | undefined;
    const server = createServer((_request, outgoing) => {
      response = outgoing;
      outgoing.writeHead(200, { 'content-length': 1000 });
      outgoing.write(Buffer.alloc(420));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port for the download fixture');
    writeFileSync(join(directory, 'install.cjs'), [
      "const { get } = require('node:http');",
      "const { createWriteStream, renameSync } = require('node:fs');",
      "const { pipeline } = require('node:stream/promises');",
      `get('http://127.0.0.1:${address.port}/asset', async response => {`,
      "  await pipeline(response, createWriteStream('tool.download'));",
      "  renameSync('tool.download', 'tool.installed');",
      '});',
    ].join('\n'));
    let id: string | undefined;
    try {
      const args = {
        command: `"${process.execPath}" install.cjs`, timeout: 30,
        download_progress: { file_path: file, total_bytes: 1000 },
      };
      const approval = createDownloadProgressPathApproval(args.download_progress, directory);
      const result = await executeToolCall('shell', args, {
        permissions: { mode: 'bypassPermissions', allow: [], deny: [] }, cwd: directory,
        downloadProgressPathApproval: approval, auditEnabled: false,
      });
      id = extractBgId(result.content);
      await vi.waitFor(async () => {
        const status = await getTool('shell_status')!.execute({ id });
        expect(status.content).toContain('Download progress: downloading, observed size 420 / 1000 bytes');
        expect(status.content).not.toContain(file);
      }, { timeout: 2_000 });
      response!.end(Buffer.alloc(580));
      const task = listBackgroundTasks().find(entry => entry.id === id);
      await expect(task!.completion).resolves.toMatchObject({ status: 'completed', exitCode: 0 });
      expect(lstatSync(installed).size).toBe(1000);
    } finally {
      if (id) await getTool('shell_kill')!.execute({ id });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('未知 id 返回错误', async () => {
    const st = await getTool('shell_status')!.execute({ id: 'bg-00000000' });
    expect(st.isError).toBe(true);
    expect(st.content).toContain('Unknown background command id');
  });

  it('默认与最大超时对齐 Claude Code（120s / 600s）', () => {
    expect(SHELL_DEFAULT_TIMEOUT_MS).toBe(120_000);
    expect(SHELL_MAX_TIMEOUT_MS).toBe(600_000);
  });
});
