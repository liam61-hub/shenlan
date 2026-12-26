/**
 * Lightweight task notifications (terminal OSC 9 / OSC 777 / BEL + optional webhook).
 *
 * Zero UI dependencies. Never throws, never logs raw webhook URLs or tokens, and
 * sanitizes all outbound text before writing to a terminal or posting to a webhook.
 */
import type { ShenlanConfig } from './config.js';
import { debugLog } from './debug-logger.js';
import { maskSensitive } from './security.js';

export type TaskNotificationEvent = 'completed' | 'failed' | 'limit_stopped' | 'approval_required';
export type TaskNotificationSource = 'interactive' | 'headless';
export type TerminalNotificationProtocol = 'osc9' | 'osc777' | 'bell' | 'none';

export interface TaskNotificationPayload {
  event: TaskNotificationEvent;
  source: TaskNotificationSource;
  title: string;
  body: string;
  durationMs?: number;
  project?: string;
}

export interface NotifyTaskOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isTTY?: boolean;
  writeTerminal?: (seq: string) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface NotifyTaskResult {
  sent: boolean;
  terminal: boolean;
  webhook: boolean;
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Mask sensitive substrings, strip ANSI/control characters, collapse whitespace, and bound length. */
export function sanitizeNotificationText(text: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  const cleaned = maskSensitive(text)
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return maxLength === 1 ? cleaned.slice(0, 1) : `${cleaned.slice(0, maxLength - 1)}…`;
}

/** Accept only HTTPS URLs, or HTTP strictly for localhost / loopback hosts, with no embedded credentials. */
export function validateWebhookUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return parsed;
  }
  return null;
}

/** Check whether notifications are disabled via SHENLAN_NO_NOTIFICATIONS. */
export function isNotificationsSuppressedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const val = env.SHENLAN_NO_NOTIFICATIONS?.trim().toLowerCase();
  return val === '1' || val === 'true';
}

/** Decide whether a task event should emit notifications under the active config and env. */
export function shouldNotifyTask(
  config: Pick<ShenlanConfig, 'notifications'>,
  payload: Pick<TaskNotificationPayload, 'event' | 'source' | 'durationMs'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isNotificationsSuppressedByEnv(env)) return false;
  if (config.notifications?.enabled === false) return false;
  if (payload.event === 'approval_required') {
    return config.notifications?.onApproval !== false;
  }
  if (payload.source === 'headless') return true;
  const minSec = config.notifications?.minDurationSeconds;
  const thresholdMs = Math.max(0, typeof minSec === 'number' && Number.isFinite(minSec) ? minSec : 30) * 1000;
  return (payload.durationMs ?? 0) >= thresholdMs;
}

/** Select the terminal notification escape protocol supported by the current terminal environment. */
export function detectTerminalNotificationProtocol(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isTTY: boolean = Boolean(process.stderr.isTTY || process.stdout.isTTY),
): TerminalNotificationProtocol {
  const override = env.SHENLAN_TERMINAL_NOTIFIER?.trim().toLowerCase();
  if (override === 'osc9' || override === 'osc777' || override === 'bell' || override === 'none') {
    return override;
  }
  if (!isTTY || env.CI === 'true' || env.CI === '1' || Boolean(env.VITEST)) {
    return 'none';
  }
  const termProgram = (env.TERM_PROGRAM ?? '').toLowerCase();
  if (termProgram === 'wezterm' || termProgram === 'ghostty' || termProgram === 'foot' || Boolean(env.VTE_VERSION)) {
    return 'osc777';
  }
  if (
    Boolean(env.WT_SESSION) ||
    Boolean(env.ITERM_SESSION_ID) ||
    Boolean(env.CONEMUDIR) ||
    Boolean(env.ConEmuPID) ||
    ['iterm.app', 'tabby', 'vscode', 'hyper'].includes(termProgram)
  ) {
    return 'osc9';
  }
  if (termProgram === 'apple_terminal') {
    return 'bell';
  }
  return platform === 'win32' ? 'osc9' : 'none';
}

/** Format a sanitized terminal notification escape sequence for the chosen protocol. */
export function formatTerminalNotification(
  protocol: TerminalNotificationProtocol,
  title: string,
  body: string,
): string {
  if (protocol === 'none') return '';
  if (protocol === 'bell') return '\x07';
  const safeTitle = sanitizeNotificationText(title, 80);
  const safeBody = sanitizeNotificationText(body, 180);
  if (protocol === 'osc9') {
    return `\x1b]9;${safeTitle}${safeBody ? `: ${safeBody}` : ''}\x07`;
  }
  return `\x1b]777;notify;${safeTitle.replace(/;/g, ',')};${safeBody}\x07`;
}

/** Build the sanitized JSON payload sent to an optional notification webhook. */
export function buildWebhookBody(payload: TaskNotificationPayload): Record<string, unknown> {
  const safeTitle = sanitizeNotificationText(payload.title, 80);
  const safeBody = sanitizeNotificationText(payload.body, 240);
  const safeProject = payload.project ? sanitizeNotificationText(payload.project, 80) : '';
  const text = safeBody ? `[${safeTitle}] ${safeBody}` : safeTitle;
  return {
    source: 'shenlan',
    event: payload.event,
    mode: payload.source,
    title: safeTitle,
    body: safeBody,
    text,
    msg_type: 'text',
    content: { text },
    ...(safeProject ? { project: safeProject } : {}),
    ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
    timestamp: new Date().toISOString(),
  };
}

/** Send terminal and/or webhook notifications for a task event without ever throwing. */
export async function notifyTaskEvent(
  config: Pick<ShenlanConfig, 'notifications'>,
  payload: TaskNotificationPayload,
  options: NotifyTaskOptions = {},
): Promise<NotifyTaskResult> {
  const env = options.env ?? process.env;
  if (!shouldNotifyTask(config, payload, env)) {
    return { sent: false, terminal: false, webhook: false };
  }

  let terminal = false;
  if (config.notifications?.terminal !== false) {
    try {
      const protocol = detectTerminalNotificationProtocol(env, options.platform, options.isTTY);
      const seq = formatTerminalNotification(protocol, payload.title, payload.body);
      if (seq) {
        if (options.writeTerminal) {
          options.writeTerminal(seq);
          terminal = true;
        } else if (process.stderr.isTTY) {
          process.stderr.write(seq);
          terminal = true;
        } else if (process.stdout.isTTY) {
          process.stdout.write(seq);
          terminal = true;
        }
      }
    } catch {
      terminal = false;
    }
  }

  let webhook = false;
  const rawWebhook = config.notifications?.webhookUrl?.trim() ?? '';
  if (rawWebhook) {
    const url = validateWebhookUrl(rawWebhook);
    if (!url) {
      debugLog('Notification webhook rejected', { reason: 'invalid_url' });
    } else {
      try {
        const fetchFn = options.fetchImpl ?? fetch;
        const res = await fetchFn(url.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildWebhookBody(payload)),
          signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
        });
        webhook = res.ok;
        if (!res.ok) {
          debugLog('Notification webhook failed', { host: url.hostname, status: res.status });
        }
      } catch (err) {
        debugLog('Notification webhook error', {
          host: url.hostname,
          errorType: err instanceof Error ? err.name : 'UnknownError',
        });
      }
    }
  }

  return { sent: terminal || webhook, terminal, webhook };
}
