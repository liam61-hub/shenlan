import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { formatHelp } from '../help.js';
import { LANGUAGE_CATALOGS, formatDuration, langOf, MODEL_UI, REPORT_UI, REPL_UI, SLASH_UI } from '../i18n.js';
import { SLASH_COMMANDS } from '../slash-commands.js';
import { CONNECTIONS_COMMAND_UI, MCP_COMMAND_UI, SKILLS_COMMAND_UI } from '../command-ui.js';
import { runAgents } from '../agents.js';

function expectSameShape(english: unknown, chinese: unknown, path: string): void {
  if (typeof english === 'function' || typeof chinese === 'function') {
    expect(typeof english, `${path} English value`).toBe('function');
    expect(typeof chinese, `${path} Chinese value`).toBe('function');
    return;
  }
  if (Array.isArray(english) || Array.isArray(chinese)) {
    expect(Array.isArray(english), `${path} English value`).toBe(true);
    expect(Array.isArray(chinese), `${path} Chinese value`).toBe(true);
    const englishArray = english as unknown[];
    const chineseArray = chinese as unknown[];
    expect(chineseArray.length, `${path} array length`).toBe(englishArray.length);
    englishArray.forEach((value, index) => expectSameShape(value, chineseArray[index], `${path}[${index}]`));
    return;
  }
  if (english !== null && typeof english === 'object' && chinese !== null && typeof chinese === 'object') {
    const englishRecord = english as Record<string, unknown>;
    const chineseRecord = chinese as Record<string, unknown>;
    expect(Object.keys(chineseRecord).sort(), `${path} keys`).toEqual(Object.keys(englishRecord).sort());
    for (const key of Object.keys(englishRecord)) {
      expectSameShape(englishRecord[key], chineseRecord[key], `${path}.${key}`);
    }
    return;
  }
  expect(typeof chinese, `${path} value type`).toBe(typeof english);
}

describe('CLI language catalogs', () => {
  it('keeps the English and Simplified Chinese catalog shapes identical', () => {
    LANGUAGE_CATALOGS.forEach((catalog, index) => {
      expectSameShape(catalog.en, catalog['zh-CN'], `catalog[${index}]`);
    });
    expectSameShape(MCP_COMMAND_UI.en, MCP_COMMAND_UI['zh-CN'], 'MCP command catalog');
    expectSameShape(SKILLS_COMMAND_UI.en, SKILLS_COMMAND_UI['zh-CN'], 'Skills command catalog');
    expectSameShape(CONNECTIONS_COMMAND_UI.en, CONNECTIONS_COMMAND_UI['zh-CN'], 'Connections command catalog');
  });

  it('uses English by default and for invalid language values', () => {
    expect(langOf(undefined)).toBe('en');
    expect(langOf('fr')).toBe('en');
    expect(langOf('zh-CN')).toBe('zh-CN');
  });

  it('localizes help and slash suggestions while retaining command and model identifiers', () => {
    expect(formatHelp('en')).toContain('interactive TUI REPL');
    expect(formatHelp('zh-CN')).toContain('首次配置向导');
    expect(formatHelp('zh-CN')).toContain('shenlan --resume <id>');
    expect(SLASH_UI.en.descriptions['/model']).toBe('Switch model');
    expect(SLASH_UI['zh-CN'].descriptions['/model']).toBe('切换模型');
    for (const command of SLASH_COMMANDS) {
      expect(SLASH_UI.en.descriptions[command], `${command} English description`).toBeTruthy();
      expect(SLASH_UI['zh-CN'].descriptions[command], `${command} Chinese description`).toBeTruthy();
    }
    expect(MODEL_UI.en.noAvailable).toContain('providerKeys');
    expect(REPORT_UI['zh-CN'].status.context('1', '100', 1)).toContain('tokens');
    expect(REPL_UI.en.permissions.modeDescription('auto')).toBe('safe actions proceed automatically');
    expect(REPL_UI['zh-CN'].permissions.modeDescription('auto')).toBe('安全操作自动执行');
  });

  it('localizes the /clear confirmation notice', () => {
    expect(REPL_UI.en.notices.contextCleared).toBe('Context cleared — new session, ready for input');
    expect(REPL_UI['zh-CN'].notices.contextCleared).toBe('上下文已清空 — 新会话已就绪，可继续输入');
    expect(REPL_UI.en.compact.none).toContain('Nothing to compact');
    expect(REPL_UI['zh-CN'].compact.none).toContain('无需压缩');
    expect(REPL_UI.en.agents.cannotDecompose).toContain('Task cannot be decomposed');
    expect(REPL_UI['zh-CN'].agents.cannotDecompose).toContain('任务无法拆解');
    expect(REPL_UI.en.toolsOverflow(0, 2)).toBe('2 background tasks running');
    expect(REPL_UI['zh-CN'].toolsOverflow(0, 2)).toBe('2 个后台任务 运行中');
  });

  it('localizes /agents non-decomposable guidance according to config.language', async () => {
    const base = {
      model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
      permissions: { mode: 'auto' as const, allow: [], deny: [] },
      skills: [],
      mcpServers: [],
    };
    expect(await runAgents('single task', { ...base, language: 'en' })).toContain('Task cannot be decomposed');
    expect(await runAgents('single task', { ...base, language: 'zh-CN' })).toContain('任务无法拆解');
  });

  it('localizes the /agents completion duration', () => {
    expect(REPL_UI.en.agents.completedSummary(2, 2, 87_000)).toBe('## 2/2 sub-tasks completed in 1m 27s\n\n');
    expect(REPL_UI['zh-CN'].agents.completedSummary(2, 2, 87_000)).toBe('## 2/2 个子任务已完成（耗时 1分27秒）\n\n');
  });
});

describe('localized durations', () => {
  it('shows only whole seconds before the first minute', () => {
    fc.assert(fc.property(fc.nat(59), fc.nat(999), (seconds, milliseconds) => {
      const durationMs = seconds * 1000 + milliseconds;
      expect(formatDuration(durationMs)).toBe(`${seconds}s`);
      expect(formatDuration(durationMs, 'zh-CN')).toBe(`${seconds}秒`);
    }));
    expect(formatDuration(59_999, 'en')).toBe('59s');
    expect(formatDuration(60_000, 'en')).toBe('1m 0s');
    expect(formatDuration(60_000, 'zh-CN')).toBe('1分0秒');
  });

  it('keeps the full minute count and the seconds within each minute', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1_440 }), fc.nat(59), fc.nat(999), (minutes, seconds, milliseconds) => {
      const durationMs = (minutes * 60 + seconds) * 1000 + milliseconds;
      expect(formatDuration(durationMs, 'en')).toBe(`${minutes}m ${seconds}s`);
      expect(formatDuration(durationMs, 'zh-CN')).toBe(`${minutes}分${seconds}秒`);
    }));
  });

  it('shows zero when the clock moves back past the start time', () => {
    fc.assert(fc.property(fc.integer({ min: -1_000_000, max: 0 }), (durationMs) => {
      expect(formatDuration(durationMs, 'en')).toBe('0s');
      expect(formatDuration(durationMs, 'zh-CN')).toBe('0秒');
    }));
  });
});
