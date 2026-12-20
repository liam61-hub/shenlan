import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Lang } from '@shenlan/core';
import { CLI_UI } from '../i18n.js';
import { compareSemver, DEFAULT_UPDATE_REGISTRY, UPDATE_PACKAGE } from '../update-check.js';

class UpdateError extends Error {}

function npmInvocation(npmMissing: string): [string, ...string[]] {
  if (process.platform !== 'win32') return ['npm'];
  // Run npm's JavaScript entry point without passing arguments through cmd.exe.
  const directories = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)];
  const npmCli = directories.map(directory => directory.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
    .map(directory => join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    .find(existsSync);
  if (!npmCli) throw new UpdateError(npmMissing);
  return [process.execPath, npmCli];
}

function readInstalledVersion(manifestPath: string): string {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown } | null;
  if (manifest?.name !== UPDATE_PACKAGE || typeof manifest.version !== 'string') throw new Error('Invalid manifest');
  return manifest.version;
}

export function runUpdateCommand(args: string[], language: Lang): number {
  const ui = CLI_UI[language];
  if (args.length) {
    console.error(ui.selfUpdateUsage);
    return 2;
  }

  try {
    const [executable, ...prefix] = npmInvocation(ui.selfUpdateNpmMissing);
    const env = { ...process.env };
    const npm = (...params: string[]) => {
      const result = spawnSync(executable, [...prefix, ...params, '--global', '--logs-max=0'], {
        cwd: homedir(), env, encoding: 'utf8', windowsHide: true,
      });
      if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
        throw new UpdateError(ui.selfUpdateNpmMissing);
      }
      if (result.status !== 0) {
        const code = result.stderr?.match(/npm (?:error|ERR!) code ([A-Z0-9_]+)\b/)?.[1];
        throw new UpdateError(`npm ${params[0]} (${code ?? result.status ?? result.signal ?? 'error'})`);
      }
      return result.stdout.trim();
    };

    const root = npm('root');
    if (!isAbsolute(root)) throw new UpdateError(ui.selfUpdateUnsupported);
    const installedDir = join(root, UPDATE_PACKAGE);
    const manifestPath = join(installedDir, 'package.json');
    const installed = lstatSync(installedDir, { throwIfNoEntry: false });
    const runningManifest = fileURLToPath(new URL('../../package.json', import.meta.url));
    if (!installed?.isDirectory() || realpathSync(manifestPath) !== realpathSync(runningManifest)) {
      throw new UpdateError(ui.selfUpdateUnsupported);
    }

    const scoped = npm('config', 'get', '@shenlan:registry');
    const registry = scoped && scoped !== 'undefined' && scoped !== 'null' ? scoped : DEFAULT_UPDATE_REGISTRY;
    env['npm_config_@shenlan:registry'] = registry;
    const latest: unknown = JSON.parse(npm('view', `${UPDATE_PACKAGE}@latest`, 'version', '--json', '--prefer-online'));
    if (typeof latest !== 'string' || latest !== latest.trim()) throw new Error('Invalid registry version');
    const current = readInstalledVersion(manifestPath);
    if (compareSemver(latest, current) <= 0) {
      console.log(ui.upToDate(current));
      return 0;
    }

    console.log(ui.selfUpdateInstalling(current, latest));
    npm('install', `${UPDATE_PACKAGE}@${latest}`, '--prefer-online', '--no-audit', '--no-fund');
    if (readInstalledVersion(manifestPath) !== latest) throw new Error('Installed version mismatch');
    console.log(ui.selfUpdateDone(latest));
    return 0;
  } catch (error) {
    console.error(ui.failed(error instanceof UpdateError ? error.message : ui.selfUpdateUnverified));
    return 1;
  }
}
