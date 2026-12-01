import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatSkillList, runSkillsCommand, skillSourceLabel, sortSkills } from '../skills.js';
import type { SkillEntry } from '@shenlan/core';

function entry(partial: Partial<SkillEntry> & Pick<SkillEntry, 'name' | 'source'>): SkillEntry {
  return {
    description: `${partial.name} desc`,
    path: `/skills/${partial.name}/SKILL.md`,
    dir: `/skills/${partial.name}`,
    ...partial,
  };
}

it('reports an invalid installation source as a GitHub URL error', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await runSkillsCommand(['install', 'https://example.com/owner/skill'], 'en')).toBe(2);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('GitHub repository URL'));
  } finally {
    stderr.mockRestore();
  }
});

it('keeps skills --json output independent of the selected UI language', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shenlan-skills-json-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv('SHENLAN_CONFIG_DIR', join(root, 'global'));
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runSkillsCommand(['list', '--json'], 'en')).toBe(0);
    const english = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(await runSkillsCommand(['list', '--json'], 'zh-CN')).toBe(0);
    const chinese = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(chinese).toEqual(english);
  } finally {
    logSpy.mockRestore();
    cwdSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses configured language for standalone install errors', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await runSkillsCommand(['install', 'https://example.com/owner/skill'], 'zh-CN')).toBe(2);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('skills install：'));
  } finally {
    stderr.mockRestore();
  }
});

describe('skills 列表展示（锁标识 + 双语来源标签 + 排序）', () => {
  it('来源标签：中文（内置 🔒 / 用户级 / 项目级）与英文（Built-in 🔒 / Global / Project）', () => {
    expect(skillSourceLabel('builtin', 'zh-CN')).toBe('内置 🔒');
    expect(skillSourceLabel('global', 'zh-CN')).toBe('用户级');
    expect(skillSourceLabel('project', 'zh-CN')).toBe('项目级');
    expect(skillSourceLabel('builtin')).toBe('Built-in 🔒');
    expect(skillSourceLabel('global')).toBe('Global');
    expect(skillSourceLabel('project')).toBe('Project');
  });

  it('formatSkillList（zh-CN）：内置行首 🔒 + 中文来源标签', () => {
    const skills = [
      entry({ name: 'deploy-check', source: 'project' }),
      entry({ name: 'create-skill', source: 'builtin' }),
      entry({ name: 'weekly-report', source: 'global' }),
    ];
    const out = formatSkillList(skills, 'zh-CN');
    expect(out).toContain('🔒 create-skill — create-skill desc [内置 🔒]');
    expect(out).toContain('weekly-report — weekly-report desc [用户级]');
    expect(out).toContain('deploy-check — deploy-check desc [项目级]');
    expect(out).not.toContain('[builtin]');
    expect(out).not.toContain('[global]');
    expect(out).not.toContain('[project]');
  });

  it('formatSkillList（默认 en）：英文来源标签', () => {
    const skills = [
      entry({ name: 'deploy-check', source: 'project' }),
      entry({ name: 'create-skill', source: 'builtin' }),
    ];
    const out = formatSkillList(skills);
    expect(out).toContain('🔒 create-skill — create-skill desc [Built-in 🔒]');
    expect(out).toContain('deploy-check — deploy-check desc [Project]');
    expect(out).not.toContain('[项目级]');
  });

  it('排序：内置 → 用户级 → 项目级，同来源按名称', () => {
    const skills = [
      entry({ name: 'zeta', source: 'project' }),
      entry({ name: 'alpha', source: 'builtin' }),
      entry({ name: 'mid', source: 'global' }),
      entry({ name: 'beta', source: 'builtin' }),
    ];
    const sorted = sortSkills(skills).map(s => s.name);
    expect(sorted).toEqual(['alpha', 'beta', 'mid', 'zeta']);
    // formatSkillList 内部也排序
    const lines = formatSkillList(skills).split('\n').filter(l => l.startsWith('  🔒') || l.startsWith('  alpha') || l.startsWith('  beta'));
    expect(lines[0]).toContain('alpha');
    expect(lines[1]).toContain('beta');
  });

  it('空列表显示未安装提示（双语）', () => {
    expect(formatSkillList([], 'zh-CN')).toBe('  未安装 skills');
    expect(formatSkillList([])).toBe('  No skills installed');
  });
});
