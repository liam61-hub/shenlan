import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runUpdateCommand } from '../commands/update.js';
import { DEFAULT_UPDATE_REGISTRY } from '../update-check.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true), lstatSync: vi.fn(), readFileSync: vi.fn(), realpathSync: vi.fn(),
}));

const globalRoot = join(tmpdir(), 'shenlan-global', 'node_modules');
const manifestPath = join(globalRoot, '@shenlan', 'cli', 'package.json');
const registry = 'https://packages.example.test/private/';

function fixture(options: {
  current: string;
  latest: unknown;
  installed?: string;
  linked?: boolean;
  registry?: string;
  installFailure?: boolean;
}) {
  const calls: Array<{ args: readonly string[]; cwd?: string; registry?: string }> = [];
  let current = options.current;
  vi.mocked(lstatSync).mockReturnValue({ isDirectory: () => !options.linked } as ReturnType<typeof lstatSync>);
  vi.mocked(realpathSync).mockReturnValue(manifestPath);
  vi.mocked(readFileSync).mockImplementation(() => JSON.stringify({ name: '@shenlan/cli', version: current }));
  vi.mocked(spawnSync).mockImplementation((_executable, args, spawnOptions) => {
    const argv = Array.isArray(args) ? args : [];
    calls.push({ args: argv, cwd: spawnOptions?.cwd?.toString(), registry: spawnOptions?.env?.['npm_config_@shenlan:registry'] });
    let stdout = '';
    let stderr = '';
    let status = 0;
    if (argv.includes('root')) stdout = globalRoot;
    else if (argv.includes('config')) stdout = options.registry ?? registry;
    else if (argv.includes('view')) stdout = JSON.stringify(options.latest);
    else if (argv.includes('install')) {
      if (options.installFailure) {
        status = 1;
        stderr = 'npm error code E401\nprivate fixture credential';
      } else current = options.installed ?? String(options.latest);
    }
    return { stdout, stderr, status } as SpawnSyncReturns<string>;
  });
  return calls;
}

describe('shenlan update', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('installs the exact newer version using the same registry for lookup and install', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 1, max: 10 }), (patch, increase) => {
      const latest = `0.7.${patch + increase}`;
      const calls = fixture({ current: `0.7.${patch}`, latest });
      expect(runUpdateCommand([], 'en')).toBe(0);
      expect(calls.map(call => call.args.includes('--global') && call.cwd === homedir())).toEqual([true, true, true, true]);
      expect(calls[2]).toMatchObject({ args: expect.arrayContaining(['view', '@shenlan/cli@latest', '--prefer-online']), registry });
      expect(calls[3]).toMatchObject({ args: expect.arrayContaining(['install', `@shenlan/cli@${latest}`]), registry });
      expect(console.log).toHaveBeenLastCalledWith(`Updated to shenlan v${latest}.`);
    }));
  });

  it('leaves the installation alone when latest is equal or older', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 10 }), (patch, increase) => {
      const current = `0.7.${patch + increase}`;
      const calls = fixture({ current, latest: `0.7.${patch}` });
      expect(runUpdateCommand([], 'en')).toBe(0);
      expect(calls).toHaveLength(3);
      expect(console.log).toHaveBeenLastCalledWith(`shenlan v${current} is up to date.`);
    }));
  });

  it('rejects invalid registry versions without starting an install', () => {
    fc.assert(fc.property(fc.string({ maxLength: 25 }), value => {
      const calls = fixture({ current: '0.7.1', latest: `invalid-${value}` });
      expect(runUpdateCommand([], 'en')).toBe(1);
      expect(calls).toHaveLength(3);
    }));
  });

  it('requires the installed version to match the version selected', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 50 }), patch => {
      const current = `0.7.${patch}`;
      fixture({ current, latest: `0.7.${patch + 1}`, installed: current });
      expect(runUpdateCommand([], 'en')).toBe(1);
      expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('verify'));
    }));
  });

  it('leaves npm links intact and checks arguments before running npm', () => {
    const calls = fixture({ current: '0.7.1', latest: '0.7.2', linked: true });
    expect(runUpdateCommand(['extra'], 'en')).toBe(2);
    expect(calls).toHaveLength(0);
    expect(runUpdateCommand([], 'en')).toBe(1);
    expect(calls).toHaveLength(1);
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('source checkout'));
  });

  it('uses the private registry fallback and reports npm failures without raw stderr', () => {
    const calls = fixture({ current: '0.7.1', latest: '0.7.2', registry: 'undefined', installFailure: true });
    expect(runUpdateCommand([], 'en')).toBe(1);
    expect(calls[2]?.registry).toBe(DEFAULT_UPDATE_REGISTRY);
    expect(calls[3]?.registry).toBe(DEFAULT_UPDATE_REGISTRY);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('Failed: npm install (E401)');
  });
});
