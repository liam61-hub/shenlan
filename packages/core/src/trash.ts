/**
 * 回收站 — 删除文件先移动到 .shenlan/trash/
 */
import { renameSync, mkdirSync, existsSync, statSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_TRASH_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TrashEntry {
  id: string;
  originalPath: string;
  trashPath: string;
  deletedAt: string;
  size: number;
}

function trashDirPath(cwd = process.cwd()): string {
  return join(cwd, '.shenlan', 'trash');
}

function getTrashDir(cwd = process.cwd()): string {
  const dir = trashDirPath(cwd);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function getTrashMeta(cwd = process.cwd()): string {
  return join(trashDirPath(cwd), '.meta.json');
}

function loadMeta(cwd = process.cwd()): TrashEntry[] {
  try {
    const metaPath = getTrashMeta(cwd);
    if (existsSync(metaPath)) {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch { /* ignore */ }
  return [];
}

function saveMeta(entries: TrashEntry[], cwd = process.cwd()): void {
  getTrashDir(cwd);
  writeFileSync(getTrashMeta(cwd), JSON.stringify(entries, null, 2), 'utf-8');
}

/**
 * 清理超过保留天数的回收站条目（默认 30 天），并顺带移除已丢失文件的孤儿元数据。
 * 回收站目录不存在时直接返回 0，不创建空目录。
 */
export function purgeExpiredTrash(
  retentionDays = DEFAULT_TRASH_RETENTION_DAYS,
  now = new Date(),
  cwd = process.cwd(),
): number {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  if (!existsSync(getTrashMeta(cwd))) return 0;

  const meta = loadMeta(cwd);
  if (meta.length === 0) return 0;

  const cutoffMs = now.getTime() - retentionDays * DAY_MS;
  const kept: TrashEntry[] = [];
  let purged = 0;
  let metaChanged = false;

  for (const entry of meta) {
    const deletedMs = Date.parse(entry.deletedAt);
    const expired = Number.isFinite(deletedMs) && deletedMs <= cutoffMs;
    if (expired) {
      try {
        if (existsSync(entry.trashPath)) unlinkSync(entry.trashPath);
      } catch { /* ignore */ }
      purged++;
      metaChanged = true;
      continue;
    }
    if (!existsSync(entry.trashPath)) {
      metaChanged = true;
      continue;
    }
    kept.push(entry);
  }

  if (metaChanged) {
    saveMeta(kept, cwd);
  }
  return purged;
}

/** 移动文件到回收站（同时按 TTL 清理超期条目） */
export function moveToTrash(
  filePath: string,
  options?: { retentionDays?: number; cwd?: string },
): { id: string } | null {
  try {
    if (!existsSync(filePath)) return null;

    const cwd = options?.cwd ?? process.cwd();
    const retentionDays = options?.retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS;
    purgeExpiredTrash(retentionDays, new Date(), cwd);

    const dir = getTrashDir(cwd);
    const id = randomUUID().slice(0, 8);
    const trashPath = join(dir, `${id}-${basename(filePath)}`);
    const st = statSync(filePath);

    renameSync(filePath, trashPath);

    const entry: TrashEntry = {
      id,
      originalPath: filePath,
      trashPath,
      deletedAt: new Date().toISOString(),
      size: st.size,
    };

    const meta = loadMeta(cwd);
    meta.push(entry);
    saveMeta(meta, cwd);

    return { id };
  } catch {
    return null;
  }
}

/** 从回收站恢复 */
export function restoreFromTrash(id: string, cwd = process.cwd()): boolean {
  const meta = loadMeta(cwd);
  const idx = meta.findIndex(e => e.id === id);
  if (idx === -1) return false;

  const entry = meta[idx];
  try {
    renameSync(entry.trashPath, entry.originalPath);
    meta.splice(idx, 1);
    saveMeta(meta, cwd);
    return true;
  } catch {
    return false;
  }
}

/** 列出回收站内容 */
export function listTrash(cwd = process.cwd()): TrashEntry[] {
  return loadMeta(cwd);
}

/** 永久清空回收站 */
export function emptyTrash(cwd = process.cwd()): number {
  const meta = loadMeta(cwd);
  if (meta.length === 0) return 0;
  let count = 0;
  for (const entry of meta) {
    try { unlinkSync(entry.trashPath); count++; } catch { /* skip */ }
  }
  saveMeta([], cwd);
  return count;
}
