import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { globalConfigPath } from './config.js';
import { FileConflictError, readFileSnapshot, writeFileAtomically, type FileSnapshot } from './atomic-file.js';
import {
  canonicalizePermissionPath,
  validatePermissionRule,
  type PermissionRule,
} from './permission-rules.js';

export type PermissionStoreError = 'invalid_store' | 'invalid_rule' | 'write_failed';
export interface PermissionRuleList {
  rules: PermissionRule[];
  error?: PermissionStoreError;
}

interface StoredPermissionRules {
  version: 1;
  rules: PermissionRule[];
}

type PersistedPermissionRule = PermissionRule & { scope: 'user' | 'project' };

interface StoreLocation {
  file: string;
  project?: string;
}

const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_RULES = 2000;
const RULE_ID = /^[A-Za-z0-9._-]{1,128}$/u;

export class PermissionStoreException extends Error {
  constructor(readonly code: PermissionStoreError, message: string) {
    super(message);
    this.name = 'PermissionStoreException';
  }
}

function fail(code: PermissionStoreError): never {
  const messages: Record<PermissionStoreError, string> = {
    invalid_store: 'Saved permission rules could not be read or validated.',
    invalid_rule: 'The permission rule or scope is invalid.',
    write_failed: 'The permission rule store could not be updated.',
  };
  throw new PermissionStoreException(code, messages[code]);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function canonicalProjectPath(project: unknown): string | undefined {
  if (typeof project !== 'string') return;
  const canonical = canonicalizePermissionPath(project);
  if (!canonical) return;
  try {
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return;
  }
}

function storeBaseDirectory(): string {
  return dirname(globalConfigPath());
}

function inspectDirectory(directory: string, create: boolean, privateDirectory = true): boolean {
  let entry;
  try {
    entry = lstatSync(directory);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') fail('invalid_store');
    if (!create) return false;
    try {
      mkdirSync(directory, { mode: 0o700 });
      entry = lstatSync(directory);
    } catch (createError) {
      if (!isNodeError(createError) || createError.code !== 'EEXIST') fail('write_failed');
      try {
        entry = lstatSync(directory);
      } catch {
        fail('write_failed');
      }
    }
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail('invalid_store');
  const disallowedMode = privateDirectory ? 0o077 : 0o022;
  if (process.platform !== 'win32' && (entry.mode & disallowedMode) !== 0) fail('invalid_store');
  return true;
}

function locationFor(scope: 'user' | 'project', project?: string, create = false): StoreLocation | undefined {
  if (scope === 'user' && project !== undefined) fail('invalid_rule');
  const canonicalProject = scope === 'project' ? canonicalProjectPath(project) : undefined;
  if (scope === 'project' && !canonicalProject) fail('invalid_rule');
  const base = storeBaseDirectory();
  if (!inspectDirectory(base, create, false)) return;
  const root = join(base, 'permission-rules');
  if (!inspectDirectory(root, create)) return;

  if (scope === 'user') return { file: join(root, 'user.json') };
  const projectsDirectory = join(root, 'projects');
  if (!inspectDirectory(projectsDirectory, create)) return;
  const projectDirectory = join(projectsDirectory, createHash('sha256').update(canonicalProject!).digest('hex'));
  if (!inspectDirectory(projectDirectory, create)) return;
  return { file: join(projectDirectory, 'rules.json'), project: canonicalProject };
}

function inspectStoreFile(file: string): boolean {
  let entry;
  try {
    entry = lstatSync(file);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return false;
    fail('invalid_store');
  }
  if (!entry.isFile() || entry.isSymbolicLink()) fail('invalid_store');
  if (process.platform !== 'win32' && (entry.mode & 0o077) !== 0) fail('invalid_store');
  if (entry.size > MAX_STORE_BYTES) fail('invalid_store');
  return true;
}

function normalizeRule(input: unknown): PersistedPermissionRule {
  if (!validatePermissionRule(input) || input.scope === 'session') fail('invalid_rule');
  const project = input.scope === 'project' ? canonicalProjectPath(input.project) : undefined;
  if (input.scope === 'project' && !project) fail('invalid_rule');
  let matcher: PermissionRule['matcher'];
  if (input.matcher.kind === 'path') {
    const path = canonicalizePermissionPath(input.matcher.path);
    if (!path) fail('invalid_rule');
    matcher = { ...input.matcher, path };
  } else if (input.matcher.kind === 'shell-exact' || input.matcher.kind === 'shell-prefix') {
    const cwd = canonicalizePermissionPath(input.matcher.cwd);
    const executable = canonicalizePermissionPath(input.matcher.executable);
    if (!cwd || !executable) fail('invalid_rule');
    matcher = {
      ...input.matcher, cwd, executable,
      ...(input.matcher.kind === 'shell-exact' ? { argv: [...input.matcher.argv] } : { argvPrefix: [...input.matcher.argvPrefix] }),
    };
  } else {
    matcher = { ...input.matcher };
  }
  return {
    id: input.id,
    effect: input.effect,
    scope: input.scope,
    ...(project ? { project } : {}),
    matcher,
    createdAt: input.createdAt,
  };
}

function parseStoreContents(
  content: string,
  scope: 'user' | 'project',
  project?: string,
): PermissionRule[] {
  if (Buffer.byteLength(content, 'utf8') > MAX_STORE_BYTES) fail('invalid_store');
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    fail('invalid_store');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('invalid_store');
  const store = value as Record<string, unknown>;
  if (Object.keys(store).some(key => key !== 'version' && key !== 'rules')
    || store.version !== 1 || !Array.isArray(store.rules) || store.rules.length > MAX_RULES) fail('invalid_store');

  const rules: PermissionRule[] = [];
  for (const candidate of store.rules) {
    if (!validatePermissionRule(candidate) || candidate.scope !== scope) fail('invalid_store');
    if (scope === 'project' && candidate.project !== project) fail('invalid_store');
    rules.push(candidate);
  }
  const ids = new Set(rules.map(rule => rule.id));
  if (ids.size !== rules.length) fail('invalid_store');
  return rules.sort((left, right) => left.id.localeCompare(right.id));
}

function readRulesFromSnapshot(
  snapshot: FileSnapshot,
  scope: 'user' | 'project',
  project?: string,
): PermissionRule[] {
  return snapshot.exists ? parseStoreContents(snapshot.content, scope, project) : [];
}

function readStore(
  location: StoreLocation,
  scope: 'user' | 'project',
): { rules: PermissionRule[]; snapshot: FileSnapshot } {
  const exists = inspectStoreFile(location.file);
  const snapshot = exists
    ? { exists: true as const, content: readFileSync(location.file, 'utf8') }
    : { exists: false as const };
  return { rules: readRulesFromSnapshot(snapshot, scope, location.project), snapshot };
}

function list(scope: 'user' | 'project', project?: string): PermissionRuleList {
  try {
    const location = locationFor(scope, project);
    if (!location) return { rules: [] };
    return { rules: readStore(location, scope).rules };
  } catch (error) {
    const code = error instanceof PermissionStoreException ? error.code : 'invalid_store';
    return { rules: [], error: code };
  }
}

export function listPermissionRules(scope: 'user' | 'project', project?: string): PermissionRuleList {
  return list(scope, project);
}

async function updateStore<T>(
  scope: 'user' | 'project',
  project: string | undefined,
  update: (rules: PermissionRule[]) => { rules: PermissionRule[]; result: T; changed: boolean },
): Promise<T> {
  const location = locationFor(scope, project, true);
  if (!location) fail('write_failed');

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const current = readStore(location, scope);
      const next = update(current.rules);
      if (!next.changed) return next.result;
      if (next.rules.length > MAX_RULES) fail('invalid_rule');
      const contents: StoredPermissionRules = { version: 1, rules: next.rules };
      const content = `${JSON.stringify(contents, null, 2)}\n`;
      await writeFileAtomically(location.file, content, current.snapshot, { mode: 0o600 });
      return next.result;
    } catch (error) {
      if (error instanceof FileConflictError && attempt < 3) continue;
      if (error instanceof PermissionStoreException) throw error;
      fail('write_failed');
    }
  }
  return fail('write_failed');
}

export async function savePermissionRule(rule: PermissionRule): Promise<PermissionRule> {
  const normalized = normalizeRule(rule);
  if (!RULE_ID.test(normalized.id)) fail('invalid_rule');
  return updateStore(normalized.scope, normalized.project, rules => {
    if (rules.some(existing => existing.id === normalized.id)) fail('invalid_rule');
    return { rules: [...rules, normalized], result: normalized, changed: true };
  });
}

export async function revokePermissionRule(
  id: string,
  scope: 'user' | 'project',
  project?: string,
): Promise<boolean> {
  if (!RULE_ID.test(id)) return false;
  if (scope === 'project' && !canonicalProjectPath(project)) fail('invalid_rule');
  if (scope === 'user' && project !== undefined) fail('invalid_rule');
  return updateStore(scope, project, rules => {
    const next = rules.filter(rule => rule.id !== id);
    return { rules: next, result: next.length !== rules.length, changed: next.length !== rules.length };
  });
}
