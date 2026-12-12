/**
 * 内容搜索工具（ripgrep 优先，缺失时回退到 grep -E）
 */
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { registerTool } from './index.js';

const SEARCH_TIMEOUT_MS = 30_000;
const SEARCH_MAX_BUFFER = 5 * 1024 * 1024;

const DEFAULT_EXCLUDE_DIRS = [
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  '.next',
  '.shenlan',
  '.venv',
  '__pycache__',
];

type BinaryOutcome =
  | { kind: 'ok'; stdout: string }
  | { kind: 'no_matches' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

function runBinary(file: string, args: string[], signal?: AbortSignal): Promise<BinaryOutcome> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: SEARCH_TIMEOUT_MS,
        maxBuffer: SEARCH_MAX_BUFFER,
        signal,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const out = (stdout ?? '').trim();
        if (!error) {
          resolve(out ? { kind: 'ok', stdout: out } : { kind: 'no_matches' });
          return;
        }
        const err = error as Omit<NodeJS.ErrnoException, 'code'> & { killed?: boolean; code?: string | number | null };
        if (err.code === 'ENOENT') {
          resolve({ kind: 'missing' });
          return;
        }
        if (signal?.aborted) {
          resolve({ kind: 'error', message: 'Search aborted' });
          return;
        }
        if (err.killed) {
          resolve({ kind: 'error', message: 'Search timed out after 30s — narrow path or glob and retry' });
          return;
        }
        // Both rg and grep exit with status 1 when no lines match.
        if (err.code === 1) {
          resolve(out ? { kind: 'ok', stdout: out } : { kind: 'no_matches' });
          return;
        }
        const detail = (stderr ?? '').trim() || err.message || 'Search failed';
        resolve({ kind: 'error', message: detail });
      },
    );
  });
}

export function buildRgArgs(pattern: string, searchPath: string, outputMode: string, glob?: string, isFile = false): string[] {
  const args = ['-n', '--color=never', '--no-heading'];
  if (glob) args.push('--glob', glob);
  if (!isFile) {
    for (const dir of DEFAULT_EXCLUDE_DIRS) {
      args.push('--glob', `!**/${dir}/**`);
    }
  }
  if (outputMode === 'files_with_matches') args.push('-l');
  if (outputMode === 'count') args.push('-c');
  args.push('--', pattern, searchPath);
  return args;
}

export function buildGrepArgs(
  pattern: string,
  searchPath: string,
  outputMode: string,
  glob?: string,
  isFile = false,
): string[] {
  const args = ['-E', '-I', '-n'];
  if (outputMode === 'files_with_matches') args.push('-l');
  if (outputMode === 'count') args.push('-c');
  if (!isFile) {
    args.push('-r');
    for (const dir of DEFAULT_EXCLUDE_DIRS) {
      args.push(`--exclude-dir=${dir}`);
    }
    if (glob) args.push(`--include=${glob}`);
  }
  args.push('--', pattern, searchPath);
  return args;
}

export async function runCodeSearch(
  params: { pattern: string; path?: string; glob?: string; outputMode?: string },
  signal?: AbortSignal,
  runner: typeof runBinary = runBinary,
): Promise<{ content: string; isError: boolean }> {
  const pattern = params.pattern;
  const searchPath = params.path || '.';
  const glob = params.glob;
  const outputMode = params.outputMode || 'files_with_matches';

  let isFile = false;
  try {
    isFile = statSync(searchPath).isFile();
  } catch {
    // Let the search program report a clear path error if the path does not exist.
  }

  const rgOutcome = await runner('rg', buildRgArgs(pattern, searchPath, outputMode, glob, isFile), signal);
  if (rgOutcome.kind !== 'missing') {
    return toToolResult(rgOutcome);
  }

  const grepOutcome = await runner('grep', buildGrepArgs(pattern, searchPath, outputMode, glob, isFile), signal);
  if (grepOutcome.kind === 'missing') {
    return { content: 'Neither rg nor grep is available on PATH', isError: true };
  }
  return toToolResult(grepOutcome);
}

function toToolResult(outcome: Exclude<BinaryOutcome, { kind: 'missing' }>): { content: string; isError: boolean } {
  if (outcome.kind === 'ok') return { content: outcome.stdout, isError: false };
  if (outcome.kind === 'no_matches') return { content: '(no matches)', isError: false };
  return { content: outcome.message, isError: true };
}

registerTool({
  name: 'search',
  description: 'Search file contents using extended regex patterns (ripgrep, or grep -E fallback). Returns matching file paths or content lines.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Regular expression pattern to search for',
      },
      path: {
        type: 'string',
        description: 'Directory or file path to search in (default: cwd)',
      },
      glob: {
        type: 'string',
        description: 'Glob pattern to filter files (e.g., "*.ts")',
      },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: 'Output mode: content shows matching lines, files_with_matches shows file paths, count shows match counts',
      },
    },
    required: ['pattern'],
  },
  async execute(params, signal?) {
    return runCodeSearch({
      pattern: params.pattern as string,
      path: params.path as string | undefined,
      glob: params.glob as string | undefined,
      outputMode: params.output_mode as string | undefined,
    }, signal);
  },
});
