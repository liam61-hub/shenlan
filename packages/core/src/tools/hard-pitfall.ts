import { join } from 'node:path';
import { ERR_CODES } from '../errors.js';
import { globalPitfallPath, incrementPitfallHits, loadPitfalls } from '../pitfall-store.js';

/** Match a hard pitfall before an action and record a hit when possible. */
export function checkHardPitfall(toolName: string, args: Record<string, unknown>, cwd: string): string | null {
  if (!['write', 'edit', 'shell'].includes(toolName)) return null;
  const command = typeof args.command === 'string' ? args.command : '';
  const filePath = typeof args.file_path === 'string' ? args.file_path : '';
  const triggers = [command, filePath, toolName].filter(Boolean);

  for (const entry of loadPitfalls(cwd)) {
    if (entry.severity !== 'hard') continue;
    const keywords = entry.trigger.split(/[,，]/).map(keyword => keyword.trim()).filter(keyword => keyword.length > 2);
    const structuredHit = keywords.find(keyword =>
      triggers.some(trigger => trigger.toLowerCase().includes(keyword.toLowerCase())));
    // Older entries describe the command or path in the body.
    const legacyHit = triggers.find(trigger =>
      trigger.length > 2 && entry.body.toLowerCase().includes(trigger.toLowerCase()));
    const match = structuredHit || legacyHit;
    if (!match) continue;

    const file = entry.source === 'project' ? join(cwd, '.shenlan', 'pitfalls.md') : globalPitfallPath();
    try {
      incrementPitfallHits(file, entry.title);
    } catch {
      // The counter may be unavailable while the recorded restriction still applies.
    }
    return `${ERR_CODES.HIGH_RISK_BLOCKED}: ${match} — blocked by pitfall hard constraint`;
  }
  return null;
}
