/**
 * /mcp 列表视图回归：
 *  - computeListWindow 纯函数：条目上限 10、按终端高度收缩、选中项始终可见
 *  - 渲染断言：控制说明固定在列表底部、超出 10 项时给出滚动位置提示
 */
import { describe, expect, it } from 'vitest';
import React from 'react';
import { render } from 'ink';
import { McpPanelView, computeListWindow, MAX_LIST_ITEMS } from '../components/McpPanel.js';
import { AppContext } from '../context.js';
import type { AppContextType } from '../context.js';
import type { McpServerStatus } from '@shenlan/core';
import { makeTtyStream } from './scrollback-harness.js';

function makeServers(n: number): McpServerStatus[] {
  return Array.from({ length: n }, (_, i) => ({
    name: `srv-${i + 1}`,
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    scope: 'project',
    configFile: '/proj/.shenlan/mcp.json',
    enabled: true,
    connected: true,
    toolCount: 1,
    tools: ['tool-a'],
    capabilities: [],
  })) as unknown as McpServerStatus[];
}

/** 渲染 /mcp 列表视图，返回纯文本输出（去除 ANSI 控制序列） */
function renderPanel(servers: McpServerStatus[], selected: number, termWidth = 100, termHeight = 30): string {
  const stdout = makeTtyStream('stdout');
  (stdout as unknown as { columns: number }).columns = termWidth;
  const stdin = makeTtyStream('stdin');
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  const ctx = {
    config: { language: 'en' },
    termWidth,
    termHeight,
  } as unknown as AppContextType;
  const { unmount } = render(
    <AppContext.Provider value={ctx}>
      <McpPanelView
        panel={{ servers, selected, busy: false, detail: null, detailMenu: 0, toolsView: false }}
      />
    </AppContext.Provider>,
    { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
  );
  unmount();
  // 去掉全部 CSI 控制序列（含光标移动/颜色），只保留可见文本与换行
  return Buffer.concat(chunks).toString('utf8').replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '');
}

/** 输出行（去掉行尾空白与末尾空行） */
function linesOf(raw: string): string[] {
  const lines = raw.split('\n').map(l => l.replace(/\s+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

describe('computeListWindow — 列表最多 10 项且选中项可见', () => {
  it('条目数不超过 MAX_LIST_ITEMS', () => {
    for (const selected of [0, 5, 19]) {
      const w = computeListWindow(20, selected, 40);
      expect(w.count).toBe(MAX_LIST_ITEMS);
      expect(MAX_LIST_ITEMS).toBe(10);
      expect(selected).toBeGreaterThanOrEqual(w.start);
      expect(selected).toBeLessThan(w.start + w.count);
    }
  });

  it('条目少于上限时全部展示', () => {
    expect(computeListWindow(3, 0, 40)).toEqual({ start: 0, count: 3 });
    expect(computeListWindow(10, 9, 40)).toEqual({ start: 0, count: 10 });
  });

  it('终端较矮时按高度收缩，窗口首尾不越界', () => {
    for (const rows of [4, 6, 9, 12]) {
      const w = computeListWindow(20, 19, rows);
      expect(w.count).toBeGreaterThanOrEqual(1);
      expect(w.start).toBeGreaterThanOrEqual(0);
      expect(w.start + w.count).toBeLessThanOrEqual(20);
      // 选中项（末项）在窗口内
      expect(19).toBeGreaterThanOrEqual(w.start);
      expect(19).toBeLessThan(w.start + w.count);
    }
  });

  it('空列表返回空窗口；selected 越界时收敛', () => {
    expect(computeListWindow(0, 0, 40)).toEqual({ start: 0, count: 0 });
    const w = computeListWindow(5, 99, 40);
    expect(w).toEqual({ start: 0, count: 5 });
  });
});

describe('McpPanelView 列表视图 — 控制说明在底部', () => {
  it('控制说明位于最后一行，且第 11 个条目默认不显示', () => {
    const raw = renderPanel(makeServers(12), 0);
    const lines = linesOf(raw);
    expect(lines[lines.length - 1]).toContain('Enter to view');
    expect(raw).toContain('srv-1');
    expect(raw).toContain('srv-10');
    expect(raw).not.toContain('srv-11');
    // 滚动位置提示在控制说明之前
    const hintIdx = lines.findIndex(l => l.includes('Enter to view'));
    const rangeIdx = lines.findIndex(l => l.includes('1-10 of 12'));
    expect(rangeIdx).toBeGreaterThanOrEqual(0);
    expect(rangeIdx).toBeLessThan(hintIdx);
  });

  it('↓ 选中第 11 项后窗口滚动，选中项可见', () => {
    const raw = renderPanel(makeServers(12), 10);
    expect(raw).toContain('srv-11');
    expect(raw).not.toContain('srv-1  ');
    expect(raw).toContain('❯');
    expect(raw).toContain('2-11 of 12');
  });

  it('条目不足 10 个时不显示滚动位置提示', () => {
    const raw = renderPanel(makeServers(3), 0);
    expect(raw).not.toMatch(/\d+-\d+ of \d+/);
    expect(linesOf(raw).at(-1)).toContain('Enter to view');
  });
});
