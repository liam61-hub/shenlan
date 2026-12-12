import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { isWithinPath, realPathWithExistingAncestor } from '../security.js';

import { splitShellStages, splitShellWords } from './shell-words.js';

type Operands = (paths: string[], allowMissing?: boolean) => boolean;

function argumentsInWorkspace(workspace: string, cwd: string): Operands {
  return (paths, allowMissing = false) => paths.every(path => {
    // Disallow option-like operands, path traversal, and Windows drive-relative paths/streams.
    if (!path || path.startsWith('-') || path.split('/').includes('..') ||
        (process.platform === 'win32' && /:/u.test(path.replace(/^[a-z]:\//iu, '')))) return false;
    const absolute = resolve(cwd, path);
    if (!isWithinPath(workspace, absolute)) return false;
    if (!isWithinPath(workspace, realPathWithExistingAncestor(absolute))) return false;

    if (allowMissing && !lstatSync(absolute, { throwIfNoEntry: false })) return true;
    const stat = statSync(absolute);
    return stat.isFile() || stat.isDirectory();
  });
}

function simpleOptions(args: string[], long: RegExp, short: RegExp): string[] | undefined {
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const flag = args[index++]!;
    if (flag === '--') break;
    if (!long.test(flag) && !short.test(flag)) return;
  }
  return args.slice(index);
}

function searchArgs(name: 'rg' | 'grep', args: string[], operands: Operands, fromPipe = false): boolean {
  const rg = name === 'rg';
  // rg -L follows symbolic links. grep -L lists files without matches.
  const shortFlags = rg ? /^-[inFvwlcxHsS]+$/u : /^-[inFvwlLcxEHs]+$/u;
  let files = false;
  let patterns = 0;
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const flag = args[index++]!;
    if (flag === '--') break;
    if (rg && flag === '--files') {
      files = true;
      continue;
    }
    if (flag === '-e' || flag === '--regexp') {
      if (!args[index++]) return false;
      patterns++;
      continue;
    }
    if (rg && (flag === '-g' || flag === '--glob')) {
      if (!args[index++]) return false;
      continue;
    }
    if (rg && /^--glob=.+$/u.test(flag)) continue;
    if (flag === '-m' || flag === '-A' || flag === '-B' || flag === '-C') {
      if (!/^\d+$/u.test(args[index++] ?? '')) return false;
      continue;
    }
    if (/^-[mABC]\d+$/u.test(flag) || shortFlags.test(flag) ||
        /^--(?:ignore-case|line-number|fixed-strings|invert-match|word-regexp|count|no-heading)$/u.test(flag) ||
        (rg && /^--(?:hidden|no-ignore|no-messages)$/u.test(flag))) continue;
    return false;
  }
  if (files && patterns) return false;
  if (!files && !patterns && !args[index++]) return false;
  const paths = args.slice(index);
  return (rg || fromPipe || paths.length > 0) && operands(paths);
}

const VERSION_EXECUTABLES = new Set([
  'node', 'npm', 'pnpm', 'yarn', 'cargo', 'rustc', 'go', 'python', 'python3', 'java', 'tsc',
]);

function headTailArgs(args: string[], operands: Operands, fromPipe: boolean): string[] | undefined {
  const count = args[0] === '-n' && /^\d+$/u.test(args[1] ?? '') ? 2
    : /^-\d+$/u.test(args[0] ?? '') ? 1 : 0;
  const paths = args.slice(count);
  if (paths[0] === '--') paths.shift();
  if (paths.length === 0) return fromPipe ? args : undefined;
  return operands(paths) ? args : undefined;
}

function wcArgs(args: string[], operands: Operands, fromPipe: boolean): string[] | undefined {
  const paths = simpleOptions(args, /^$/u, /^-[clmw]+$/u);
  if (!paths) return;
  if (paths.length === 0) return fromPipe ? args : undefined;
  return operands(paths) ? args : undefined;
}

function findArgs(args: string[], operands: Operands): string[] | undefined {
  let index = 0;
  const startPaths: string[] = [];
  while (index < args.length && !args[index]!.startsWith('-') && args[index] !== '!' && args[index] !== '(') {
    startPaths.push(args[index++]!);
  }
  if (startPaths.length > 0 && !operands(startPaths)) return;
  while (index < args.length) {
    const token = args[index++]!;
    if (token === '-print' || token === '-not' || token === '!' || token === '-a' || token === '-and' || token === '-o' || token === '-or') {
      continue;
    }
    if (token === '-maxdepth' || token === '-mindepth') {
      if (!/^\d+$/u.test(args[index++] ?? '')) return;
      continue;
    }
    if (token === '-type') {
      if (!/^[fdl]$/u.test(args[index++] ?? '')) return;
      continue;
    }
    if (token === '-name' || token === '-iname' || token === '-path' || token === '-ipath') {
      const pattern = args[index++];
      if (!pattern || pattern.length > 200) return;
      continue;
    }
    if (token === '-size') {
      if (!/^[+-]?\d+[ckMGb]?$/u.test(args[index++] ?? '')) return;
      continue;
    }
    return;
  }
  return args;
}

function pipeFilterArgs(name: 'sort' | 'uniq' | 'cut', args: string[]): string[] | undefined {
  if (name === 'sort') {
    let i = 0;
    while (i < args.length) {
      const flag = args[i++]!;
      if (/^-[rnufihV]+$/u.test(flag)) continue;
      if (flag === '-k' && /^\d+(?:,\d+)?$/u.test(args[i++] ?? '')) continue;
      if (flag === '-t' && (args[i++]?.length ?? 0) === 1) continue;
      return;
    }
    return args;
  }
  if (name === 'uniq') {
    return args.every(arg => /^-[cdui]+$/u.test(arg)) ? args : undefined;
  }
  // cut
  let i = 0;
  let hasFieldOrChar = false;
  while (i < args.length) {
    const flag = args[i++]!;
    if (flag === '-d' && (args[i++]?.length ?? 0) === 1) continue;
    if ((flag === '-f' || flag === '-c') && /^[\d,-]+$/u.test(args[i++] ?? '')) {
      hasFieldOrChar = true;
      continue;
    }
    if (/^-[fc][\d,-]+$/u.test(flag)) {
      hasFieldOrChar = true;
      continue;
    }
    return;
  }
  return hasFieldOrChar ? args : undefined;
}

const GIT_REVISION = /^[a-zA-Z0-9_][a-zA-Z0-9_./@~^-]*$/u;
const GIT_COUNT = /^(?:-[1-9]\d*|--max-count=\d+)$/u;
const GIT_DIFF_OPTIONS = /^(?:--(?:stat|shortstat|numstat|name-only|name-status|check|no-color|no-ext-diff|no-textconv|patch|summary)|-[pU]\d*|--unified=\d+)$/u;
const DIFF_SAFETY_ARGS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];

function gitArguments(args: string[], operands: Operands): string[] | undefined {
  const [subcommand, ...rest] = args;
  const separator = rest.indexOf('--');
  const query = separator < 0 ? rest : rest.slice(0, separator);
  const paths = separator < 0 ? [] : rest.slice(separator + 1);
  if (!operands(paths, true)) return;
  const pathTail = separator < 0 ? [] : ['--', ...paths];
  const revision = (arg: string) => GIT_REVISION.test(arg) && !arg.split('/').includes('..');
  // Git can interpret an unseparated revision token as a filename.
  const revisionOrPath = (arg: string) => revision(arg) && (separator >= 0 || operands([arg], true));
  switch (subcommand) {
    case '--version':
    case 'version':
      if (rest.length === 0) return [subcommand];
      break;
    case 'status':
      if (query.every(arg => /^(?:-(?:[sb]+|uno|unormal|uall)|--(?:short|branch|porcelain(?:=v[12])?|untracked-files(?:=(?:no|normal|all))?))$/u.test(arg))) {
        return [subcommand, '--ignore-submodules=all', ...query, ...pathTail];
      }
      break;
    case 'diff':
      if (query.every(arg => GIT_DIFF_OPTIONS.test(arg) || /^(?:--cached|--staged)$/u.test(arg) || revisionOrPath(arg))) {
        return [subcommand, ...DIFF_SAFETY_ARGS, ...query, ...pathTail];
      }
      break;
    case 'log':
    case 'show':
      if (query.every(arg => GIT_DIFF_OPTIONS.test(arg) || GIT_COUNT.test(arg) ||
          /^--(?:oneline|decorate(?:=(?:short|full|no))?|no-decorate|graph|all|no-show-signature)$/u.test(arg) || revisionOrPath(arg))) {
        return [subcommand, ...DIFF_SAFETY_ARGS, '--no-show-signature', ...query, ...pathTail];
      }
      break;
    case 'branch':
      if (separator < 0 && query.every(arg => /^(?:-[alrv]+|--(?:list|all|remotes|verbose|show-current))$/u.test(arg))) {
        return query.includes('--show-current') ? [subcommand, ...query] : [subcommand, '--list', ...query];
      }
      break;
    case 'remote':
      if (separator < 0 && (query.length === 0 || (query.length === 1 && ['-v', '--verbose'].includes(query[0]!)))) {
        return [subcommand, ...query];
      }
      break;
    case 'rev-parse':
      if (separator < 0 && (query.length === 1 &&
          /^--(?:show-toplevel|show-prefix|show-cdup|is-inside-work-tree|git-dir)$/u.test(query[0]!) ||
          query.length === 2 && /^--(?:short(?:=\d+)?|verify)$/u.test(query[0]!) && revision(query[1]!))) {
        return [subcommand, ...query];
      }
      break;
  }
}

function curlArguments(args: string[]): string[] | undefined {
  const [url, ...flags] = [...args].reverse();
  if (!url || !/^https?:\/\//iu.test(url) || !flags.every(flag => /^-[sSLIf]+$/u.test(flag))) return;
  try {
    const target = new URL(url);
    if (target.username || target.password) return;
  } catch {
    return;
  }
  // -q must be the first argument to keep curl from reading startup configuration.
  return ['-q', '--globoff', '--proto', '=http,https', '--proto-redir', '=http,https', ...args];
}

function legacyArguments(name: string, args: string[], operands: Operands): string[] | undefined {
  switch (name) {
    case 'echo':
      return args;
    case 'cat':
    case 'wc': {
      const paths = simpleOptions(args, /^$/u, name === 'cat' ? /^-[benstuv]+$/u : /^-[clmw]+$/u);
      if (paths?.length && operands(paths)) return args;
      break;
    }
    case 'head':
    case 'tail': {
      const count = args[0] === '-n' && /^\d+$/u.test(args[1] ?? '') ? 2
        : /^-\d+$/u.test(args[0] ?? '') ? 1 : 0;
      const paths = args.slice(count);
      if (paths[0] === '--') paths.shift();
      if (paths.length && operands(paths)) return args;
      break;
    }
    case 'whoami':
    case 'hostname':
      if (!args.length) return args;
      break;
    case 'which':
    case 'where':
      if (args.length === 1 && /^[\w.-]+$/u.test(args[0]!) && !args[0]!.startsWith('-')) return args;
      break;
    default:
      if (VERSION_EXECUTABLES.has(name) && args.length === 1 && /^(--version|-V|-v|version)$/u.test(args[0]!)) {
        return args;
      }
      break;
  }
}

interface ReadOnlyShellInvocation {
  workspace: string;
  cwd: string;
  commands: { name: string; argv: string[]; pipe?: boolean }[];
  legacyCommands: readonly string[];
}

// Keep prepared invocations out of model-controlled tool arguments.
export interface ReadOnlyShellCommand {
  readonly command: string;
}
const preparedCommands = new WeakMap<ReadOnlyShellCommand, ReadOnlyShellInvocation>();

export function prepareReadOnlyShell(
  params: Record<string, unknown>,
  workspace: string,
  legacyCommands: readonly string[] = [],
): ReadOnlyShellCommand | undefined {
  const { command, cwd } = params;
  if (typeof command !== 'string' || (cwd !== undefined && typeof cwd !== 'string')) return;
  const stages = splitShellStages(command);
  if (!stages) return;
  try {
    const canonicalWorkspace = realpathSync(workspace);
    const requestedCwd = resolve(workspace, cwd ?? '.');
    if (!isWithinPath(workspace, requestedCwd) && !isWithinPath(canonicalWorkspace, requestedCwd)) return;
    const canonicalCwd = realpathSync(requestedCwd);
    if (!isWithinPath(canonicalWorkspace, canonicalCwd) || !statSync(canonicalCwd).isDirectory()) return;
    const operands = argumentsInWorkspace(canonicalWorkspace, canonicalCwd);
    const commands: ReadOnlyShellInvocation['commands'] = [];
    for (const stage of stages) {
      const [name, ...args] = stage.words;
      if (!name) return;
      const fromPipe = stage.op === '|';
      const argv = readOnlyArguments(name, args, operands, legacyCommands, fromPipe);
      if (!argv) return;
      commands.push({ name, argv, ...(fromPipe ? { pipe: true } : {}) });
    }
    const prepared = Object.freeze({ command });
    preparedCommands.set(prepared, { workspace: canonicalWorkspace, cwd: canonicalCwd, commands, legacyCommands: [...legacyCommands] });
    return prepared;
  } catch {
    // Unresolvable paths do not qualify for automatic execution.
    return;
  }
}

function readOnlyArguments(
  name: string, args: string[], operands: Operands, legacyCommands: readonly string[], fromPipe = false,
): string[] | undefined {
  let argv: string[] | undefined;
  switch (name) {
    case 'pwd':
      if (!fromPipe && (args.length === 0 || args.length === 1 && /^-[LP]$/u.test(args[0]!))) argv = args;
      break;
    case 'ls': {
      if (fromPipe) break;
      const paths = simpleOptions(args, /^--(?:all|almost-all|human-readable|directory)$/u, /^-[aAdFghilnorst1]+$/u);
      if (paths && operands(paths)) argv = args;
      break;
    }
    case 'rg':
    case 'grep':
      if (searchArgs(name, args, operands, fromPipe)) argv = name === 'rg' ? ['--no-config', ...args] : args;
      break;
    case 'head':
    case 'tail':
      argv = headTailArgs(args, operands, fromPipe);
      break;
    case 'wc':
      argv = wcArgs(args, operands, fromPipe);
      break;
    case 'sort':
    case 'uniq':
    case 'cut':
      if (fromPipe) argv = pipeFilterArgs(name, args);
      break;
    case 'find':
      if (!fromPipe) argv = findArgs(args, operands);
      break;
    case 'which':
    case 'where':
      if (!fromPipe && args.length === 1 && /^[\w.-]+$/u.test(args[0]!) && !args[0]!.startsWith('-')) argv = args;
      break;
    case 'git':
      if (!fromPipe) argv = gitArguments(args, operands);
      break;
    case 'curl':
      if (!fromPipe) argv = curlArguments(args);
      break;
    default: {
      if (fromPipe) break;
      const words = [name, ...args];
      const eligible = legacyCommands.some(entry => {
        const prefix = typeof entry === 'string' ? splitShellWords(entry, false)?.[0] : undefined;
        return prefix?.length && prefix.every((word, index) => word === words[index]);
      });
      if (eligible) argv = legacyArguments(name, args, operands);
    }
  }
  return argv;
}

export function readOnlyInvocation(
  prepared: ReadOnlyShellCommand,
  params: Record<string, unknown>,
  workspace: string,
): ReadOnlyShellInvocation | undefined {
  const invocation = preparedCommands.get(prepared);
  if (!invocation || params.command !== prepared.command) return;
  // Recheck path containment at launch. The prepared argv remains the only argv used.
  const verified = prepareReadOnlyShell(params, workspace, invocation.legacyCommands);
  const current = verified && preparedCommands.get(verified);
  if (current?.workspace === invocation.workspace && current.cwd === invocation.cwd) return invocation;
}

/** Resolve on a PATH that excludes the workspace and ignores relative entries. */
export function readOnlyProgram(name: string, workspace: string): { file?: string; env: NodeJS.ProcessEnv } {
  const path = (process.env.PATH ?? '').split(delimiter).flatMap(directory => {
    if (!isAbsolute(directory) || isWithinPath(workspace, directory)) return [];
    try {
      const canonical = realpathSync(directory);
      return isWithinPath(workspace, canonical) ? [] : [canonical];
    } catch {
      return [];
    }
  });
  const env = {
    PATH: path.join(delimiter),
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
  };
  if (name === 'node') return { file: process.execPath, env };
  for (const directory of path) {
    try {
      const candidate = join(directory, process.platform === 'win32' ? name + '.exe' : name);
      const file = realpathSync(candidate);
      if (isWithinPath(workspace, file) || !statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return { file, env };
    } catch {
      continue;
    }
  }
  return { env };
}

export function workspaceGitDirectory(workspace: string, cwd: string): string | undefined {
  for (let root = cwd; isWithinPath(workspace, root); root = dirname(root)) {
    const marker = join(root, '.git');
    const entry = lstatSync(marker, { throwIfNoEntry: false });
    // A linked worktree or submodule can point to metadata outside the workspace.
    if (entry) return entry.isDirectory() ? root : undefined;
    if (root === workspace) return;
  }
}
