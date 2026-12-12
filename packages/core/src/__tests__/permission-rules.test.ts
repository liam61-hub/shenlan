import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluatePermissionRules, validatePermissionRule, type PermissionRequest, type PermissionRule } from '../permission-rules.js';

let projectRoot: string;

beforeEach(() => {
  projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'shenlan-permission-rules-')));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    toolName: 'shell',
    args: { command: 'git status --short' },
    project: projectRoot,
    cwd: projectRoot,
    ...overrides,
  };
}

function rule(
  id: string,
  effect: PermissionRule['effect'],
  matcher: PermissionRule['matcher'] = { kind: 'tool', toolName: 'shell' },
  scope: PermissionRule['scope'] = 'project',
  overrides: Partial<PermissionRule> = {},
): PermissionRule {
  return {
    id,
    effect,
    scope,
    ...(scope === 'project' ? { project: projectRoot } : {}),
    ...(scope === 'session' ? { sessionId: 'session-1' } : {}),
    matcher,
    createdAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('evaluatePermissionRules', () => {
  it('prefers deny, then ask, then allow among matching rules', () => {
    expect(evaluatePermissionRules(request(), [
      rule('z-allow', 'allow'),
      rule('m-ask', 'ask'),
      rule('a-deny', 'deny'),
    ])).toEqual({ status: 'matched', effect: 'deny', ruleId: 'a-deny' });
  });

  it('uses a stable rule id when matching rules have the same effect and specificity', () => {
    expect(evaluatePermissionRules(request(), [rule('z-rule', 'allow'), rule('a-rule', 'allow')]))
      .toEqual({ status: 'matched', effect: 'allow', ruleId: 'a-rule' });
  });

  it('does not apply project rules to a different canonical project', () => {
    expect(evaluatePermissionRules(request({ project: join(projectRoot, 'nested', '..', 'other') }), [rule('project-allow', 'allow')]))
      .toEqual({ status: 'no-match' });
  });

  it('matches a path rule after resolving a symlink to the canonical target', ({ skip }) => {
    const sourceDir = join(projectRoot, 'source');
    const aliasDir = join(projectRoot, 'alias');
    mkdirSync(sourceDir);
    writeFileSync(join(sourceDir, 'file.ts'), 'content');
    try {
      symlinkSync(sourceDir, aliasDir, 'dir');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        skip('This Windows environment does not permit creating symlinks');
      }
      throw error;
    }

    const pathRule = rule('path-allow', 'allow', { kind: 'path', toolName: 'write', path: join(sourceDir, 'file.ts') });
    expect(evaluatePermissionRules(request({
      toolName: 'write',
      args: { path: join(aliasDir, 'file.ts') },
    }), [pathRule])).toEqual({ status: 'matched', effect: 'allow', ruleId: 'path-allow' });
  });

  it.each(['allow', 'ask', 'deny'] as const)('keeps a %s rule tied to its canonical path', effect => {
    const approvedDir = join(projectRoot, 'approved');
    const otherDir = join(projectRoot, 'other');
    mkdirSync(approvedDir);
    mkdirSync(otherDir);
    const approvedFile = join(approvedDir, 'file.ts');
    const otherFile = join(otherDir, 'file.ts');
    writeFileSync(approvedFile, 'original');
    writeFileSync(otherFile, 'other');

    const pathRule = rule('path-rule', effect, { kind: 'path', toolName: 'write', path: approvedFile });
    const approvedRequest = request({ toolName: 'write', args: { file_path: approvedFile } });
    const otherRequest = request({ toolName: 'write', args: { file_path: otherFile } });
    expect(evaluatePermissionRules(approvedRequest, [pathRule]))
      .toEqual({ status: 'matched', effect, ruleId: pathRule.id });

    rmSync(approvedDir, { recursive: true });
    symlinkSync(otherDir, approvedDir, 'junction');

    expect(evaluatePermissionRules(approvedRequest, [pathRule])).toEqual({ status: 'no-match' });
    expect(evaluatePermissionRules(otherRequest, [pathRule])).toEqual({ status: 'no-match' });
  });

  it('matches shell exact and prefix rules using prepared executable identity and argv', () => {
    const executable = { file: '/usr/bin/git', identity: 'dev:ino:size:mtime:ctime', argv: ['status', '--short'] };
    const exact = rule('shell-exact', 'allow', {
      kind: 'shell-exact', cwd: projectRoot, executable: executable.file,
      identity: executable.identity, argv: ['status', '--short'],
    });
    const prefix = rule('shell-prefix', 'allow', {
      kind: 'shell-prefix', cwd: projectRoot, executable: executable.file,
      identity: executable.identity, argvPrefix: ['status'],
    });

    expect(evaluatePermissionRules(request({ executable }), [prefix, exact]))
      .toEqual({ status: 'matched', effect: 'allow', ruleId: 'shell-exact' });
    expect(evaluatePermissionRules(request({ executable: { ...executable, identity: 'changed' } }), [exact]))
      .toEqual({ status: 'no-match' });
    expect(evaluatePermissionRules(request({ executable: { ...executable, argv: ['status', '--porcelain'] } }), [exact]))
      .toEqual({ status: 'no-match' });
  });

  it('matches MCP rules by server and tool identity', () => {
    const mcpRule = rule('mcp-allow', 'allow', { kind: 'mcp', server: 'calendar', toolName: 'create_event' });
    expect(evaluatePermissionRules(request({
      toolName: 'mcp__calendar__create_event',
      mcp: { server: 'calendar', toolName: 'create_event' },
    }), [mcpRule])).toEqual({ status: 'matched', effect: 'allow', ruleId: 'mcp-allow' });
    expect(evaluatePermissionRules(request({
      toolName: 'mcp__mail__create_event',
      mcp: { server: 'mail', toolName: 'create_event' },
    }), [mcpRule])).toEqual({ status: 'no-match' });
  });

  it('limits session rules to the matching session id', () => {
    const sessionRule = rule('session-allow', 'allow', undefined, 'session');
    expect(evaluatePermissionRules(request({ sessionId: 'session-1' }), [sessionRule]))
      .toEqual({ status: 'matched', effect: 'allow', ruleId: 'session-allow' });
    expect(evaluatePermissionRules(request({ sessionId: 'session-2' }), [sessionRule]))
      .toEqual({ status: 'no-match' });
  });

  it('rejects shell rules that would persist credential options or token values', () => {
    const unsafe = rule('unsafe-shell', 'allow', {
      kind: 'shell-exact', cwd: projectRoot, executable: '/usr/bin/curl', identity: 'identity',
      argv: ['-H', ['Authorization: Bearer ', 'x'.repeat(20)].join('')],
    });
    expect(validatePermissionRule(unsafe)).toBe(false);
    expect(validatePermissionRule({
      ...unsafe, matcher: { ...unsafe.matcher, argv: ['--api-key', ['sk', 'a'.repeat(20)].join('-')] },
    })).toBe(false);
  });

  it('returns a typed error instead of ignoring an invalid rule', () => {
    const invalidRule = rule('bad-rule', 'allow', undefined, 'project', { project: undefined });
    expect(evaluatePermissionRules(request(), [invalidRule]))
      .toEqual({ status: 'error', error: 'invalid_rule' });
  });
});
