/**
 * Build concise, bilingual, safe notification payloads for interactive and headless tasks.
 *
 * Outbound text never includes raw prompts, shell arguments, or file contents.
 */
import type {
  Lang,
  TaskNotificationEvent,
  TaskNotificationPayload,
  TaskNotificationSource,
} from '@shenlan/core';

export interface TaskNotificationInput {
  event: TaskNotificationEvent;
  source: TaskNotificationSource;
  lang: Lang;
  durationMs?: number;
  project?: string;
  actionLabel?: string;
}

/** Format elapsed milliseconds into a short localized duration string. */
export function formatNotificationDuration(durationMs: number, lang: Lang): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  if (totalSeconds < 60) {
    return lang === 'zh-CN' ? `${totalSeconds} 秒` : `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (lang === 'zh-CN') {
    return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
  }
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Build a localized task notification payload without leaking sensitive task inputs. */
export function buildTaskNotificationPayload(input: TaskNotificationInput): TaskNotificationPayload {
  const { event, source, lang, durationMs, project, actionLabel } = input;
  const projectLabel = project?.trim() || '';
  const durationLabel = durationMs !== undefined ? formatNotificationDuration(durationMs, lang) : '';

  const isZh = lang === 'zh-CN';
  let title: string;
  let statusLine: string;

  switch (event) {
    case 'approval_required':
      title = isZh ? '深蓝 · 等待确认' : 'Shenlan · Approval required';
      statusLine = actionLabel?.trim() || (isZh ? '需要你确认后续操作' : 'Waiting for your confirmation');
      break;
    case 'completed':
      title = isZh ? '深蓝 · 任务完成' : 'Shenlan · Task completed';
      statusLine = isZh
        ? (source === 'headless' ? '无界面任务已完成' : '本轮任务已完成')
        : (source === 'headless' ? 'Headless run completed' : 'Turn completed');
      break;
    case 'failed':
      title = isZh ? '深蓝 · 任务失败' : 'Shenlan · Task failed';
      statusLine = isZh
        ? (source === 'headless' ? '无界面任务执行失败' : '本轮任务执行失败')
        : (source === 'headless' ? 'Headless run failed' : 'Turn failed');
      break;
    case 'limit_stopped':
      title = isZh ? '深蓝 · 达到上限停止' : 'Shenlan · Limit reached';
      statusLine = isZh ? '无界面任务达到步数上限已停止' : 'Headless run stopped at max steps';
      break;
  }

  const parts: string[] = [];
  if (projectLabel) parts.push(projectLabel);
  parts.push(statusLine);
  if (durationLabel && event !== 'approval_required') parts.push(durationLabel);

  return {
    event,
    source,
    title,
    body: parts.join(' · '),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(projectLabel ? { project: projectLabel } : {}),
  };
}
