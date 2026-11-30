import { execFile } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSkillScanDirs, loadSkillContent, loadSkillIndex } from '@shenlan/core';
import { installSkill } from '../skill-install.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(),
}));

const url = 'https://github.com/fixture/demo.git';
const manifest = '---\r\nname: sample-skill\r\ndescription: Example\r\n---\r\nUse these instructions.\r\n';
let root: string;
let home: string;
let project: string;
let temp: string;
let config: string;

function mockClone(body?: string, error?: Error): void {
  const fake = (
    _file: string, argv: string[], _options: unknown,
    done: (error: Error | null, stdout?: string) => void,
  ) => {
    const checkout = argv.at(-1)!;
    mkdirSync(join(checkout, '.git'), { recursive: true });
    mkdirSync(join(checkout, 'references'));
    writeFileSync(join(checkout, 'references', 'example.md'), 'Reference');
    if (body !== undefined) writeFileSync(join(checkout, 'SKILL.md'), body);
    done(error ?? null, '');
  };
  vi.mocked(execFile).mockImplementation(fake as unknown as typeof execFile);
}

describe('installSkill', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'shenlan-install-test-'));
    home = join(root, 'home');
    project = join(root, 'project');
    temp = join(root, 'temp');
    config = join(root, 'alternate-config');
    for (const path of [home, project, temp, config]) mkdirSync(path);
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, temp);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('APPDATA', join(home, 'appdata'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    vi.stubEnv('SHENLAN_CONFIG_DIR', undefined);
    mockClone(manifest);
  });

  afterEach(() => {
    vi.mocked(execFile).mockReset();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['default', 'override', 'project'] as const)('installs and loads a skill in the %s scope', async scope => {
    if (scope === 'override') vi.stubEnv('SHENLAN_CONFIG_DIR', config);
    const parent = scope === 'project' ? join(project, '.shenlan') : scope === 'override' ? config : join(home, '.shenlan');
    const destination = join(parent, 'skills', 'demo');
    expect(await installSkill(url, project, scope === 'project', [])).toEqual({ name: 'sample-skill', destination });
    expect(readFileSync(join(destination, 'references', 'example.md'), 'utf-8')).toBe('Reference');
    expect(existsSync(join(destination, '.git'))).toBe(false);
    expect(existsSync(join(parent, 'config.json'))).toBe(false);
    const installed = loadSkillIndex(buildSkillScanDirs(project));
    expect(loadSkillContent('sample-skill', installed)).toContain('Use these instructions.');
    expect(readdirSync(temp)).toEqual([]);
  });

  it('rejects existing destinations before cloning and duplicate names before copying', async () => {
    vi.stubEnv('SHENLAN_CONFIG_DIR', config);
    const configPath = join(config, 'config.json');
    const originalConfig = '{"skills":[]}\n';
    writeFileSync(configPath, originalConfig);
    const { destination } = await installSkill(url, project, false, []);
    await expect(installSkill(url, project, false, [])).rejects.toThrow('already installed at the destination');
    expect(execFile).toHaveBeenCalledTimes(1);
    await expect(installSkill('https://github.com/fixture/other', project, false, []))
      .rejects.toThrow('A skill named "sample-skill" is already installed.');
    expect(readFileSync(join(destination, 'SKILL.md'), 'utf-8')).toBe(manifest);
    expect(readFileSync(configPath, 'utf-8')).toBe(originalConfig);
    expect(readdirSync(join(config, 'skills'))).toEqual(['demo']);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.each([
    { body: undefined, error: undefined, expected: 'regular SKILL.md' },
    { body: '---\r\nname: demo\r\n---\r\n  ', error: undefined, expected: 'non-empty Markdown body' },
    { body: manifest, error: new Error('Clone failed'), expected: 'Could not clone' },
  ])('cleans up after $expected', async ({ body, error, expected }) => {
    mockClone(body, error);
    await expect(installSkill(url, project, true, [])).rejects.toThrow(expected);
    expect(existsSync(join(project, '.shenlan'))).toBe(false);
    expect(readdirSync(temp)).toEqual([]);
  });
});
