import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, resolve } from 'node:path';
import { splitShellWords } from './shell-words.js';

export interface PreparedShellCommand {
  readonly command: string;
  readonly project: string;
  readonly cwd: string;
  readonly program: string;
  readonly file: string;
  readonly identity: string;
  readonly argv: readonly string[];
}

const preparedCommands = new WeakSet<PreparedShellCommand>();

export function prepareShellCommand(
  params: Record<string, unknown>, workspace: string, projectPath = workspace,
): PreparedShellCommand | undefined {
  const { command, cwd } = params;
  if (typeof command !== 'string' || (cwd !== undefined && typeof cwd !== 'string')) return;
  const [program, ...argv] = splitShellWords(command, false)?.[0] ?? [];
  if (!program || program.startsWith('-') || /^[a-z_][a-z0-9_]*=/iu.test(program)) return;

  try {
    const project = realpathSync(projectPath);
    const directory = realpathSync(resolve(workspace, cwd ?? '.'));
    if (!statSync(directory).isDirectory()) return;
    const explicitPath = isAbsolute(program) || program.includes('/');
    const win = process.platform === 'win32';
    const name = win && !extname(program) ? program + '.exe' : program;
    if (win && !/\.(?:exe|com)$/iu.test(name)) return;
    const candidates = explicitPath
      ? [resolve(directory, name)]
      : (process.env.PATH ?? '').split(delimiter).map(path => resolve(directory, path, name));

    for (const candidate of candidates) {
      try {
        const file = realpathSync(candidate);
        accessSync(file, constants.X_OK);
        const stat = statSync(file, { bigint: true });
        if (!stat.isFile()) continue;
        const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
        const prepared = Object.freeze({ command, project, cwd: directory, program, file, identity, argv: Object.freeze(argv) });
        preparedCommands.add(prepared);
        return prepared;
      } catch {
        // Continue the executable search in PATH order.
      }
    }
  } catch {
    // An unresolved scope cannot be approved for direct execution.
  }
}

export function verifyShellCommand(
  prepared: PreparedShellCommand, params: Record<string, unknown>, workspace: string,
): boolean {
  if (!preparedCommands.has(prepared) || params.command !== prepared.command) return false;
  const current = prepareShellCommand(params, workspace, prepared.project);
  return current?.project === prepared.project && current.cwd === prepared.cwd
    && current.file === prepared.file && current.identity === prepared.identity;
}
