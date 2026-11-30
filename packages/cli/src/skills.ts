/**
 * skills 子命令与 /skills 共享逻辑 — 列出已安装 skills
 *
 * 扫描来源：内置目录 + config.skills 自定义目录 + 全局目录 + 项目 .shenlan/skills
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadSkillIndex, buildSkillScanDirs, type SkillEntry, type Lang } from '@shenlan/core';
import { SKILLS_UI, langOf } from './i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILTIN_SKILLS_DIR = join(__dirname, '..', 'builtin-skills');

const SOURCE_ORDER: Record<SkillEntry['source'], number> = { builtin: 0, global: 1, project: 2 };

/** 来源展示标签（内置 🔒 / 用户级 / 项目级），随语言切换 */
export function skillSourceLabel(source: SkillEntry['source'], lang: Lang = 'en'): string {
  return SKILLS_UI[langOf(lang)].sourceLabel(source);
}

/** 排序：内置 → 用户级 → 项目级，同来源按名称 */
export function sortSkills(skills: SkillEntry[]): SkillEntry[] {
  return [...skills].sort((a, b) =>
    SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.name.localeCompare(b.name),
  );
}

/** 汇总当前已安装 skills（含内置） */
export function getAllSkills(cwd = process.cwd()): SkillEntry[] {
  const config = loadConfig(cwd);
  return sortSkills(loadSkillIndex(buildSkillScanDirs(cwd, config, [BUILTIN_SKILLS_DIR])));
}

/** 人类可读的 skill 列表（文案随语言切换；不展示代码位置） */
export function formatSkillList(skills: SkillEntry[], lang: Lang = 'en'): string {
  const ui = SKILLS_UI[langOf(lang)];
  if (skills.length === 0) return `  ${ui.empty}`;
  return sortSkills(skills)
    .map(s => `  ${s.source === 'builtin' ? '🔒 ' : ''}${s.name} — ${s.description} [${ui.sourceLabel(s.source)}]`)
    .join('\n');
}

const INSTALL_USAGE = 'Usage: shenlan skills install <GitHub repository URL> [--project]';

/** Manage installed skills from the non-interactive CLI. */
export async function runSkillsCommand(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub === 'list' || sub === undefined) {
    const skills = getAllSkills();
    if (argv.includes('--json')) {
      console.log(JSON.stringify(skills, null, 2));
    } else {
      console.log(formatSkillList(skills, langOf(loadConfig().language)));
    }
    return 0;
  }
  if (sub === 'install') {
    const args = argv.slice(1);
    const sources = args.filter(arg => arg !== '--project');
    if (sources.length !== 1 || args.length > 2) {
      console.error(INSTALL_USAGE);
      return 2;
    }
    try {
      const { installSkill } = await import('./skill-install.js');
      const { name, destination } = await installSkill(sources[0]!, process.cwd(), args.includes('--project'), [BUILTIN_SKILLS_DIR]);
      console.log(`Installed skill "${name}" in ${destination}`);
      return 0;
    } catch (error) {
      console.error(`skills install: ${(error as Error).message}`);
      return 2;
    }
  }
  console.error(`Usage: shenlan skills list [--json]\n${INSTALL_USAGE}`);
  return 2;
}
