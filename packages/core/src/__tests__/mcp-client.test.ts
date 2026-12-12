import { describe, expect, it } from 'vitest';
import { buildWindowsStdioCommandLine, stdioSpawnPlan } from '../mcp-client.js';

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
