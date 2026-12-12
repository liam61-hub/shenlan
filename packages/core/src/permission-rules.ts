import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { expandHome } from './tools/paths.js';

export type PermissionEffect = 'allow' | 'ask' | 'deny';
export type PermissionScope = 'session' | 'project' | 'user';

export type PermissionMatcher =
  | { kind: 'tool'; toolName: string }
  | { kind: 'path'; toolName: 'write' | 'edit'; path: string }
  | { kind: 'shell-exact'; cwd: string; executable: string; identity: string; argv: string[] }
  | { kind: 'shell-prefix'; cwd: string; executable: string; identity: string; argvPrefix: string[] }
  | { kind: 'mcp'; server: string; toolName: string };

export interface PermissionRule {
  id: string;
  effect: PermissionEffect;
  scope: PermissionScope;
  project?: string;
  sessionId?: string;
  matcher: PermissionMatcher;
  createdAt: string;
}

export interface PermissionRequest {
  toolName: string;
  args: Record<string, unknown>;
  project: string;
  cwd: string;
  sessionId?: string;
  executable?: { file: string; identity: string; argv: string[] };
  mcp?: { server: string; toolName: string };
}

export type PermissionEvaluation =
  | { status: 'matched'; effect: PermissionEffect; ruleId: string }
  | { status: 'no-match' }
  | { status: 'error'; error: 'invalid_rule' };

const EFFECT_PRIORITY: Record<PermissionEffect, number> = { allow: 1, ask: 2, deny: 3 };
const SCOPE_PRIORITY: Record<PermissionScope, number> = { user: 1, project: 2, session: 3 };

