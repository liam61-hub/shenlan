import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { globalConfigPath, type PreparedShellCommand } from '@shenlan/core';

interface ShellGrant {
  version: 1;
  id: string;
  kind: 'exact' | 'prefix';
  project: string;
  cwd: string;
  program: string;
  file: string;
  identity: string;
  argv: string[];
}

const ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const READ_ERROR = 'Saved Shell permissions could not be read or validated. Check /permissions.';
const IDENTITY_ERROR = 'The executable for a saved Shell permission changed. Review it in /permissions.';

function projectFolder(project: string, create = false): string | undefined {
  const configDirectory = dirname(globalConfigPath());
  const root = join(configDirectory, 'shell-grants');
  const folder = join(root, createHash('sha256').update(project).digest('hex'));
  for (const path of [configDirectory, root, folder]) {
    if (create) mkdirSync(path, { mode: 0o700, recursive: true });
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw new Error(READ_ERROR);
  }
  return folder;
}

function isGrant(value: unknown, project: string, id: string): value is ShellGrant {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return false;
  const grant = value as Record<string, unknown>;
  return grant.version === 1 && grant.id === id && grant.project === project
    && (grant.kind === 'exact' || grant.kind === 'prefix')
    && typeof grant.cwd === 'string' && isAbsolute(grant.cwd)
    && typeof grant.file === 'string' && isAbsolute(grant.file)
    && typeof grant.program === 'string' && !!grant.program
    && typeof grant.identity === 'string' && /^\d+:\d+:\d+:-?\d+:-?\d+$/u.test(grant.identity)
    && Array.isArray(grant.argv) && (grant.kind === 'exact' || grant.argv.length > 0)
    && grant.argv.every(arg => typeof arg === 'string' && !/[\x00-\x08\x0a-\x1f\x7f]/u.test(arg));
}

export function listShellGrants(workspace: string): { grants: ShellGrant[]; error?: string } {
  const grants: ShellGrant[] = [];
  let invalid = false;
  try {
    const project = realpathSync(workspace);
    const folder = projectFolder(project);
    if (!folder) return { grants };
    for (const filename of readdirSync(folder).sort()) {
      if (!filename.endsWith('.json')) continue;
      const id = filename.slice(0, -5);
      const path = join(folder, filename);
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (!entry) continue; // Another session may have revoked the grant.
        if (!ID.test(id) || !entry.isFile()) throw new Error(READ_ERROR);
        const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isGrant(value, project, id)) throw new Error(READ_ERROR);
        grants.push(value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') invalid = true;
      }
    }
  } catch {
    invalid = true;
  }
  return { grants, error: invalid ? READ_ERROR : undefined };
}

export function saveShellGrant(command: PreparedShellCommand, prefixLength?: number): ShellGrant {
  if (prefixLength !== undefined && (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > command.argv.length)) {
    throw new Error('Select at least one and at most all command arguments for the prefix.');
  }
  const folder = projectFolder(command.project, true);
  if (!folder) throw new Error(READ_ERROR);
  const { project, cwd, program, file, identity, argv } = command;
  const id = randomUUID();
  const grant: ShellGrant = {
    version: 1, id, kind: prefixLength === undefined ? 'exact' : 'prefix',
    project, cwd, program, file, identity, argv: [...argv].slice(0, prefixLength ?? argv.length),
  };
  const target = join(folder, id + '.json');
  const temporary = target + '.tmp';
  writeFileSync(temporary, JSON.stringify(grant) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  try {
    renameSync(temporary, target);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  return grant;
}

export function revokeShellGrant(workspace: string, id: string): boolean {
  if (!ID.test(id)) return false;
  const folder = projectFolder(realpathSync(workspace));
  if (!folder) return false;
  try {
    unlinkSync(join(folder, id + '.json'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function matchShellGrant(command: PreparedShellCommand): { grant?: ShellGrant; error?: string } {
  const { grants, error } = listShellGrants(command.project);
  if (error) return { error };
  let grant: ShellGrant | undefined;
  let changed = false;
  for (const candidate of grants) {
    if (candidate.cwd !== command.cwd || candidate.argv.length > command.argv.length
      || (candidate.kind === 'exact' && candidate.argv.length !== command.argv.length)
      || !candidate.argv.every((arg, index) => arg === command.argv[index])) continue;
    if (candidate.file !== command.file || candidate.identity !== command.identity) {
      if (candidate.program === command.program) changed = true;
      continue;
    }
    if (!grant || (grant.kind === 'prefix' && (candidate.kind === 'exact' || candidate.argv.length > grant.argv.length))) {
      grant = candidate;
    }
  }
  return grant ? { grant } : changed ? { error: IDENTITY_ERROR } : {};
}
