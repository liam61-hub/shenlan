/**
 * /memory 斜杠命令逻辑 — 列表、开关、删除、打开目录
 *
 * 与 InputBox 的交互拆分：可测逻辑放这里，UI 渲染留在组件。
 */
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  loadMemories,
  updateConfig,
  removeMemoryIndex,
  globalMemoryDir,
  projectMemoryDir,
  listCollaborationPreferences,
  removeCollaborationPreference,
  updateCollaborationPreference,
  type CollaborationPreference,
  type Lang,
  type ShenlanConfig,
} from '@shenlan/core';

export interface MemoryListEntry {
  name: string;
  description: string;
  scope: 'project' | 'global';
}

/** 当前 Auto Memory 开关状态（默认开） */
export function memoryAutoSave(config: ShenlanConfig): boolean {
  return config.memory?.autoSave ?? true;
}

/** /memory on|off — 写回项目 config.json（只动 memory.autoSave，保留其余字段） */
export function setMemoryAutoSave(enabled: boolean, cwd = process.cwd()): { file: string } {
  return updateConfig({ memory: { autoSave: enabled } }, { scope: 'project', cwd });
}

/** 带作用域来源标记的记忆列表（项目优先；文件在项目目录即标记 project） */
export function listMemories(cwd = process.cwd()): MemoryListEntry[] {
  const projectDir = projectMemoryDir(cwd);
  return loadMemories(cwd).map((m) => ({
    name: m.name,
    description: m.description,
    scope: existsSync(join(projectDir, m.file)) ? ('project' as const) : ('global' as const),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/** 删除记忆：主题文件 + MEMORY.md 索引行；返回删除的文件路径（找不到返回 null） */
export function removeMemory(
  name: string,
  cwd = process.cwd(),
): { file: string; scope: 'project' | 'global' } | null {
  const entry = listMemories(cwd).find((e) => e.name === name);
  if (!entry) return null;
  const dir = entry.scope === 'project' ? projectMemoryDir(cwd) : globalMemoryDir();
  const file = join(dir, `${name}.md`);
  try {
    unlinkSync(file);
  } catch {
    // 主题文件可能已被外部删除，索引行仍要清理
  }
  removeMemoryIndex(dir, name);
  return { file, scope: entry.scope };
}

/** 平台化打开记忆目录（macOS open / Windows explorer / Linux xdg-open）；目录不存在则先创建 */
export function openMemoryDir(cwd = process.cwd()): Promise<{ opened: boolean; message?: string }> {
  const target = projectMemoryDir(cwd);
  try {
    mkdirSync(target, { recursive: true });
  } catch (err) {
    return Promise.resolve({ opened: false, message: (err as Error).message });
  }
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'explorer'
      : 'xdg-open';
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, [target], { stdio: 'ignore' });
      child.on('error', (err) => resolve({ opened: false, message: err.message }));
      child.on('spawn', () => resolve({ opened: true }));
    } catch (err) {
      resolve({ opened: false, message: (err as Error).message });
    }
  });
}

/**
 * 用 OS 默认关联程序打开指定记忆文件（macOS open / Windows start / Linux xdg-open）。
 * 不 shell out 到 $EDITOR 终端编辑器：全屏编辑器会与 Ink 争 stdin，raw-mode /
 * alt-screen 序列直接威胁 TUI 帧高与清屏序列两条最高优先级约束。
 */
export function editMemory(
  name: string,
  cwd = process.cwd(),
  language: Lang = 'en',
): Promise<{ opened: boolean; message?: string }> {
  const entry = listMemories(cwd).find((e) => e.name === name);
  if (!entry) {
    return Promise.resolve({
      opened: false,
      message: language === 'zh-CN'
        ? `未找到记忆 "${name}"（/memory list 查看）`
        : `Memory "${name}" not found (run /memory list to view)`,
    });
  }
  const dir = entry.scope === 'project' ? projectMemoryDir(cwd) : globalMemoryDir();
  const file = join(dir, `${name}.md`);
  // Windows 没有直接「用默认程序打开文件」的 exe：start 是 cmd 内置命令，空标题参数防歧义
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'cmd'
      : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      child.on('error', (err) => resolve({ opened: false, message: err.message }));
      child.on('spawn', () => resolve({ opened: true }));
    } catch (err) {
      resolve({ opened: false, message: (err as Error).message });
    }
  });
}

