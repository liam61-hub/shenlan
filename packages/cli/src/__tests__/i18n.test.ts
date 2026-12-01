import { describe, expect, it } from 'vitest';
import { formatHelp } from '../help.js';
import { LANGUAGE_CATALOGS, langOf, MODEL_UI, REPORT_UI, REPL_UI, SLASH_UI } from '../i18n.js';
import { SLASH_COMMANDS } from '../slash-commands.js';
import { MCP_COMMAND_UI, SKILLS_COMMAND_UI } from '../command-ui.js';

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
    expect(REPL_UI.en.permissions.modeDescription('default')).toBe('writes require confirmation');
    expect(REPL_UI['zh-CN'].permissions.modeDescription('default')).toBe('标准（写操作需确认）');
  });
});
