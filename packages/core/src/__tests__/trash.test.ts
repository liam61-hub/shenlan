import { describe, it, expect, beforeEach } from 'vitest';
import { writeFileSync, existsSync, unlinkSync, readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveToTrash, restoreFromTrash, listTrash, emptyTrash, purgeExpiredTrash } from '../trash.js';

const testFile = join(process.cwd(), '_trash_test.txt');

describe('trash', () => {
  beforeEach(() => {
    try { unlinkSync(testFile); } catch { /* */ }
    emptyTrash();
  });

  it('moves file to trash', () => {
    writeFileSync(testFile, 'test');
    const result = moveToTrash(testFile);
    expect(result).toBeTruthy();
    expect(result!.id).toBeTruthy();
    expect(existsSync(testFile)).toBe(false);
    const items = listTrash();
    expect(items.length).toBeGreaterThanOrEqual(1);
  });

  it('restores from trash', () => {
    writeFileSync(testFile, 'test content');
    const { id } = moveToTrash(testFile)!;
    expect(existsSync(testFile)).toBe(false);
    const ok = restoreFromTrash(id);
    expect(ok).toBe(true);
    expect(existsSync(testFile)).toBe(true);
    expect(readFileSync(testFile, 'utf-8')).toBe('test content');
  });

  it('returns null for nonexistent file', () => {
    const result = moveToTrash('/nonexistent/file.txt');
    expect(result).toBeNull();
  });

  it('emptyTrash removes all', () => {
    writeFileSync(testFile, 'test');
    moveToTrash(testFile);
    const count = emptyTrash();
    expect(count).toBeGreaterThanOrEqual(1);
    expect(listTrash().length).toBe(0);
  });

  it('listTrash returns empty initially', () => {
    // after beforeEach emptyTrash
    expect(listTrash()).toEqual([]);
  });

  it('purgeExpiredTrash removes entries older than retentionDays and keeps fresh entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shenlan-trash-ttl-'));
    try {
      const oldFile = join(dir, 'old.txt');
      const freshFile = join(dir, 'fresh.txt');
      writeFileSync(oldFile, 'old');
      writeFileSync(freshFile, 'fresh');

      const oldMoved = moveToTrash(oldFile, { cwd: dir })!;
      const freshMoved = moveToTrash(freshFile, { cwd: dir })!;

      // 把 old 条目的 deletedAt 改为 35 天前
      const metaPath = join(dir, '.shenlan', 'trash', '.meta.json');
      const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as Array<{ id: string; deletedAt: string; trashPath: string }>;
      const oldEntry = meta.find(e => e.id === oldMoved.id)!;
      const freshEntry = meta.find(e => e.id === freshMoved.id)!;
      oldEntry.deletedAt = '2026-01-01T00:00:00.000Z';
      freshEntry.deletedAt = '2026-02-01T00:00:00.000Z';
      writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');

      const purged = purgeExpiredTrash(30, new Date('2026-02-05T00:00:00.000Z'), dir);
      expect(purged).toBe(1);
      expect(existsSync(oldEntry.trashPath)).toBe(false);
      expect(existsSync(freshEntry.trashPath)).toBe(true);
      expect(listTrash(dir).map(e => e.id)).toEqual([freshMoved.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('purgeExpiredTrash does not create .shenlan/trash when absent and drops dangling metadata', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'shenlan-trash-empty-'));
    try {
      expect(purgeExpiredTrash(30, new Date(), emptyDir)).toBe(0);
      expect(existsSync(join(emptyDir, '.shenlan', 'trash'))).toBe(false);

      // 构造悬空元数据（目标文件已被手工删掉）
      const trashDir = join(emptyDir, '.shenlan', 'trash');
      mkdirSync(trashDir, { recursive: true });
      writeFileSync(join(trashDir, '.meta.json'), JSON.stringify([{
        id: 'ghost123',
        originalPath: join(emptyDir, 'ghost.txt'),
        trashPath: join(trashDir, 'ghost123-ghost.txt'),
        deletedAt: new Date().toISOString(),
        size: 10,
      }]), 'utf-8');

      expect(purgeExpiredTrash(30, new Date(), emptyDir)).toBe(0);
      expect(listTrash(emptyDir)).toEqual([]);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
