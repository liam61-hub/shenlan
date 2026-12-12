import { describe, it, expect } from 'vitest';
import { needsConfirmation, decidePermission, describePermissionMode } from '../permission.js';
import type { PermissionConfig } from '../config.js';

describe('needsConfirmation', () => {
  const baseCfg: PermissionConfig = { mode: 'auto', allow: [], deny: [] };

  it('read tool auto-allowed in Auto mode', () => {
    expect(needsConfirmation('read', baseCfg)).toBe(false);
  });

  it('search tool auto-allowed in Auto mode', () => {
    expect(needsConfirmation('search', baseCfg)).toBe(false);
  });

  it('write tool needs confirmation in Auto mode', () => {
    expect(needsConfirmation('write', baseCfg)).toBe(true);
  });

  it('shell tool needs confirmation in Auto mode', () => {
    expect(needsConfirmation('shell', baseCfg)).toBe(true);
  });

  it('requires confirmation for an edit without an Auto policy decision', () => {
    expect(needsConfirmation('edit', baseCfg)).toBe(true);
  });

  it('everything allowed in bypassPermissions mode', () => {
    const cfg: PermissionConfig = { mode: 'bypassPermissions', allow: [], deny: [] };
    expect(needsConfirmation('shell', cfg)).toBe(false);
    expect(needsConfirmation('write', cfg)).toBe(false);
  });

  it('explicit allow overrides mode', () => {
    const cfg: PermissionConfig = { mode: 'auto', allow: ['shell'], deny: [] };
    expect(needsConfirmation('shell', cfg)).toBe(false);
  });

  it('explicit deny overrides mode', () => {
    const cfg: PermissionConfig = { mode: 'bypassPermissions', allow: [], deny: ['write'] };
    expect(needsConfirmation('write', cfg)).toBe(true);
  });

  it('memory_save 自动允许，但显式 deny 仍然生效', () => {
    expect(needsConfirmation('memory_save', baseCfg)).toBe(false);
    expect(needsConfirmation('memory_save', { ...baseCfg, mode: 'bypassPermissions' })).toBe(false);
    expect(needsConfirmation('memory_save', { ...baseCfg, deny: ['memory_save'] })).toBe(true);
  });

  it('requires an explicit permission decision for unknown MCP tools in Auto', () => {
    expect(needsConfirmation('mcp__srv__unknown', baseCfg)).toBe(true);
    expect(needsConfirmation('mcp__srv__read', baseCfg, { readOnlyHint: true })).toBe(true);
    expect(needsConfirmation('mcp__srv__write', baseCfg, { readOnlyHint: false })).toBe(true);
    expect(needsConfirmation('mcp__srv__destroy', { ...baseCfg, mode: 'bypassPermissions' }, { destructiveHint: true })).toBe(true);
  });

  it('未知内置工具和恢复操作需要确认，已知只读工具自动执行', () => {
    expect(needsConfirmation('restore', baseCfg)).toBe(true);
    expect(needsConfirmation('unknown_tool', baseCfg)).toBe(true);
    expect(needsConfirmation('glob', baseCfg)).toBe(false);
  });
});

describe('decidePermission', () => {
  const baseCfg: PermissionConfig = { mode: 'auto', allow: [], deny: [] };

  it('returns an explicit three-way decision for the Auto mode', () => {
    expect(decidePermission('read', baseCfg)).toBe('allow');
    expect(decidePermission('write', baseCfg)).toBe('needs_confirmation');
  });

  it('deny overrides allow, mode, and memory auto-allow', () => {
    expect(decidePermission('write', {
      mode: 'bypassPermissions', allow: ['write'], deny: ['write'],
    })).toBe('deny');
    expect(decidePermission('memory_save', {
      ...baseCfg, deny: ['memory_save'],
    })).toBe('deny');
  });

  it('keeps destructive external tools in needs_confirmation even when allow-listed', () => {
    expect(decidePermission('mcp__srv__destroy', {
      ...baseCfg, allow: ['mcp__srv__destroy'],
    }, { destructiveHint: true })).toBe('needs_confirmation');
  });

  it('honors explicit trusted MCP controls for ordinary external tools', () => {
    const name = 'mcp__srv__read';
    expect(decidePermission(name, { ...baseCfg, allow: [name] }, { readOnlyHint: true })).toBe('allow');
    expect(decidePermission(name, { ...baseCfg, mode: 'bypassPermissions' })).toBe('allow');
    expect(decidePermission(name, { ...baseCfg, allow: [name], deny: [name] })).toBe('deny');
  });
});

describe('describePermissionMode', () => {
  it('returns correct labels', () => {
    expect(describePermissionMode('auto')).toBe('自动处理安全操作；不确定时请求确认');
    expect(describePermissionMode('bypassPermissions')).toBe('全部允许');
  });
});
