import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopedToolPermission } from '@shenlan/core';
import { permissionContext, permissionsCommand, rememberPermission, resetPermissionSession } from '../commands/permissions.js';

let project: string;
let configDir: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'shenlan-perm-project-'));
  configDir = mkdtempSync(join(tmpdir(), 'shenlan-perm-config-'));
  vi.stubEnv('SHENLAN_CONFIG_DIR', configDir);
  resetPermissionSession();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(project, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe('permissions management', async () => {
  it('adds, inspects and revokes a narrowly scoped rule', async () => {
    const id = (await rememberPermission('project', { kind: 'path', toolName: 'edit', path: join(project, 'src.ts') }, project)).id;
    const check = () => scopedToolPermission({ name: 'edit' }, { file_path: 'src.ts' }, project, permissionContext(project));
    expect(check()).toMatchObject({ effect: 'allow', ruleId: id });
    expect((await permissionsCommand(['inspect', id], project, 'en')).content).toContain('project allow path');
    expect((await permissionsCommand(['list', 'user'], project, 'en')).content).not.toContain(id);
    expect((await permissionsCommand(['revoke', id], project, 'en')).kind).toBe('success');
    expect(check()).toEqual({ status: 'no-match' });
  });

  it('rejects broad allows and accepts tool-wide deny or ask', async () => {
    for (const effect of ['allow', 'ask', 'deny'] as const) {
      const result = await permissionsCommand(['add', 'user', effect, 'tool', 'shell'], project, 'en');
      expect(result.kind).toBe(effect === 'allow' ? 'error' : 'success');
    }
    expect((await permissionsCommand([], project, 'en')).content).toContain('user deny tool "shell"');
  });

  it('keeps a session rule in memory and honors a reset through an existing context', async () => {
    const ctx = permissionContext(project);
    const id = (await rememberPermission('session', { kind: 'mcp', server: 'notes', toolName: 'update' }, project)).id;
    expect(scopedToolPermission({ name: 'mcp__notes__update', mcp: { server: 'notes', toolName: 'update' } }, {}, project, ctx)).toMatchObject({ ruleId: id });
    resetPermissionSession();
    expect((await permissionsCommand(['list', 'session'], project, 'en')).content).not.toContain(id);
    expect(scopedToolPermission({ name: 'mcp__notes__update', mcp: { server: 'notes', toolName: 'update' } }, {}, project, ctx)).toEqual({ status: 'no-match' });
  });

  it('localizes list tags and usage header for zh-CN', async () => {
    const id = (await rememberPermission('session', { kind: 'tool', toolName: 'shell' }, project)).id;
    const zh = await permissionsCommand(['list', 'session'], project, 'zh-CN');
    expect(zh.content).toContain(`${id}  session`);
    expect(zh.content).toContain('[临时]');
    expect(zh.content).toContain('用法：');
  });
});
