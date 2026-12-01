import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfigLanguage } from '../config.js';

describe('readConfigLanguage', () => {
  const originalConfigDir = process.env.SHENLAN_CONFIG_DIR;
  let temporaryRoot: string | undefined;

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
    else process.env.SHENLAN_CONFIG_DIR = originalConfigDir;
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
    temporaryRoot = undefined;
  });

  it('reads project over global language without creating missing config files', () => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'shenlan-config-language-'));
    const globalDir = join(temporaryRoot, 'global');
    const projectDir = join(temporaryRoot, 'project');
    const projectConfigDir = join(projectDir, '.shenlan');
    const globalConfig = join(globalDir, 'config.json');
    const projectConfig = join(projectConfigDir, 'config.json');
    process.env.SHENLAN_CONFIG_DIR = globalDir;

    expect(readConfigLanguage(projectDir)).toBe('en');
    expect(existsSync(globalDir)).toBe(false);
    expect(existsSync(projectConfigDir)).toBe(false);

    mkdirSync(globalDir, { recursive: true });
    writeFileSync(globalConfig, JSON.stringify({ language: 'zh-CN' }), 'utf-8');
    expect(readConfigLanguage(projectDir)).toBe('zh-CN');

    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(projectConfig, JSON.stringify({ language: '' }), 'utf-8');
    expect(readConfigLanguage(projectDir)).toBe('zh-CN');

    writeFileSync(projectConfig, JSON.stringify({ language: 'en' }), 'utf-8');
    expect(readConfigLanguage(projectDir)).toBe('en');
  });
});
