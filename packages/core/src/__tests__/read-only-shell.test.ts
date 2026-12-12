import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeToolCall, prepareReadOnlyShell, type PermissionConfig } from '../index.js';
import { readOnlyProgram } from '../tools/read-only-shell.js';

const allow: PermissionConfig = { mode: 'auto', allow: ['shell'], deny: [] };
let fixture: string;
let workspace: string;

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'shenlan-read-only-')));
  workspace = join(fixture, 'workspace');
  mkdirSync(workspace);
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(workspace, 'src', 'two words.txt'), 'sample text\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

const prepare = (command: string, cwd?: string, legacy?: string[]) =>
  prepareReadOnlyShell({ command, cwd }, workspace, legacy);

async function execute(command: string, cwd?: string, permissions = allow) {
  const args = cwd === undefined ? { command } : { command, cwd };
  const prepared = prepareReadOnlyShell(args, workspace);
  expect(prepared).toBeDefined();
  return executeToolCall('shell', args, {
    permissions,
    readOnlyShell: prepared,
    cwd: workspace,
    auditEnabled: false,
  });
}

function git(...args: string[]): string {
  return execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
}

describe('interactive read-only Shell command validation', () => {
  it.each([
    'pwd', 'ls -la src', 'rg --files src', 'rg -n "sample text" src',
    'grep -i sample "src/two words.txt"', 'git status --short --branch',
    'git diff --stat', 'git log -1 --oneline', 'git diff HEAD~1 -- src/deleted.txt', 'git remote -v',
    'git rev-parse --show-toplevel', 'curl -sL https://example.com',
  ])('accepts supported arguments for %s', command => {
    expect(prepare(command)).toBeDefined();
  });

  it('rejects unsafe compound operators and unsafe pipe targets after otherwise valid commands', () => {
    for (const query of ['pwd', 'ls -la', 'rg --files', 'git status --short']) {
      for (const suffix of [' | sh', ' | tee output', ' | head ../outside', ' > output', ' && echo text', '; echo text', ' $(pwd)', '\nls', ' ' + String.fromCharCode(96) + 'pwd']) {
        expect(prepare(query + suffix)).toBeUndefined();
      }
    }
  });

  it('validates the entire conjunction or read-only pipeline before authorizing it', () => {
    for (const tail of ['git pull', 'ls ../outside', 'pwd | sh', 'pwd |', '| head', 'pwd > output', 'pwd &&', 'pwd || pwd', '# comment && pwd']) {
      expect(prepare('pwd && ' + tail)).toBeUndefined();
    }
    expect(prepare('grep "one && two" "src/two words.txt" && pwd')).toBeDefined();
    expect(prepare('grep -n "sample\\|other" "src/two words.txt"')).toBeDefined();
    expect(prepare('grep -n "escaped \\"quote\\"" "src/two words.txt"')).toBeUndefined();
    expect(prepare('rg -n "sample" src | head -n 5')).toBeDefined();
    expect(prepare('pwd && rg --files src | wc -l')).toBeDefined();
    expect(prepare('find src -maxdepth 2 -type f -name "*.txt"')).toBeDefined();
    expect(prepare('find src -delete')).toBeUndefined();
    expect(prepare('find src -exec rm {} ";"')).toBeUndefined();
    expect(prepare('cargo --version', undefined, ['cargo --version'])).toBeDefined();
    expect(prepare('cargo --version')).toBeUndefined();
  });

  it('executes verified read-only pipes without invoking a shell', async ({ skip }) => {
    if (!readOnlyProgram('grep', workspace).file || !readOnlyProgram('head', workspace).file) {
      skip('grep and head must be available on PATH');
    }
    const result = await execute('grep -n sample "src/two words.txt" | head -n 1');
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('sample');
  });

  it.each([
    'rg --pre tool sample .', 'rg --follow sample .', 'rg -L sample .', 'rg -nL sample .',
    'rg --files --ignore-file data .',
    'grep -f patterns src', 'ls -L', 'cargo check', 'cargo test', 'npm test',
    'git -c core.fsmonitor=example status', 'git --exec-path status',
    'git diff --ext-diff', 'git diff --textconv', 'git diff --output=result.txt',
    'git diff --no-index src elsewhere', 'git log --show-signature', 'git branch new-name',
    'git remote add example sample', 'git remote set-url example sample', 'git remote show example', 'git remote update',
    'git rev-parse --output-object-format=sha1', 'curl -K config https://example.com',
    'curl -sO https://example.com', 'curl https://user:pass@example.com',
  ])('leaves unsupported arguments to the mode policy for %s', command => {
    const executable = command.split(' ')[0]!;
    expect(prepare(command, undefined, [executable, command])).toBeUndefined();
  });

  it('validates legacy entries even when the whole command is configured', () => {
    expect(prepare('node --version')).toBeUndefined();
    expect(prepare('node --version', undefined, ['node --version'])).toBeDefined();
    expect(prepare('node --version extra', undefined, ['node --version'])).toBeUndefined();
    expect(prepare('head -n 1 "src/two words.txt"', undefined, ['head'])).toBeDefined();
    expect(prepare('tail -f "src/two words.txt"', undefined, ['tail'])).toBeUndefined();
  });

  it('contains cwd and all path operands within the workspace', () => {
    const outside = join(fixture, 'outside');
    mkdirSync(outside);
    const outsidePath = outside.replace(/\\/gu, '/');
    expect(prepare('pwd', outside)).toBeUndefined();
    expect(prepare('ls', 'missing')).toBeUndefined();
    for (const path of ['../outside', outsidePath]) {
      for (const command of ['ls', 'rg --files', 'git diff --stat --']) {
        expect(prepare(command + ' "' + path + '"')).toBeUndefined();
      }
    }
    symlinkSync(outside, join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(prepare('pwd', 'alias')).toBeUndefined();
    expect(prepare('rg --files alias')).toBeUndefined();
    expect(prepare('git diff --stat -- alias/deleted.txt')).toBeUndefined();
    expect(prepare('git diff alias')).toBeUndefined();
    expect(prepare('rg --files', 'src')).toBeDefined();
  });

  it('binds the prepared argv to the command, cwd, and workspace at execution', async () => {
    const prepared = prepare('ls src');
    expect(prepared).toBeDefined();
    for (const [args, root, verified] of [
      [{ command: 'ls src', cwd: '..' }, workspace, prepared],
      [{ command: 'ls src' }, dirname(workspace), prepared],
      [{ command: 'ls missing' }, workspace, prepared],
      [{ command: 'ls src' }, workspace, { command: 'ls src' }],
    ] as const) {
      const result = await executeToolCall('shell', args, {
        permissions: allow, readOnlyShell: verified, cwd: root, auditEnabled: false,
      });
      expect(result).toMatchObject({ status: 'failed', content: expect.stringContaining('could not be executed safely') });
    }
  });

  it('still enforces configured denial and the shell high-risk check', async () => {
    await expect(execute('ls src', undefined, { ...allow, deny: ['shell'] }))
      .resolves.toMatchObject({ status: 'blocked', content: 'Tool denied by policy' });
    await expect(execute('rg "rm -rf" src'))
      .resolves.toMatchObject({ status: 'blocked', content: 'High-risk Shell action blocked.' });
  });
});

describe('read-only Git execution', () => {
  beforeEach(() => {
    git('init', '-q');
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + devNull, 'commit', '-qm', 'fixture commit');
    writeFileSync(join(workspace, 'src', 'two words.txt'), 'edited fixture\n');
  });

  it('lists Git remotes in the reported read-only chain and strips URL credentials', async () => {
    git('remote', 'add', 'origin', 'https://fixture-user:fixture-password@example.invalid/owner/repo?token=fixture-query');
    git('remote', 'add', 'helper', 'https::https://fixture-user:fixture-password@example.invalid/owner/repo?token=fixture-query');
    const result = await execute('git status --short --branch && git log -1 --oneline && git remote -v');
    expect(result.status).toBe('executed');
    expect(result.content).toContain('fixture commit');
    expect(result.content).toContain('origin\thttps://example.invalid/owner/repo (fetch)');
    expect(result.content).toContain('helper\t[Remote helper URL omitted] (fetch)');
    expect(result.content).not.toMatch(/fixture-(?:user|password|query)/u);
  });

  it('runs validated conjunctions in order and stops on a nonzero exit', async () => {
    const success = await execute('git rev-parse --is-inside-work-tree && git log -1 --oneline');
    expect(success).toMatchObject({ status: 'executed', content: expect.stringMatching(/^true\r?\n\w+ fixture commit/u) });
    const failure = await execute('git rev-parse --verify missing_reference && git log -1 --oneline');
    expect(failure.status).toBe('failed');
    expect(failure.content).not.toContain('fixture commit');
  });

  it.skipIf(process.platform === 'win32')('rechecks later Git segments after an earlier segment completes', async () => {
    const server = createServer((_request, response) => {
      git('config', 'core.fsmonitor', 'false');
      response.end('First query finished.');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture HTTP port');
      const result = await execute(`curl -s http://127.0.0.1:${address.port} && git log -1 --oneline`);
      expect(result).toMatchObject({ status: 'failed', content: expect.stringContaining('could not be executed safely') });
      expect(result.content).not.toContain('fixture commit');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('executes status, diff, and log against the actual workspace without updating the index', async () => {
    const index = join(workspace, '.git', 'index');
    const before = statSync(index).mtimeMs;
    await expect(execute('git status --short --branch')).resolves.toMatchObject({
      status: 'executed', content: expect.stringContaining(' M "src/two words.txt"'),
    });
    await expect(execute('git diff --stat')).resolves.toMatchObject({
      status: 'executed', content: expect.stringContaining('1 file changed'),
    });
    await expect(execute('git log -1 --oneline', 'src')).resolves.toMatchObject({
      status: 'executed', content: expect.stringContaining('fixture commit'),
    });
    expect(statSync(index).mtimeMs).toBe(before);
    expect(existsSync(index + '.lock')).toBe(false);
  });

  it('uses internal Git diff with an isolated environment', async () => {
    git('config', 'diff.external', 'missing-test-diff-program');
    git('config', 'diff.example.textconv', 'missing-test-converter');
    writeFileSync(join(workspace, '.gitattributes'), '*.txt diff=example\n');
    vi.stubEnv('GIT_EXTERNAL_DIFF', 'missing-environment-program');
    vi.stubEnv('GIT_DIR', join(fixture, 'external-repository'));
    await expect(execute('git diff -- src')).resolves.toMatchObject({
      status: 'executed', content: expect.stringContaining('+edited fixture'),
    });
  });

  it('fails closed when Git metadata is symlinked beyond the workspace', async () => {
    const objects = join(workspace, '.git', 'objects');
    const outsideObjects = join(fixture, 'objects');
    renameSync(objects, outsideObjects);
    symlinkSync(outsideObjects, objects, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(execute('git log -1 --oneline')).resolves.toMatchObject({
      status: 'failed', content: expect.stringContaining('could not be executed safely'),
    });
  });

  it.each(['core.fsmonitor', 'filter.example.clean', 'remote.origin.promisor', 'include.path'])(
    'fails closed with local %s configuration',
    async key => {
      git('config', key, 'unsupported-fixture-value');
      await expect(execute('git status --short')).resolves.toMatchObject({
        status: 'failed', content: expect.stringContaining('could not be executed safely'),
      });
    },
  );
});
