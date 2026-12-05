import { stripVTControlCharacters } from 'node:util';
import type { AgentTaskSnapshot, Lang } from '@shenlan/core';
import { truncateWidth } from './tool-summary.js';

const labels = {
  en: {
    title: 'Agents',
    empty: 'No agent tasks yet.',
    keys: 'Esc back · ↑/↓ scroll',
    origin: { auto: 'Auto', background_agent: 'background_agent', agents: '/agents' },
    status: { running: 'Running', done: 'Completed', failed: 'Failed' },
  },
  'zh-CN': {
    title: 'Agents 子任务',
    empty: '暂无子任务。',
    keys: 'Esc 返回 · ↑/↓ 浏览',
    origin: { auto: '自动分派', background_agent: 'background_agent', agents: '/agents' },
    status: { running: '运行中', done: '已完成', failed: '失败' },
  },
};

export function agentPanelLines(tasks: AgentTaskSnapshot[], language: Lang, width: number, rows: number, offset: number): string[] {
  if (width < 1 || rows < 1) return [];
  const ui = labels[language];
  const lines = [ui.title];
  if (!tasks.length && rows > 1) lines.push(ui.empty);
  if (tasks.length && rows > 1) {
    const first = Math.min(offset, tasks.length - 1);
    const available = rows > 2 ? rows - 2 : 1;
    for (const task of tasks.slice(first)) {
      if (lines.length > available) break;
      lines.push(`${ui.status[task.status]} · ${ui.origin[task.origin]} · ${task.goal}`);
      if (task.summary && lines.length <= available) lines.push(`  ${task.summary}`);
    }
  }
  if (lines.length < rows) lines.push(ui.keys);
  return lines.map(line => truncateWidth(
    stripVTControlCharacters(line).replace(/\s+/g, ' ').replace(/[\p{Cc}]/gu, ''),
    width,
  ));
}
