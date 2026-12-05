import { VERSION } from './version.js';
import type { Lang } from '@shenlan/core';
import { HELP_UI, langOf } from './i18n.js';

/** Static help shared by the main and lightweight CLI entry points. */
export function formatHelp(language?: Lang): string {
  const ui = HELP_UI[langOf(language)];
  return [
    `${ui.title(VERSION)}\n`,
    `  shenlan                          ${ui.interactive}`,
    `  shenlan --setup                  ${ui.setup}`,
    `  shenlan --continue               ${ui.continue}`,
    `  shenlan --resume <id>            ${ui.resume}`,
    `  shenlan run <prompt>             ${ui.run}`,
    `  shenlan run --readonly <prompt>  ${ui.readonly}`,
    `  shenlan mcp list|add|remove|refresh   ${ui.mcp}`,
    `  shenlan skills list              ${ui.skills}`,
    `  shenlan skills install <GitHub repository URL> [--project]  ${ui.skillInstall}`,
    `  shenlan security status|install|uninstall|scan   ${ui.security}`,
    `  shenlan audit                    ${ui.audit}`,
    `  shenlan connections list|add|verify|use|remove   ${ui.connections}`,
    `  shenlan config [get|set|unset <key>]   ${ui.config}`,
  ].join('\n');
}

export function printHelp(language?: Lang): void {
  console.log(formatHelp(language));
}