function formatPreferenceEntry(pref: CollaborationPreference, language: Lang): string {
  const evidence = pref.evidenceSummary.join('; ');
  const confirmed = pref.lastConfirmedAt ?? (language === 'zh-CN' ? '未确认' : 'unconfirmed');
  const lines = [
    `  [${pref.id}] (${pref.scope}, ${pref.status}) ${pref.condition} -> ${pref.behavior}`,
    language === 'zh-CN'
      ? `    依据: ${evidence} | 置信度: ${pref.confidence.toFixed(2)} | 最近确认: ${confirmed}`
      : `    Evidence: ${evidence} | Confidence: ${pref.confidence.toFixed(2)} | Last confirmed: ${confirmed}`,
  ];
  if (pref.exception) {
    lines.push(language === 'zh-CN' ? `    例外: ${pref.exception}` : `    Except: ${pref.exception}`);
  }
  return lines.join('\n');
}

/** Handle `/memory preferences`, `/memory forget <id>`, and `/memory correct <id> <behavior>`. */
export async function memoryPreferencesCommand(
  rawArgs: string,
  cwd = process.cwd(),
  language: Lang = 'en',
): Promise<{ content: string; kind: 'info' | 'success' | 'warning' | 'error' } | null> {
  const trimmed = rawArgs.trim();
  const [sub = '', ...rest] = trimmed.split(/\s+/u);
  const subLower = sub.toLowerCase();
  if (subLower !== 'preferences' && subLower !== 'forget' && subLower !== 'correct') {
    return null;
  }

  if (subLower === 'preferences') {
    const projectPrefs = listCollaborationPreferences('project', cwd);
    const userPrefs = listCollaborationPreferences('user');
    if (projectPrefs.error || userPrefs.error) {
      return {
        kind: 'error',
        content: language === 'zh-CN' ? '  无法读取协作偏好存储。' : '  Could not read collaboration preferences.',
      };
    }
    const all = [...projectPrefs.preferences, ...userPrefs.preferences];
    if (all.length === 0) {
      return {
        kind: 'info',
        content: language === 'zh-CN' ? '  暂无协作偏好。' : '  No collaboration preferences stored.',
      };
    }
    return {
      kind: 'info',
      content: all.map(pref => formatPreferenceEntry(pref, language)).join('\n'),
    };
  }

  if (subLower === 'forget') {
    const id = rest[0] ?? '';
    if (!id) {
      return {
        kind: 'warning',
        content: language === 'zh-CN' ? '  用法：/memory forget <id>' : '  Usage: /memory forget <id>',
      };
    }
    let lastError: unknown;
    let removed = false;
    for (const [scope, proj] of [['project', cwd], ['user', undefined]] as const) {
      try {
        if (await removeCollaborationPreference(id, scope, proj)) {
          removed = true;
          break;
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (removed) {
      return {
        kind: 'success',
        content: language === 'zh-CN' ? `  已遗忘偏好 ${id}。` : `  Forgotten preference ${id}.`,
      };
    }
    if (lastError) {
      return {
        kind: 'error',
        content: `  ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      };
    }
    return {
      kind: 'warning',
      content: language === 'zh-CN' ? `  未找到偏好 "${id}"。` : `  Preference "${id}" not found.`,
    };
  }

  const id = rest[0] ?? '';
  const behavior = trimmed.replace(/^correct\s+\S+\s*/iu, '').trim();
  if (!id || !behavior) {
    return {
      kind: 'warning',
      content: language === 'zh-CN'
        ? '  用法：/memory correct <id> <行为>'
        : '  Usage: /memory correct <id> <behavior>',
    };
  }
  let lastError: unknown;
  for (const [scope, proj] of [['project', cwd], ['user', undefined]] as const) {
    try {
      const updated = await updateCollaborationPreference(id, behavior, scope, proj);
      if (updated) {
        return {
          kind: 'success',
          content: language === 'zh-CN'
            ? `  已更新偏好 ${updated.id}（${updated.scope}）：${updated.behavior}`
            : `  Updated preference ${updated.id} (${updated.scope}): ${updated.behavior}`,
        };
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) {
    return {
      kind: 'error',
      content: `  ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    };
  }
  return {
    kind: 'warning',
    content: language === 'zh-CN' ? `  未找到偏好 "${id}"。` : `  Preference "${id}" not found.`,
  };
}
