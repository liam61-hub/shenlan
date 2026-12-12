import { stripVTControlCharacters } from 'node:util';
import type { AgentTaskSnapshot, Lang } from '@shenlan/core';
import { formatAgentTokens } from './agents-footer.js';
import { formatDuration } from './i18n.js';
import { truncateWidth } from './tool-summary.js';

const labels = {
  en: {
    title: 'Agents',
    empty: 'No agent tasks yet.',
    keys: 'Esc back · ↑/↓ scroll',
    keysActive: 'Esc back · ↑/↓ select · x stop',
    origin: { auto: 'Auto', background_agent: 'background_agent', agents: '/agents', agent: 'Agent' },
    status: { running: 'Running', done: 'Completed', failed: 'Failed' },
  },
  'zh-CN': {
    title: 'Agents 子任务',
    empty: '暂无子任务。',
    keys: 'Esc 返回 · ↑/↓ 浏览',
    keysActive: 'Esc 返回 · ↑/↓ 选择 · x 终止',
    origin: { auto: '自动分派', background_agent: 'background_agent', agents: '/agents', agent: 'Agent' },
    status: { running: '运行中', done: '已完成', failed: '失败' },
  },
};

export function agentPanelLines(tasks: AgentTaskSnapshot[], language: Lang, width: number, rows: number, offset: number, now = Date.now()): string[] {
  if (width < 1 || rows < 1) return [];
  const ui = labels[language];
  const lines = [ui.title];
  const hasRunning = tasks.some(t => t.status === 'running');
  if (!tasks.length && rows > 1) lines.push(ui.empty);
  if (tasks.length && rows > 1) {
    const first = Math.min(offset, tasks.length - 1);
    const available = rows > 2 ? rows - 2 : 1;
    for (const [idx, task] of tasks.slice(first).entries()) {
      if (lines.length > available) break;
      const marker = idx === 0 ? '› ' : '  ';
      const tokens = formatAgentTokens(task.tokens);
      const metrics: string[] = [];
      const endTime = task.status === 'running' ? now : task.endTime;
      if (endTime != null) metrics.push(formatDuration(endTime - task.startTime, language));
      if (tokens) metrics.push(`↓ ${tokens}`);
      const suffix = task.status === 'running' || tokens ? ` (${metrics.join(' · ')})` : '';
      lines.push(`${marker}${ui.status[task.status]} · ${ui.origin[task.origin]} · ${task.goal}${suffix}`);
      const detail = task.summary ?? (task.status === 'running' ? task.detail : undefined);
      if (detail && lines.length <= available) lines.push(`    ${detail}`);
    }
  }
  if (lines.length < rows) lines.push(hasRunning ? ui.keysActive : ui.keys);
  return lines.map(line => truncateWidth(
    stripVTControlCharacters(line).replace(/\s+/g, ' ').replace(/[\p{Cc}]/gu, ''),
    width,
  ));
}
