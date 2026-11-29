import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareShellCommand } from '@shenlan/core';
import { listShellGrants, matchShellGrant, revokeShellGrant, saveShellGrant } from '../shell-grants.js';

let root: string;
let project: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'shenlan-grants-')));
  project = join(root, 'project');
  mkdirSync(join(project, 'subdir'), { recursive: true });
  mkdirSync(join(root, 'other-project'));
  vi.stubEnv('SHENLAN_CONFIG_DIR', join(root, 'config'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const command = (args: string, cwd?: string, workspace = project) => {
  const prepared = prepareShellCommand({ command: 'node ' + args, cwd }, workspace);
  expect(prepared).toBeDefined();
  return prepared!;
};

describe('project Shell grants', () => {
  it('persists exact argv and treats quoting and spaces inside an argument separately', () => {
    const approval = command('--version "two words"');
    const grant = saveShellGrant(approval);
    expect(listShellGrants(project).grants).toEqual([grant]);
    expect(matchShellGrant(command('--version  "two words"')).grant?.id).toBe(grant.id);
    expect(matchShellGrant(command('--version two words')).grant).toBeUndefined();
    expect(matchShellGrant(command('--version "two words" extra')).grant).toBeUndefined();
  });

  it('matches exactly the selected prefix and keeps scope bound to project and cwd', () => {
    const approval = command('run test --flag', 'subdir');
    const grant = saveShellGrant(approval, 2);
    expect(grant.argv).toEqual(['run', 'test']);
    expect(matchShellGrant(command('run test --other more', './subdir')).grant?.id).toBe(grant.id);
    for (const args of ['run tests', 'run --other', 'run']) {
      expect(matchShellGrant(command(args, 'subdir')).grant).toBeUndefined();
    }
    expect(matchShellGrant(command('run test')).grant).toBeUndefined();
    expect(matchShellGrant(command('run test', join(project, 'subdir'), join(root, 'other-project'))).grant).toBeUndefined();
    expect(() => saveShellGrant(approval, 0)).toThrow();
  });

  it('stops matching immediately after revocation', () => {
    const approval = command('--version');
    const grant = saveShellGrant(approval);
    expect(revokeShellGrant(join(root, 'other-project'), grant.id)).toBe(false);
    expect(revokeShellGrant(project, grant.id)).toBe(true);
    expect(matchShellGrant(approval).grant).toBeUndefined();
  });

  it('finds a project grant when launched from the same tool working directory', () => {
    const fromRoot = command('--version', 'subdir');
    const grant = saveShellGrant(fromRoot);
    const fromSubdirectory = prepareShellCommand({ command: 'node --version' }, join(project, 'subdir'), project)!;
    expect(matchShellGrant(fromSubdirectory).grant?.id).toBe(grant.id);
  });

  it('reports a store failure and returns no match', () => {
    const approval = command('--version');
    saveShellGrant(approval);
    const broken = join(root, 'broken-config');
    writeFileSync(broken, 'not a directory');
    vi.stubEnv('SHENLAN_CONFIG_DIR', broken);
    expect(matchShellGrant(approval)).toMatchObject({ error: expect.any(String) });
  });

  it('requires a new decision after the approved executable changes', () => {
    const name = process.platform === 'win32' ? 'fixture.exe' : 'fixture';
    const executable = join(project, name);
    copyFileSync(process.execPath, executable);
    const args = { command: './' + name + ' --version' };
    const approved = prepareShellCommand(args, project)!;
    expect(approved).toBeDefined();
    saveShellGrant(approved);
    const changedTime = new Date('2020-01-01T00:00:00Z');
    utimesSync(executable, changedTime, changedTime);
    const changed = prepareShellCommand(args, project)!;
    expect(matchShellGrant(changed)).toEqual({ error: expect.stringContaining('executable') });
  });
});
