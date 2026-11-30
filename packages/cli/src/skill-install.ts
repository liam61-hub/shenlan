import { execFile } from 'node:child_process';
import {
  constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildSkillScanDirs, globalConfigPath, loadSkillContent, loadSkillIndex, projectConfigPath,
  readRawConfig, skillInstallDir,
} from '@shenlan/core';

const runGit = promisify(execFile);
const GITHUB_REPO = /^https:\/\/github\.com\/([a-z\d][a-z\d-]*)\/([\w.-]+?)(?:\.git)?\/?$/i;
const RESERVED_DIRECTORY = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function checkDestination(destination: string): void {
  try {
    lstatSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('A skill is already installed at the destination.');
}

async function cloneRepository(url: string, checkout: string, staging: string): Promise<void> {
  try {
    await runGit('git', [
      '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      '-c', 'http.followRedirects=false', '-c', 'core.symlinks=true', '-c', `core.hooksPath=${staging}`,
      'clone', '--quiet', '--template=', '--depth', '1', '--no-tags', '--no-recurse-submodules',
      '--', url, checkout,
    ], { cwd: staging, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Git is required to install a skill from GitHub.');
    }
    throw new Error('Could not clone the GitHub repository. Check that it exists and Git can access it.');
  }
}

export async function installSkill(
  source: string, cwd: string, project: boolean, builtinDirs: string[],
): Promise<{ name: string; destination: string }> {
  const match = GITHUB_REPO.exec(source);
  const repo = match?.[2];
  if (!match || !repo || repo.startsWith('.') || repo.endsWith('.') || RESERVED_DIRECTORY.test(repo)) {
    throw new Error('Enter an HTTPS GitHub repository URL such as https://github.com/owner/repo.');
  }
  const root = skillInstallDir(cwd, project);
  const destination = join(root, repo.toLowerCase());
  checkDestination(destination);

  const staging = mkdtempSync(join(tmpdir(), 'shenlan-skill-'));
  try {
    const checkout = join(staging, repo.toLowerCase());
    await cloneRepository(`https://github.com/${match[1]}/${repo}.git`, checkout, staging);
    const manifest = join(checkout, 'SKILL.md');
    if (!lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('The repository must contain a regular SKILL.md file at its root.');
    }
    const candidates = loadSkillIndex({ project: project ? [staging] : [], global: project ? [] : [staging] });
    const skill = candidates.find(entry => entry.path === manifest);
    if (!skill || !loadSkillContent(skill.name, [skill])) {
      throw new Error('SKILL.md must contain a readable, non-empty Markdown body.');
    }

    // Read the skill paths without creating or updating any configuration files.
    const custom = readRawConfig(projectConfigPath(cwd))?.skills ?? readRawConfig(globalConfigPath())?.skills;
    const directories = buildSkillScanDirs(cwd, { skills: Array.isArray(custom) ? custom : [] }, builtinDirs);
    if (loadSkillIndex(directories).some(entry => entry.name.toLowerCase() === skill.name.toLowerCase())) {
      throw new Error(`A skill named "${skill.name}" is already installed.`);
    }

    mkdirSync(root, { recursive: true });
    try {
      mkdirSync(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') checkDestination(destination);
      throw error;
    }
    try {
      for (const entry of readdirSync(checkout)) {
        if (entry === '.git' || entry === 'SKILL.md') continue;
        cpSync(join(checkout, entry), join(destination, entry), {
          recursive: true,
          force: false,
          errorOnExist: true,
          filter: file => {
            const stat = lstatSync(file);
            if (!stat.isFile() && !stat.isDirectory()) {
              throw new Error('Skill repositories must contain only regular files and directories.');
            }
            return true;
          },
        });
      }
      // Publish the manifest last so the loader cannot see a partially copied skill.
      copyFileSync(manifest, join(destination, 'SKILL.md'), constants.COPYFILE_EXCL);
    } catch (error) {
      rmSync(destination, { recursive: true, force: true });
      throw error;
    }
    return { name: skill.name, destination };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
