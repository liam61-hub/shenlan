import { describe, expect, it } from 'vitest';
import { buildTaskNotificationPayload, formatNotificationDuration } from '../task-notifications.js';

describe('task-notifications', () => {
  it('formats durations in en and zh-CN', () => {
    expect(formatNotificationDuration(12_400, 'en')).toBe('12s');
    expect(formatNotificationDuration(60_000, 'en')).toBe('1m');
    expect(formatNotificationDuration(125_000, 'en')).toBe('2m 5s');

    expect(formatNotificationDuration(12_400, 'zh-CN')).toBe('12 秒');
    expect(formatNotificationDuration(60_000, 'zh-CN')).toBe('1 分');
    expect(formatNotificationDuration(125_000, 'zh-CN')).toBe('2 分 5 秒');
  });

  it('builds safe localized payloads for all four events', () => {
    expect(buildTaskNotificationPayload({
      event: 'completed',
      source: 'interactive',
      lang: 'en',
      durationMs: 45_000,
      project: 'shenlan',
    })).toMatchObject({
      event: 'completed',
      source: 'interactive',
      title: 'Shenlan · Task completed',
      body: 'shenlan · Turn completed · 45s',
      project: 'shenlan',
    });

    expect(buildTaskNotificationPayload({
      event: 'failed',
      source: 'headless',
      lang: 'zh-CN',
      durationMs: 65_000,
      project: 'shenlan',
    })).toMatchObject({
      event: 'failed',
      source: 'headless',
      title: '深蓝 · 任务失败',
      body: 'shenlan · 无界面任务执行失败 · 1 分 5 秒',
    });

    expect(buildTaskNotificationPayload({
      event: 'limit_stopped',
      source: 'headless',
      lang: 'en',
      durationMs: 120_000,
    })).toMatchObject({
      event: 'limit_stopped',
      source: 'headless',
      title: 'Shenlan · Limit reached',
      body: 'Headless run stopped at max steps · 2m',
    });

    expect(buildTaskNotificationPayload({
      event: 'approval_required',
      source: 'interactive',
      lang: 'zh-CN',
      project: 'shenlan',
      actionLabel: '要执行这个命令吗？',
    })).toMatchObject({
      event: 'approval_required',
      source: 'interactive',
      title: '深蓝 · 等待确认',
      body: 'shenlan · 要执行这个命令吗？',
    });
  });
});
