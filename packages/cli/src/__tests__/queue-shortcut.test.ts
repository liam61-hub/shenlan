import { describe, expect, it } from 'vitest';
import {
  getQueueSendNowShortcut,
  isQueueSendNowShortcut,
  queueSendNowShortcutLabel,
} from '../queue-shortcut.js';
import { formatQueuePreviewLine } from '../components/DynamicRegion.js';
import { QUEUE_UI } from '../i18n.js';
import { displayWidth } from '../markdown-utils.js';

describe('OS-specific queue send-now shortcut', () => {
  it('uses Option+Enter on macOS (darwin)', () => {
    expect(queueSendNowShortcutLabel('darwin')).toBe('Option+Enter');
    expect(getQueueSendNowShortcut('darwin').label).toBe('Option+Enter');
    expect(isQueueSendNowShortcut('', { meta: true, return: true }, 'darwin')).toBe(true);
    expect(isQueueSendNowShortcut('', { return: true }, 'darwin')).toBe(false);
    expect(isQueueSendNowShortcut('', { ctrl: true, meta: true, return: true }, 'darwin')).toBe(false);
    expect(isQueueSendNowShortcut('', { shift: true, meta: true, return: true }, 'darwin')).toBe(false);
    expect(isQueueSendNowShortcut('g', { ctrl: true }, 'darwin')).toBe(false);
  });

  it.each(['win32', 'linux'] as const)('uses Ctrl+G on %s', (platform) => {
    expect(queueSendNowShortcutLabel(platform)).toBe('Ctrl+G');
    expect(isQueueSendNowShortcut('g', { ctrl: true }, platform)).toBe(true);
    expect(isQueueSendNowShortcut('G', { ctrl: true }, platform)).toBe(true);
    expect(isQueueSendNowShortcut('g', { meta: true }, platform)).toBe(false);
    expect(isQueueSendNowShortcut('g', {}, platform)).toBe(false);
    expect(isQueueSendNowShortcut('', { meta: true, return: true }, platform)).toBe(false);
  });
});

describe('formatQueuePreviewLine', () => {
  it('shows the localized send-now shortcut after the queued question', () => {
    const enHint = { full: QUEUE_UI.en.sendNow('Ctrl+G'), compact: 'Ctrl+G' };
    expect(formatQueuePreviewLine(QUEUE_UI.en.preview, 'check tests', 80, enHint))
      .toBe('  Queued · check tests · Ctrl+G send now');

    const zhHint = { full: QUEUE_UI['zh-CN'].sendNow('Option+Enter'), compact: 'Option+Enter' };
    expect(formatQueuePreviewLine(QUEUE_UI['zh-CN'].preview, '修一下拼写', 80, zhHint))
      .toBe('  待发送 · 修一下拼写 · Option+Enter 立即发送');
  });

  it('truncates long CJK multiline previews while keeping the shortcut visible', () => {
    const hint = { full: QUEUE_UI['zh-CN'].sendNow('Ctrl+G'), compact: 'Ctrl+G' };
    const line = formatQueuePreviewLine(
      QUEUE_UI['zh-CN'].pendingPreview,
      `${'测试'.repeat(32)}\nmultiline body`,
      59,
      hint,
    );
    expect(displayWidth(line)).toBeLessThanOrEqual(59);
    expect(line).toMatch(/^  待处理 · (?:测试)+测?… · Ctrl\+G 立即发送$/);
    expect(line).not.toContain('multiline body');
  });

  it('falls back to compact shortcut and drops hint at ultra-narrow widths without overflowing', () => {
    const hint = { full: QUEUE_UI.en.sendNow('Option+Enter'), compact: 'Option+Enter' };
    const medium = formatQueuePreviewLine('Queued', 'fix the parser regression quickly', 36, hint);
    expect(displayWidth(medium)).toBeLessThanOrEqual(36);
    expect(medium.endsWith(' · Option+Enter')).toBe(true);
    expect(medium).toContain('… · Option+Enter');

    const narrow = formatQueuePreviewLine('Queued', 'fix the parser', 18, hint);
    expect(displayWidth(narrow)).toBeLessThanOrEqual(18);
    expect(narrow.startsWith('  Queued · ')).toBe(true);
  });
});
