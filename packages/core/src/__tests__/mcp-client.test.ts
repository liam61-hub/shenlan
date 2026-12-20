import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { McpClient, buildWindowsStdioCommandLine, stdioSpawnPlan, terminateStdioProcess } from '../mcp-client.js';

describe('buildWindowsStdioCommandLine（cmd 参数转义）', () => {
  it('每个参数单独加引号，空格不会把参数拆开', () => {
    expect(buildWindowsStdioCommandLine('C:\\Program Files\\nodejs\\npx.cmd', ['-y', 'pkg name']))
      .toBe('"C:\\Program Files\\nodejs\\npx.cmd" "-y" "pkg name"');
  });

  it('参数里的双引号按 \\" 转义', () => {
    expect(buildWindowsStdioCommandLine('npx', ['{"a":"b"}']))
      .toBe('"npx" "{\\"a\\":\\"b\\"}"');
  });

  it('末尾连续反斜杠加倍，避免转义掉收尾引号', () => {
    expect(buildWindowsStdioCommandLine('node', ['C:\\dir\\'])).toBe('"node" "C:\\dir\\\\"');
  });

  it('空参数保留为一对空引号', () => {
    expect(buildWindowsStdioCommandLine('npx', [''])).toBe('"npx" ""');
  });

  it('cmd 元字符留在引号内，不再裸露拼接', () => {
    expect(buildWindowsStdioCommandLine('npx', ['a&b|c', 'd>e'])).toBe('"npx" "a&b|c" "d>e"');
  });
});

describe('stdioSpawnPlan', () => {
  it('win32：拼成单条命令字符串，args 必须为空（DEP0190 只在 shell 与 args 同时出现时触发）', () => {
    const plan = stdioSpawnPlan('npx', ['-y', '@shenlan/mcp-knowledge'], 'win32');
    expect(plan.shell).toBe(true);
    expect(plan.args).toEqual([]);
    expect(plan.file).toBe('"npx" "-y" "@shenlan/mcp-knowledge"');
    // 回归守卫：Windows 分支绝不允许再出现「shell + 非空 args」的组合
    expect(plan.shell && plan.args.length > 0).toBe(false);
  });

  it('win32：无参数时同样不把 args 数组传下去', () => {
    expect(stdioSpawnPlan('C:\\tools\\server.cmd', [], 'win32'))
      .toEqual({ file: '"C:\\tools\\server.cmd"', args: [], shell: true });
  });

  it.each(['linux', 'darwin'] as const)('%s：直连 spawn，参数原样传递', (platform) => {
    expect(stdioSpawnPlan('npx', ['-y', 'pkg'], platform))
      .toEqual({ file: 'npx', args: ['-y', 'pkg'], shell: false });
  });

  it('默认按当前平台的 process.platform 决策', () => {
    expect(stdioSpawnPlan('npx', ['-y'])).toEqual(stdioSpawnPlan('npx', ['-y'], process.platform));
  });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntilExited(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isPidAlive(pid);
}

describe('terminateStdioProcess（关闭 stdio 子进程树）', () => {
  it('win32：优先通过 taskkill 终止整棵进程树，成功时不重复调用 proc.kill', () => {
    const taskkill = vi.fn(() => true);
    const kill = vi.fn(() => true);
    expect(terminateStdioProcess({ pid: 4321, kill }, { platform: 'win32', taskkill })).toBe(true);
    expect(taskkill).toHaveBeenCalledWith(4321);
    expect(kill).not.toHaveBeenCalled();
  });

  it('win32：taskkill 失败或缺少 pid 时回退到 proc.kill', () => {
    const taskkill = vi.fn(() => false);
    const kill = vi.fn(() => true);
    expect(terminateStdioProcess({ pid: 4321, kill }, { platform: 'win32', taskkill })).toBe(true);
    expect(taskkill).toHaveBeenCalledWith(4321);
    expect(kill).toHaveBeenCalledTimes(1);

    const killNoPid = vi.fn(() => true);
    expect(terminateStdioProcess({ kill: killNoPid }, { platform: 'win32', taskkill })).toBe(true);
    expect(killNoPid).toHaveBeenCalledTimes(1);
  });

  it.each(['linux', 'darwin'] as const)('%s：直接调用 proc.kill，不走 taskkill', (platform) => {
    const taskkill = vi.fn(() => true);
    const kill = vi.fn(() => true);
    expect(terminateStdioProcess({ pid: 4321, kill }, { platform, taskkill })).toBe(true);
    expect(taskkill).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('proc 缺失或 kill 抛错时安全返回 false', () => {
    expect(terminateStdioProcess(undefined)).toBe(false);
    expect(terminateStdioProcess({ kill: () => { throw new Error('already gone'); } }, { platform: 'linux' })).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('win32 真实进程树：close() 同时终止 cmd.exe 下的真实 MCP server 与孙子进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shenlan-mcp-tree-'));
    const pidFile = join(dir, 'pids.json');
    const serverScript = join(dir, 'fake-mcp.mjs');
    writeFileSync(serverScript, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ serverPid: process.pid, childPid: child.pid }));`,
      "const rl = createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const req = JSON.parse(line);",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'fake' }, capabilities: {} } }) + '\\n');",
      "});",
    ].join('\n'), 'utf-8');

    const client = new McpClient({
      name: 'fake-tree',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
    });

    let serverPid: number | undefined;
    let childPid: number | undefined;
    try {
      await client.connect();
      const recorded = JSON.parse(readFileSync(pidFile, 'utf-8')) as { serverPid: number; childPid: number };
      serverPid = recorded.serverPid;
      childPid = recorded.childPid;
      expect(isPidAlive(serverPid)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);

      client.close();
      expect(await waitUntilExited(serverPid)).toBe(true);
      expect(await waitUntilExited(childPid)).toBe(true);
    } finally {
      client.close();
      for (const pid of [childPid, serverPid]) {
        if (pid && isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
