import type { ExpandedKey } from './input-events.js';

export interface QueueSendNowShortcut {
  label: string;
  matches: (input: string, key: ExpandedKey) => boolean;
}

/**
 * Return the OS-specific shortcut definition for sending queued/draft input immediately.
 * macOS uses Option+Enter; Windows and Linux use Ctrl+G to avoid Alt+Enter fullscreen
 * interception in Windows Terminal and Ctrl+Enter LF ambiguity in legacy terminals.
 */
export function getQueueSendNowShortcut(platform: NodeJS.Platform = process.platform): QueueSendNowShortcut {
  if (platform === 'darwin') {
    return {
      label: 'Option+Enter',
      matches: (_input, key) => Boolean(key.meta && key.return && !key.ctrl && !key.shift),
    };
  }
  return {
    label: 'Ctrl+G',
    matches: (input, key) => Boolean(key.ctrl && !key.meta && input.toLowerCase() === 'g'),
  };
}

/** Return the localized display label for the send-now shortcut on the target platform. */
export function queueSendNowShortcutLabel(platform: NodeJS.Platform = process.platform): string {
  return getQueueSendNowShortcut(platform).label;
}

/** Check whether an input event matches the platform's send-now shortcut. */
export function isQueueSendNowShortcut(
  input: string,
  key: ExpandedKey,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return getQueueSendNowShortcut(platform).matches(input, key);
}
