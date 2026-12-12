import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SystemMessageKind } from '../context.js';

vi.mock('@shenlan/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@shenlan/core')>();
  return { ...actual, addMcpServer: vi.fn() };
});

import { addMcpServer } from '@shenlan/core';
import { parseMcpAdd, formatMcpStatus, mcpScopeLabel, runMcpCommand, runMcpSlashCommand } from '../mcp.js';

describe('runMcpSlashCommand（系统消息语义）', () => {
  it('marks a structured MCP connection failure as an error', async () => {
    vi.mocked(addMcpServer).mockResolvedValue({
      configFile: '/tmp/mcp.json',
      connected: false,
      error: 'connection refused',
      toolCount: 0,
    });
    const replies: Array<{ text: string; systemKind?: SystemMessageKind }> = [];

    await runMcpSlashCommand('add remote --url https://mcp.example.com', (text, systemKind) => {
      replies.push({ text, systemKind });
    }, '/tmp');

    expect(replies[0]).toMatchObject({
      text: expect.stringContaining('connection failed: connection refused'),
      systemKind: 'error',
    });
    expect(replies[1]?.systemKind).toBe('info');
  });

  it('marks a connected MCP server as a success', async () => {
    vi.mocked(addMcpServer).mockResolvedValue({
      configFile: '/tmp/mcp.json',
      connected: true,
      toolCount: 2,
    });
    const replies: Array<{ text: string; systemKind?: SystemMessageKind }> = [];

    await runMcpSlashCommand('add remote --url https://mcp.example.com', (text, systemKind) => {
      replies.push({ text, systemKind });
    }, '/tmp');

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      text: expect.stringContaining('connected (2 tools)'),
      systemKind: 'success',
    });
  });

  it('localizes fixed operation text while preserving the raw connection reason', async () => {
    vi.mocked(addMcpServer).mockResolvedValue({
      configFile: '/tmp/mcp.json',
      connected: false,
      error: 'connection refused',
      toolCount: 0,
    });
    const replies: string[] = [];

    await runMcpSlashCommand('add remote --url https://mcp.example.com', text => replies.push(text), '/tmp', 'zh-CN');

    expect(replies[0]).toContain('已保存到项目级配置，但连接失败：connection refused');
    expect(replies[1]).toContain('可重试：shenlan mcp refresh');
  });
});

it('keeps MCP --json output independent of the selected UI language', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shenlan-mcp-json-'));
  const cwd = join(root, 'project');
  const configDir = join(root, 'global');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  vi.stubEnv('SHENLAN_CONFIG_DIR', configDir);
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runMcpCommand(['list', '--json'], 'en')).toBe(0);
    const english = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(await runMcpCommand(['list', '--json'], 'zh-CN')).toBe(0);
    const chinese = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(chinese).toEqual(english);
  } finally {
    logSpy.mockRestore();
    cwdSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('parseMcpAdd（shenlan mcp add / /mcp add 参数解析）', () => {
  it('stdio：-- 之后的第一个 token 是命令，其余是参数', () => {
    const spec = parseMcpAdd(['github', '--', 'npx', '-y', '@modelcontextprotocol/server-github']);
    expect(spec.name).toBe('github');
    expect(spec.scope).toBe('project');
    expect(spec.cfg).toEqual({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: {},
    });
  });

  it('stdio：--env 与 --scope 解析', () => {
    const spec = parseMcpAdd(['db', '--scope', 'global', '--env', 'TOKEN=abc', '--', 'node', 'server.js']);
    expect(spec.scope).toBe('global');
    expect(spec.cfg.env).toEqual({ TOKEN: 'abc' });
    expect(spec.cfg.args).toEqual(['server.js']);
  });

  it('http：--url 与 --headers 解析', () => {
    const spec = parseMcpAdd(['remote', '--url', 'https://mcp.example.com', '--headers', 'Authorization=env:Bearer']);
    expect(spec.cfg).toEqual({
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com',
      headers: { Authorization: 'env:Bearer' },
    });
  });

  it('缺少 name / 缺少命令 / 未知选项时报错', () => {
    expect(() => parseMcpAdd([])).toThrow(/Missing MCP server name/);
    expect(() => parseMcpAdd(['x', '--'])).toThrow(/Missing command/);
    expect(() => parseMcpAdd(['x', '--bogus', 'v'])).toThrow(/Unknown option/);
    expect(() => parseMcpAdd(['--scope', 'bogus', 'x', '--', 'cmd'])).toThrow(/--scope must be/);
    expect(() => parseMcpAdd(['--env', 'NOEQUALS', 'x', '--', 'cmd'])).toThrow(/KEY=VALUE/);
  });
});

describe('formatMcpStatus（双语作用域与状态标签）', () => {
  it('scope 展示为 项目级 / 用户级（中文）与 Project / Global（英文）', () => {
    expect(mcpScopeLabel('project', 'zh-CN')).toBe('项目级');
    expect(mcpScopeLabel('global', 'zh-CN')).toBe('用户级');
    expect(mcpScopeLabel('project')).toBe('Project');
    expect(mcpScopeLabel('global')).toBe('Global');

    const servers = [
      {
        name: 'proj-srv',
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        scope: 'project',
        configFile: '/proj/.shenlan/mcp.json',
        enabled: true,
        connected: false,
        toolCount: 0,
        tools: [],
        capabilities: [],
      },
      {
        name: 'global-srv',
        transport: 'http',
        url: 'https://mcp.example.com',
        scope: 'global',
        configFile: '/home/u/.config/shenlan/mcp.json',
        enabled: true,
        connected: true,
        toolCount: 2,
        tools: ['a', 'b'],
        capabilities: [],
      },
    ];
    const outZh = formatMcpStatus(servers as never, 'zh-CN');
    expect(outZh).toContain('proj-srv  stdio  项目级');
    expect(outZh).toContain('global-srv  http  用户级');
    expect(outZh).toContain('✔ 已连接 (2 个工具)');
    expect(outZh).toContain('○ 未连接');
    expect(outZh).not.toContain(' project ');
    expect(outZh).not.toContain(' global ');

    const outEn = formatMcpStatus(servers as never);
    expect(outEn).toContain('proj-srv  stdio  Project');
    expect(outEn).toContain('global-srv  http  Global');
    expect(outEn).toContain('✔ connected (2 tools)');
    expect(outEn).toContain('○ not connected');
    expect(outEn).toContain('tools: a, b');
  });

  it('localizes parse errors in both locales', () => {
    expect(() => parseMcpAdd(['--bad'], 'en')).toThrow('Unknown option: --bad');
    expect(() => parseMcpAdd(['--bad'], 'zh-CN')).toThrow('未知选项：--bad');
    expect(() => parseMcpAdd(['srv'], 'zh-CN')).toThrow('"--" 后缺少命令');
  });
});
