import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '@shenlan/core';

export function acpSessionDirectory(): string {
  return join(dataDir(), 'acp-sessions');
}

function ownerStillRunning(owner: string): boolean {
  const pid = Number(/^(\d+)-[0-9a-f-]+$/u.exec(owner)?.[1]);
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function claimSession(directory: string, sessionId: string): (() => void) | undefined {
  const claims = join(directory, `${sessionId}.owners`);
  mkdirSync(claims, { recursive: true, mode: 0o700 });
  const owner = `${process.pid}-${randomUUID()}`;
  const path = join(claims, owner);
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  let acquired = false;
  try {
    // Publish our claim before looking: simultaneous opens cannot both proceed.
    const held = readdirSync(claims).filter(candidate => candidate !== owner).some(candidate => {
      if (ownerStillRunning(candidate)) return true;
      try { unlinkSync(join(claims, candidate)); } catch { /* A competing opener may already have removed it. */ }
      return false;
    });
    acquired = !held;
    return acquired ? () => unlinkSync(path) : undefined;
  } finally {
    if (!acquired) unlinkSync(path);
  }
}
