import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const packageDirs = ['packages/core', 'packages/cli'];
const manifestPaths = packageDirs.map(dir => `${dir}/package.json`);
const usage = 'Usage: npm run release:pack -- <new-output-directory>';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function main() {
  if (process.argv.length !== 3 || !process.env.npm_execpath) throw new Error(usage);
  const outputDir = resolve(process.argv[2]);
  if (existsSync(outputDir)) throw new Error('Choose an output directory that does not exist.');

  const repoDir = git(['rev-parse', '--show-toplevel'], process.cwd());
  if (git(['status', '--porcelain', '--untracked-files=normal'], repoDir)) {
    throw new Error('Commit your changes before preparing release tarballs.');
  }
  const gitHead = git(['rev-parse', '--verify', 'HEAD^{commit}'], repoDir);
  const lockfile = git(['ls-tree', '--name-only', gitHead, '--', 'package-lock.json'], repoDir);
  const paths = [
    'package.json', 'tsconfig.base.json', 'scripts/release-audit.mjs',
    'packages/core/package.json', 'packages/core/tsconfig.json', 'packages/core/LICENSE', 'packages/core/src',
    'packages/cli/package.json', 'packages/cli/tsconfig.json', 'packages/cli/LICENSE', 'packages/cli/src',
    'packages/cli/bin', 'packages/cli/builtin-skills',
  ];
  if (lockfile) paths.push(lockfile);

  const archiveDir = mkdtempSync(join(tmpdir(), 'shenlan-release-source-'));
  const archive = join(archiveDir, 'source.tar');
  const npm = args => run(process.execPath, [process.env.npm_execpath, ...args], archiveDir);
  try {
    run('git', ['archive', '--format=tar', `--output=${archive}`, gitHead, '--', ...paths], repoDir);
    run('tar', ['-xf', archive], archiveDir);
    for (const manifestPath of manifestPaths) {
      const path = join(archiveDir, manifestPath);
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, `${JSON.stringify({ ...manifest, gitHead }, null, 2)}\n`, 'utf8');
    }

    npm([
      lockfile ? 'ci' : 'install',
      '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/',
    ]);
    npm(['run', 'build']);
    npm(['run', 'release:audit', '--', '--save-tarballs', outputDir, gitHead]);
  } finally {
    rmSync(archiveDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
