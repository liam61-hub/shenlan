import { describe, expect, it } from 'vitest';
import { buildStatusLine, getAgentsShortcutHint } from '../status-line.js';
import { displayWidth } from '../markdown-utils.js';
import { QUEUE_UI, STATUS_LINE_UI } from '../i18n.js';

function statusLineText(...args: Parameters<typeof buildStatusLine>): string {
  const { beforeMode, modeLabel, afterMode } = buildStatusLine(...args);
  return beforeMode + (modeLabel ?? '') + afterMode;
}

describe('buildStatusLine（输入框下方常驻状态行）', () => {
  const MODEL = 'deepseek-v4-flash';
  const CWD = '/Users/edy/work/code/shenlan';

  it('短 cwd 原样显示', () => {
    expect(statusLineText(MODEL, 'auto', CWD, 200)).toBe(
      `${MODEL} · AUTO · ${CWD}`,
    );
  });

  it('长 cwd 左侧截断且保留 basename', () => {
    const longCwd = `${CWD}/packages/cli/src/components`;
    const line = statusLineText(MODEL, 'auto', longCwd, 50);
    expect(line).toMatch(/^deepseek-v4-flash · AUTO · …/);
    expect(line.endsWith('components')).toBe(true);
    expect(line.length).toBeLessThanOrEqual(50);
  });

  it('极窄宽度仍有 …', () => {
    expect(buildStatusLine(MODEL, 'auto', CWD, 5)).toEqual({ beforeMode: '…', modeLabel: null, afterMode: '' });
    expect(statusLineText(MODEL, 'auto', CWD, 20)).toContain('…');
  });

  it('shows all three mode labels', () => {
    expect(statusLineText(MODEL, 'plan', CWD, 200)).toBe(
      `${MODEL} · PLAN · ${CWD}`,
    );
    expect(statusLineText(MODEL, 'bypassPermissions', CWD, 200)).toBe(
      `${MODEL} · BYPASS · ${CWD}`,
    );
    expect(statusLineText(MODEL, 'auto', CWD, 200)).toBe(
      `${MODEL} · AUTO · ${CWD}`,
    );
  });
});

describe('buildStatusLine（CJK 显示宽度预算）', () => {
  it('中文 cwd 按显示宽度预算，短 cwd 原样显示', () => {
    const cwd = 'D:\\工作\\项目\\深蓝';
    const line = statusLineText('deepseek-v4-flash', 'auto', cwd, 200);
    expect(line).toBe(`deepseek-v4-flash · AUTO · ${cwd}`);
    expect(displayWidth(line)).toBeLessThanOrEqual(200);
  });

  it('长中文 cwd 截断后总宽不超预算且保留 basename 尾部', () => {
    // 前缀 displayWidth = 17+3+6+3 = 29；basename 深蓝工作目录 12 列 + … 1 列 = 42 → 宽度 44 装得下
    const cwd = 'D:\\用户\\项目\\很长的中文路径名称测试\\深蓝工作目录';
    const line = statusLineText('deepseek-v4-flash', 'auto', cwd, 44);
    expect(displayWidth(line)).toBeLessThanOrEqual(44);
    expect(line.endsWith('深蓝工作目录')).toBe(true);
    expect(line).toContain('…');
    // 更窄（40）时 basename 放不下，只保留尾部一部分
    const narrow = statusLineText('deepseek-v4-flash', 'auto', cwd, 40);
    expect(displayWidth(narrow)).toBeLessThanOrEqual(40);
  });

  it('中文 cwd 极窄宽度退化为 …', () => {
    expect(statusLineText('deepseek-v4-flash', 'auto', 'D:\\工作', 6)).toBe('…');
  });

  it.each([1, 10, 24, 42, 100])('keeps the queue status on one line at width %i', width => {
    const queued = {
      full: QUEUE_UI['zh-CN'].status(2, true),
      compact: QUEUE_UI['zh-CN'].compactStatus(2, true),
    };
    const line = statusLineText('deepseek-v4-flash', 'auto', '/很长的路径/shenlan', width, { queue: queued });
    expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(line).not.toContain('\n');
    if (width === 42) expect(line).toContain(queued.compact);
    if (width === 100) expect(line).toContain(queued.full);
  });
});

