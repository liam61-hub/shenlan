import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globalConfigPath } from '../config.js';
import { listPermissionRules, revokePermissionRule, savePermissionRule } from '../permission-store.js';
import { evaluatePermissionRules, type PermissionRule } from '../permission-rules.js';

let configDir: string;
let projectRoot: string;
let otherProjectRoot: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.SHENLAN_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), 'shenlan-permission-config-'));
  process.env.SHENLAN_CONFIG_DIR = configDir;
  projectRoot = mkdtempSync(join(tmpdir(), 'shenlan-permission-project-'));
  otherProjectRoot = mkdtempSync(join(tmpdir(), 'shenlan-other-project-'));
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
  else process.env.SHENLAN_CONFIG_DIR = previousConfigDir;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(otherProjectRoot, { recursive: true, force: true });
});

function projectRule(id: string, overrides: Partial<PermissionRule> = {}): PermissionRule {
  return {
    id,
    effect: 'allow',
    scope: 'project',
    project: projectRoot,
    matcher: { kind: 'tool', toolName: 'shell' },
    createdAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

function projectRuleFile(project = projectRoot): string {
  const digest = createHash('sha256').update(resolve(realpathSync.native(project))).digest('hex');
  return join(dirname(globalConfigPath()), 'permission-rules', 'projects', digest, 'rules.json');
}

function userRuleFile(): string {
  return join(dirname(globalConfigPath()), 'permission-rules', 'user.json');
}

describe('permission rule store', () => {
  it('round-trips project rules and revokes only the requested id', async () => {
    const first = await savePermissionRule(projectRule('project-rule-1'));
    const second = await savePermissionRule(projectRule('project-rule-2', { effect: 'ask' }));

    expect(listPermissionRules('project', projectRoot).rules).toEqual([first, second]);
    expect(await revokePermissionRule(first.id, 'project', projectRoot)).toBe(true);
    expect(listPermissionRules('project', projectRoot).rules).toEqual([second]);
    expect(await revokePermissionRule(first.id, 'project', projectRoot)).toBe(false);
  });

  it('reports malformed JSON instead of treating it as an empty store', () => {
    mkdirSync(dirname(userRuleFile()), { mode: 0o700 });
    writeFileSync(userRuleFile(), '{broken', 'utf8');

    expect(listPermissionRules('user')).toEqual({ rules: [], error: 'invalid_store' });
  });

  it('reports malformed rule records instead of returning a partial list', async () => {
    const saved = await savePermissionRule(projectRule('valid-rule'));
    const file = projectRuleFile();
    const store = JSON.parse(readFileSync(file, 'utf8')) as { version: number; rules: unknown[] };
    store.rules.push({ ...saved, effect: 'permit' });
    writeFileSync(file, JSON.stringify(store), { mode: 0o600 });

    expect(listPermissionRules('project', projectRoot)).toEqual({ rules: [], error: 'invalid_store' });
  });

  it('rejects unexpected persisted fields rather than returning unrecognized data', async () => {
    const saved = await savePermissionRule(projectRule('valid-rule'));
    const file = projectRuleFile();
    const store = JSON.parse(readFileSync(file, 'utf8')) as { version: number; rules: Record<string, unknown>[] };
    store.rules[0]!.rawPrompt = 'must not be stored';
    writeFileSync(file, JSON.stringify(store), { mode: 0o600 });

    expect(listPermissionRules('project', projectRoot)).toEqual({ rules: [], error: 'invalid_store' });
    expect(readFileSync(file, 'utf8')).toContain('must not be stored');
    expect(saved.id).toBe('valid-rule');
  });

  it('isolates project rules and user rules', async () => {
    const savedProjectRule = await savePermissionRule(projectRule('project-only'));
    const savedUserRule = await savePermissionRule({
      id: 'user-only', effect: 'deny', scope: 'user',
      matcher: { kind: 'tool', toolName: 'shell' }, createdAt: '2026-12-09T00:00:00.000Z',
    });

    expect(listPermissionRules('project', otherProjectRoot).rules)
      .not.toContainEqual(expect.objectContaining({ id: savedProjectRule.id }));
    expect(listPermissionRules('project', projectRoot).rules).toEqual([savedProjectRule]);
    expect(listPermissionRules('user').rules).toEqual([savedUserRule]);
    expect(await revokePermissionRule(savedProjectRule.id, 'project', otherProjectRoot)).toBe(false);
  });

  it('stores rule files and directories with owner-only permissions on POSIX', async () => {
    await savePermissionRule(projectRule('private-rule'));
    if (process.platform === 'win32') return;

    const storeDir = dirname(projectRuleFile());
    expect(statSync(join(dirname(globalConfigPath()), 'permission-rules')).mode & 0o077).toBe(0);
    expect(statSync(join(dirname(globalConfigPath()), 'permission-rules', 'projects')).mode & 0o077).toBe(0);
    expect(statSync(storeDir).mode & 0o077).toBe(0);
    expect(statSync(projectRuleFile()).mode & 0o077).toBe(0);
  });

  it('rejects symlinked store files', async ({ skip }) => {
    const outside = join(configDir, 'outside.json');
    writeFileSync(outside, JSON.stringify({ version: 1, rules: [] }), { mode: 0o600 });
    mkdirSync(dirname(userRuleFile()), { mode: 0o700 });
    try {
      symlinkSync(outside, userRuleFile());
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        skip('This Windows environment does not permit creating symlinks');
      }
      throw error;
    }

    expect(listPermissionRules('user').error).toBe('invalid_store');
  });

  it('rejects invalid scope arguments', async () => {
    expect(listPermissionRules('project').error).toBe('invalid_rule');
    await expect(savePermissionRule(projectRule('session-rule', { scope: 'session' })))
      .rejects.toMatchObject({ code: 'invalid_rule' });
  });

  it('keeps user rules readable and revocable when a saved path rule becomes a dangling symlink', async ({ skip }) => {
    const target = join(projectRoot, 'ephemeral.txt');
    writeFileSync(target, 'ok');

    const saved = await savePermissionRule({
      id: 'dangling-user-rule',
      effect: 'allow',
      scope: 'user',
      createdAt: '2026-12-09T00:00:00.000Z',
      matcher: { kind: 'path', toolName: 'write', path: target },
    });
    rmSync(target);
    try {
      symlinkSync(join(projectRoot, 'missing-target.txt'), target);
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        skip('This Windows environment does not permit creating symlinks');
      }
      throw error;
    }

    const listed = listPermissionRules('user');
    expect(listed).toEqual({ rules: [saved] });
    expect(evaluatePermissionRules({
      toolName: 'write', args: { file_path: target }, project: projectRoot, cwd: projectRoot,
    }, listed.rules)).toEqual({ status: 'no-match' });
    await expect(revokePermissionRule('dangling-user-rule', 'user')).resolves.toBe(true);
    expect(listPermissionRules('user').rules).toHaveLength(0);
  });
});
