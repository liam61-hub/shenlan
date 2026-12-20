/**
 * 工作区维护命令：shenlan cleanup / shenlan trash 与交互态 /cleanup / /trash 共用逻辑
 */
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_TRASH_RETENTION_DAYS,
  cleanupRefs,
  emptyTrash,
  listTrash,
  loadConfig,
  purgeExpiredTrash,
  readConfigLanguage,
  restoreFromTrash,
  type Lang,
  type TrashEntry,
} from '@shenlan/core';
import { langOf } from '../i18n.js';

export interface CleanupResult {
  snapshotsRemoved: number;
  expiredTrashRemoved: number;
  refsRemoved: number;
}

function removeDirectoryFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    try {
      if (statSync(full).isFile()) {
        unlinkSync(full);
        removed++;
      }
    } catch { /* ignore */ }
  }
  return removed;
}

/** 清理工作区快照、超期回收站条目及临时引用文件 */
export function cleanupWorkspace(
  cwd = process.cwd(),
  options?: { retentionDays?: number; now?: Date },
): CleanupResult {
  const retentionDays = options?.retentionDays ?? DEFAULT_TRASH_RETENTION_DAYS;
  const snapshotsRemoved = removeDirectoryFiles(join(cwd, '.shenlan', 'snapshots'));
  const expiredTrashRemoved = purgeExpiredTrash(retentionDays, options?.now ?? new Date(), cwd);
  // 先清空内存引用表（交互态可能持有），再清目录中的孤儿引用文件
  const memRefs = cleanupRefs();
  const diskRefs = removeDirectoryFiles(join(cwd, '.shenlan', 'refs'));
  return {
    snapshotsRemoved,
    expiredTrashRemoved,
    refsRemoved: memRefs + diskRefs,
  };
}

export function formatCleanupReport(result: CleanupResult, language?: Lang): string {
  const zh = langOf(language) === 'zh-CN';
  const total = result.snapshotsRemoved + result.expiredTrashRemoved + result.refsRemoved;
  if (total === 0) {
    return zh ? '  无可清理项（快照、超期回收站与临时引用均为空）' : '  Nothing to clean (no snapshots, expired trash, or temp refs).';
  }
  return zh
    ? `  已清理 ${total} 项（快照 ${result.snapshotsRemoved}、超期回收站 ${result.expiredTrashRemoved}、临时引用 ${result.refsRemoved}）`
    : `  Cleaned ${total} item(s) (${result.snapshotsRemoved} snapshot(s), ${result.expiredTrashRemoved} expired trash, ${result.refsRemoved} temp ref(s)).`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTrashList(
  items: readonly TrashEntry[],
  language?: Lang,
  mode: 'cli' | 'slash' = 'cli',
): string {
  const zh = langOf(language) === 'zh-CN';
  if (items.length === 0) {
    return zh ? '  回收站为空' : '  Trash is empty.';
  }
  const heading = zh ? `  回收站共 ${items.length} 项：` : `  ${items.length} item(s) in trash:`;
  const rows = items.map((item) => {
    const date = item.deletedAt ? item.deletedAt.slice(0, 19).replace('T', ' ') : '-';
    return `  ${item.id}  ${item.originalPath}  (${formatBytes(item.size)}, ${date})`;
  });
  const hint = mode === 'slash'
    ? (zh ? '  恢复：/trash restore <id>  ·  清空：/trash empty' : '  Restore: /trash restore <id>  ·  Empty: /trash empty')
    : (zh ? '  恢复：shenlan trash restore <id>  ·  清空：shenlan trash empty' : '  Restore: shenlan trash restore <id>  ·  Empty: shenlan trash empty');
  return [heading, ...rows, hint].join('\n');
}

export function formatTrashRestored(id: string, ok: boolean, language?: Lang): string {
  const zh = langOf(language) === 'zh-CN';
  if (ok) {
    return zh ? `  已恢复回收站条目 ${id}` : `  Restored trash item ${id}.`;
  }
  return zh ? `  未找到回收站条目或恢复失败：${id}` : `  Trash item not found or could not be restored: ${id}`;
}

export function formatTrashEmptied(count: number, language?: Lang): string {
  const zh = langOf(language) === 'zh-CN';
  return zh ? `  已清空回收站（${count} 个文件）` : `  Emptied trash (${count} file(s)).`;
}

export function formatTrashUsage(language?: Lang, mode: 'cli' | 'slash' = 'cli'): string {
  const zh = langOf(language) === 'zh-CN';
  if (mode === 'slash') {
    return zh
      ? '  用法：/trash [list | restore <id> | empty]'
      : '  Usage: /trash [list | restore <id> | empty]';
  }
  return zh
    ? '用法：shenlan trash [list | restore <id> | empty]'
    : 'Usage: shenlan trash [list | restore <id> | empty]';
}

/** `shenlan cleanup` 子命令 */
export function runCleanupCommand(
  _args: readonly string[] = [],
  languageOverride?: Lang,
  cwd = process.cwd(),
): number {
  const config = loadConfig();
  const language = langOf(languageOverride ?? config.language ?? readConfigLanguage(cwd));
  const result = cleanupWorkspace(cwd, {
    retentionDays: config.actionSafety?.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS,
  });
  console.log(formatCleanupReport(result, language));
  return 0;
}

/** `shenlan trash [list|restore <id>|empty]` 子命令 */
export function runTrashCommand(
  args: readonly string[] = [],
  languageOverride?: Lang,
  cwd = process.cwd(),
): number {
  const config = loadConfig();
  const language = langOf(languageOverride ?? config.language ?? readConfigLanguage(cwd));
  const retentionDays = config.actionSafety?.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS;
  const sub = (args[0] || 'list').toLowerCase();

  if (sub === 'list') {
    purgeExpiredTrash(retentionDays, new Date(), cwd);
    console.log(formatTrashList(listTrash(cwd), language, 'cli'));
    return 0;
  }
  if (sub === 'restore') {
    const id = args[1]?.trim();
    if (!id) {
      console.error(formatTrashUsage(language, 'cli'));
      return 2;
    }
    const ok = restoreFromTrash(id, cwd);
    if (ok) {
      console.log(formatTrashRestored(id, true, language));
      return 0;
    }
    console.error(formatTrashRestored(id, false, language));
    return 1;
  }
  if (sub === 'empty') {
    const count = emptyTrash(cwd);
    console.log(formatTrashEmptied(count, language));
    return 0;
  }
  console.error(formatTrashUsage(language, 'cli'));
  return 2;
}