describe('Agents shortcut status', () => {
  it('shows the localized hint only for a visible empty input', () => {
    expect(getAgentsShortcutHint('', 'en', true)).toEqual({ full: '← for agents', compact: '← Agents' });
    expect(getAgentsShortcutHint('', 'zh-CN', true)).toEqual({ full: '← 查看 Agents', compact: '← Agents' });
    expect(getAgentsShortcutHint('draft', 'en', true)).toBeUndefined();
    expect(getAgentsShortcutHint('', 'en', false)).toBeUndefined();
  });

  it('puts the full Agents hint at the start of a wide status line', () => {
    const line = buildStatusLine('deepseek-v4-flash', 'auto', '/work/shenlan', 100, {
      agents: getAgentsShortcutHint('', 'en', true),
    });

    expect(line).toEqual({
      beforeMode: '← for agents · deepseek-v4-flash · ',
      modeLabel: 'AUTO',
      afterMode: ' · /work/shenlan',
    });
  });

  it('keeps model, mode, hint, and paused queue visible in a 50-column terminal', () => {
    const agents = getAgentsShortcutHint('', 'en', true)!;
    const queue = {
      full: QUEUE_UI.en.status(1, true),
      compact: QUEUE_UI.en.compactStatus(1, true),
    };
    const line = statusLineText('deepseek-v4-flash', 'auto', '/Users/edy/work/code/shenlan', 47, {
      agents,
      queue,
    });

    expect(displayWidth(line)).toBeLessThanOrEqual(47);
    expect(line).toContain('deepseek-v4-flash');
    expect(line).toContain('AUTO');
    expect(line).toContain('← Agents');
    expect(line.startsWith('← Agents')).toBe(true);
    expect(line).toContain('1q paused');
    expect(line).not.toContain('/Users/edy');
  });

  it('keeps the ordinary queue count alongside the Agents hint', () => {
    const line = statusLineText('deepseek-v4-flash', 'auto', '/Users/edy/work/code/shenlan', 47, {
      agents: getAgentsShortcutHint('', 'en', true),
      queue: {
        full: QUEUE_UI.en.status(2, false),
        compact: QUEUE_UI.en.compactStatus(2, false),
      },
    });

    expect(displayWidth(line)).toBeLessThanOrEqual(47);
    expect(line).toContain('AUTO');
    expect(line).toContain('← Agents');
    expect(line.startsWith('← Agents')).toBe(true);
    expect(line).toContain('2q');
  });

  it('uses compact bilingual queue labels alongside the localized hint', () => {
    const agents = getAgentsShortcutHint('', 'zh-CN', true)!;
    const queue = {
      full: QUEUE_UI['zh-CN'].status(2, true),
      compact: QUEUE_UI['zh-CN'].compactStatus(2, true),
    };
    const line = statusLineText('deepseek-v4-flash', 'auto', '/很长的工作目录/shenlan', 47, {
      agents,
      queue,
    });

    expect(displayWidth(line)).toBeLessThanOrEqual(47);
    expect(line).toContain('← Agents');
    expect(line.startsWith('← Agents')).toBe(true);
    expect(line).toContain('待发2暂停');
  });

  it('does not wrap at an extremely narrow width', () => {
    const line = statusLineText('deepseek-v4-flash', 'auto', '/work/shenlan', 18, {
      agents: getAgentsShortcutHint('', 'en', true),
      queue: { full: QUEUE_UI.en.status(1, true), compact: QUEUE_UI.en.compactStatus(1, true) },
    });

    expect(displayWidth(line)).toBeLessThanOrEqual(18);
    expect(line).not.toContain('\n');
  });

  it('preserves the Agents hint before model and mode when the queue cannot fit', () => {
    const line = statusLineText('deepseek-v4-flash', 'auto', '/work/shenlan', 40, {
      agents: getAgentsShortcutHint('', 'en', true),
      queue: { full: QUEUE_UI.en.status(1, true), compact: QUEUE_UI.en.compactStatus(1, true) },
    });

    expect(displayWidth(line)).toBeLessThanOrEqual(40);
    expect(line.startsWith('← Agents · deepseek-v4-flash · AUTO')).toBe(true);
  });

  it('includes runningAgents count and ↓ manage hint when space allows and compacts cleanly', () => {
    const wide = statusLineText('deepseek-v4-flash', 'auto', '/work/shenlan', 120, {
      agents: getAgentsShortcutHint('', 'en', true),
      runningAgents: STATUS_LINE_UI.en.runningAgents(3),
    });
    expect(wide).toContain('3 agents · ↓ to manage');
    expect(displayWidth(wide)).toBeLessThanOrEqual(120);

    const narrow = statusLineText('deepseek-v4-flash', 'plan', '/work/shenlan', 46, {
      agents: getAgentsShortcutHint('', 'zh-CN', true),
      runningAgents: STATUS_LINE_UI['zh-CN'].runningAgents(2),
    });
    expect(displayWidth(narrow)).toBeLessThanOrEqual(46);
    expect(narrow).toContain('2a · ↓');
  });
});
