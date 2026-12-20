import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveToTrash, listTrash } from '@shenlan/core';
import {
  cleanupWorkspace,
  formatCleanupReport,
  runCleanupCommand,
  runTrashCommand,
} from './maintenance.js';
import { formatHelp } from '../help.js';

describe('maintenance commands (cleanup & trash)', () => {
  let tmp: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'shenlan-maint-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('cleanupWorkspace removes snapshots, expired trash, and disk refs while keeping fresh trash', () => {
    const snapDir = join(tmp, '.shenlan', 'snapshots');
    const refDir = join(tmp, '.shenlan', 'refs');
    mkdirSync(snapDir, { recursive: true });
    mkdirSync(refDir, { recursive: true });
    writeFileSync(join(snapDir, 'snap1.txt'), 's1');
    writeFileSync(join(refDir, 'ref1.txt'), 'r1');

    const oldFile = join(tmp, 'old.txt');
    const freshFile = join(tmp, 'fresh.txt');
    writeFileSync(oldFile, 'old');
    writeFileSync(freshFile, 'fresh');
    const oldItem = moveToTrash(oldFile, { cwd: tmp })!;
    const freshItem = moveToTrash(freshFile, { cwd: tmp })!;

    const metaPath = join(tmp, '.shenlan', 'trash', '.meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as Array<{ id: string; deletedAt: string }>;
    meta.find(e => e.id === oldItem.id)!.deletedAt = '2026-01-01T00:00:00.000Z';
    meta.find(e => e.id === freshItem.id)!.deletedAt = '2026-02-01T00:00:00.000Z';
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');

    const res = cleanupWorkspace(tmp, { retentionDays: 30, now: new Date('2026-02-05T00:00:00.000Z') });
    expect(res.snapshotsRemoved).toBe(1);
    expect(res.expiredTrashRemoved).toBe(1);
    expect(res.refsRemoved).toBeGreaterThanOrEqual(1);
    expect(listTrash(tmp).map(e => e.id)).toEqual([freshItem.id]);

    expect(formatCleanupReport(res, 'en')).toContain('1 snapshot(s)');
    expect(formatCleanupReport(res, 'zh-CN')).toContain('快照 1');
  });

  it('runCleanupCommand returns 0 and prints bilingual summary', () => {
    expect(runCleanupCommand([], 'en', tmp)).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Nothing to clean'));

    logSpy.mockClear();
    expect(runCleanupCommand([], 'zh-CN', tmp)).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('无可清理项'));
  });

  it('runTrashCommand supports list, restore, empty, and error exit codes', () => {
    const fileA = join(tmp, 'a.txt');
    const fileB = join(tmp, 'b.txt');
    writeFileSync(fileA, 'alpha');
    writeFileSync(fileB, 'beta');
    const itemA = moveToTrash(fileA, { cwd: tmp })!;
    moveToTrash(fileB, { cwd: tmp });

    expect(runTrashCommand(['list'], 'en', tmp)).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(itemA.id));

    // Missing restore ID -> exit 2
    expect(runTrashCommand(['restore'], 'en', tmp)).toBe(2);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: shenlan trash'));

    // Unknown ID -> exit 1
    errSpy.mockClear();
    expect(runTrashCommand(['restore', 'nope9999'], 'zh-CN', tmp)).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('未找到回收站条目'));

    // Valid restore -> exit 0 and file restored
    logSpy.mockClear();
    expect(runTrashCommand(['restore', itemA.id], 'en', tmp)).toBe(0);
    expect(existsSync(fileA)).toBe(true);
    expect(readFileSync(fileA, 'utf-8')).toBe('alpha');

    // Empty remaining -> exit 0
    logSpy.mockClear();
    expect(runTrashCommand(['empty'], 'zh-CN', tmp)).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('已清空回收站（1 个文件）'));
    expect(listTrash(tmp)).toEqual([]);

    // Unknown subcommand -> exit 2
    expect(runTrashCommand(['unknown'], 'en', tmp)).toBe(2);
  });

  it('formatHelp includes cleanup, trash, and run --plan commands', () => {
    const enHelp = formatHelp('en');
    expect(enHelp).toContain('shenlan cleanup');
    expect(enHelp).toContain('shenlan trash [list|restore <id>|empty]');
    expect(enHelp).toContain('shenlan run --plan <file> [prompt]');

    const zhHelp = formatHelp('zh-CN');
    expect(zhHelp).toContain('清理快照、超期回收站与临时引用');
    expect(zhHelp).toContain('查看、恢复或清空项目回收站');
    expect(zhHelp).toContain('按已保存的计划文件执行无界面任务');
  });
});