/** Resolve existing symlinks while also supporting paths whose final component is not created yet. */
export function canonicalizePermissionPath(value: string, base?: string): string | undefined {
  if (!isSafeString(value, 4096)) return;
  const candidate = resolve(base ?? process.cwd(), value);
  const missingParts: string[] = [];
  let current = candidate;

  while (true) {
    try {
      return resolve(realpathSync.native(current), ...missingParts);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') return;
      try {
        // A dangling symlink is not a safe lexical path fallback.
        lstatSync(current);
        return;
      } catch (statError) {
        if (!isNodeError(statError) || statError.code !== 'ENOENT') return;
      }
      const parent = dirname(current);
      if (parent === current) return;
      missingParts.unshift(basename(current));
      current = parent;
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function isSafeString(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isStringArray(value: unknown, allowEmpty: boolean): value is string[] {
  return Array.isArray(value) && (allowEmpty || value.length > 0)
    && value.every(item => isSafeString(item, 4096));
}

function isSafeCommandArgv(value: unknown, allowEmpty: boolean): value is string[] {
  if (!isStringArray(value, allowEmpty)) return false;
  const credentialOption = /^--?(?:api[-_]?key|access[-_]?token|token|password|passwd|secret|authorization)(?:=|$)/iu;
  const credentialValue = /(?:\bbearer\s+\S+|\bsk-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b)/iu;
  return value.every((argument, index) => !credentialOption.test(argument)
    && !credentialValue.test(argument)
    && !(index > 0 && credentialOption.test(value[index - 1]!)));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function isValidAbsolutePath(value: unknown): value is string {
  return isSafeString(value, 4096) && isAbsolute(value);
}

function isValidMatcher(matcher: unknown): matcher is PermissionMatcher {
  if (!isPlainRecord(matcher) || !isSafeString(matcher.kind)) return false;
  switch (matcher.kind) {
    case 'tool':
      return hasOnlyKeys(matcher, ['kind', 'toolName']) && isSafeString(matcher.toolName);
    case 'path':
      return hasOnlyKeys(matcher, ['kind', 'toolName', 'path'])
        && (matcher.toolName === 'write' || matcher.toolName === 'edit')
        && isValidAbsolutePath(matcher.path);
    case 'shell-exact':
      return hasOnlyKeys(matcher, ['kind', 'cwd', 'executable', 'identity', 'argv'])
        && isValidAbsolutePath(matcher.cwd)
        && isValidAbsolutePath(matcher.executable)
        && isSafeString(matcher.identity, 1024) && isSafeCommandArgv(matcher.argv, true);
    case 'shell-prefix':
      return hasOnlyKeys(matcher, ['kind', 'cwd', 'executable', 'identity', 'argvPrefix'])
        && isValidAbsolutePath(matcher.cwd)
        && isValidAbsolutePath(matcher.executable)
        && isSafeString(matcher.identity, 1024) && isSafeCommandArgv(matcher.argvPrefix, false);
    case 'mcp':
      return hasOnlyKeys(matcher, ['kind', 'server', 'toolName'])
        && isSafeString(matcher.server) && isSafeString(matcher.toolName);
    default:
      return false;
  }
}

export function validatePermissionRule(rule: unknown): rule is PermissionRule {
  if (!isPlainRecord(rule)
    || !hasOnlyKeys(rule, ['id', 'effect', 'scope', 'project', 'sessionId', 'matcher', 'createdAt'])
    || !isSafeString(rule.id, 128)
    || !/^[A-Za-z0-9._-]+$/u.test(rule.id)
    || (rule.effect !== 'allow' && rule.effect !== 'ask' && rule.effect !== 'deny')
    || (rule.scope !== 'session' && rule.scope !== 'project' && rule.scope !== 'user')
    || !isValidMatcher(rule.matcher)
    || typeof rule.createdAt !== 'string'
    || !Number.isFinite(Date.parse(rule.createdAt))) return false;

  if (rule.scope === 'project') {
    return isValidAbsolutePath(rule.project)
      && rule.sessionId === undefined;
  }
  if (rule.scope === 'session') {
    return isSafeString(rule.sessionId, 256)
      && (rule.project === undefined || isValidAbsolutePath(rule.project));
  }
  return rule.project === undefined && rule.sessionId === undefined;
}

function canonicalArgPath(request: PermissionRequest): string | undefined {
  const rawPath = request.args.file_path ?? request.args.path;
  return typeof rawPath === 'string' ? canonicalizePermissionPath(expandHome(rawPath), request.cwd) : undefined;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function matchesMatcher(request: PermissionRequest, matcher: PermissionMatcher, canonicalCwd: string): boolean {
  switch (matcher.kind) {
    case 'tool':
      return request.toolName === matcher.toolName;
    case 'path': {
      if (request.toolName !== matcher.toolName) return false;
      // The rule already records the canonical path selected when it was created.
      return canonicalArgPath(request) === matcher.path;
    }
    case 'shell-exact':
    case 'shell-prefix': {
      if (request.toolName !== 'shell' || !request.executable) return false;
      const executable = canonicalizePermissionPath(request.executable.file);
      const ruleExecutable = canonicalizePermissionPath(matcher.executable);
      const ruleCwd = canonicalizePermissionPath(matcher.cwd);
      if (!executable || !ruleExecutable || !ruleCwd || canonicalCwd !== ruleCwd
        || executable !== ruleExecutable || request.executable.identity !== matcher.identity) return false;
      return matcher.kind === 'shell-exact'
        ? sameStrings(request.executable.argv, matcher.argv)
        : matcher.argvPrefix.every((value, index) => request.executable!.argv[index] === value);
    }
    case 'mcp':
      return request.mcp?.server === matcher.server && request.mcp.toolName === matcher.toolName;
  }
}

function matcherPriority(matcher: PermissionMatcher): number {
  switch (matcher.kind) {
    case 'shell-exact': return 5;
    case 'path':
    case 'mcp': return 4;
    case 'shell-prefix': return 3;
    case 'tool': return 1;
  }
}

/** Evaluate validated rules. Any malformed input fails closed with a typed error. */
export function evaluatePermissionRules(
  request: PermissionRequest,
  rules: readonly PermissionRule[],
): PermissionEvaluation {
  if (!isPlainRecord(request) || !isSafeString(request.toolName) || !isPlainRecord(request.args)
    || typeof request.project !== 'string' || !isAbsolute(request.project)
    || typeof request.cwd !== 'string' || !isAbsolute(request.cwd)
    || !Array.isArray(rules)) return { status: 'error', error: 'invalid_rule' };

  if ((request.sessionId !== undefined && !isSafeString(request.sessionId, 256))
    || (request.executable !== undefined && (!isPlainRecord(request.executable)
      || !hasOnlyKeys(request.executable, ['file', 'identity', 'argv'])
      || typeof request.executable.file !== 'string' || !isAbsolute(request.executable.file)
      || canonicalizePermissionPath(request.executable.file) === undefined
      || !isSafeString(request.executable.identity, 1024)
      || !isStringArray(request.executable.argv, true)))
    || (request.mcp !== undefined && (!isPlainRecord(request.mcp)
      || !hasOnlyKeys(request.mcp, ['server', 'toolName'])
      || !isSafeString(request.mcp.server) || !isSafeString(request.mcp.toolName)))) {
    return { status: 'error', error: 'invalid_rule' };
  }
  const project = canonicalizePermissionPath(request.project);
  const cwd = canonicalizePermissionPath(request.cwd);
  if (!project || !cwd) return { status: 'error', error: 'invalid_rule' };

  const matches: PermissionRule[] = [];
  for (const rule of rules) {
    if (!validatePermissionRule(rule)) return { status: 'error', error: 'invalid_rule' };
    if (rule.scope === 'project' && canonicalizePermissionPath(rule.project!) !== project) continue;
    if (rule.scope === 'session') {
      if (request.sessionId !== rule.sessionId) continue;
      if (rule.project !== undefined && canonicalizePermissionPath(rule.project) !== project) continue;
    }
    if (matchesMatcher(request, rule.matcher, cwd)) matches.push(rule);
  }

  matches.sort((left, right) =>
    EFFECT_PRIORITY[right.effect] - EFFECT_PRIORITY[left.effect]
    || matcherPriority(right.matcher) - matcherPriority(left.matcher)
    || SCOPE_PRIORITY[right.scope] - SCOPE_PRIORITY[left.scope]
    || left.id.localeCompare(right.id),
  );
  const selected = matches[0];
  return selected
    ? { status: 'matched', effect: selected.effect, ruleId: selected.id }
    : { status: 'no-match' };
}
