/**
 * /security 提交安全检查面板 — 钩子状态 / 安装卸载 / 手动扫描 / 已跟踪敏感文件提示
 *
 * 菜单（按钩子状态变化）：
 *   - 未安装 → [1] 安装 pre-commit 钩子
 *   - 已安装（本产品）→ [1] 重装钩子 [2] 卸载钩子
 *   - 已存在他人钩子 → [1] 查看（不覆盖）[2] 重新扫描
 * 另有 [重扫] 手动扫描暂存区，Esc/q 关闭。
 */
import { Box, Text } from 'ink';
import { useContext } from 'react';
import { AppContext, securityMenuLength } from '../context.js';
import type { SecurityPanelState } from '../context.js';
import { capLine } from '../streaming.js';
import { SECURITY_UI, langOf } from '../i18n.js';

/** 标题 + 状态块 + 2 空行 + 页脚之外的行数（内容行浮动） */
const CHROME_ROWS = 5;

export function SecurityPanelView({ panel }: { panel: SecurityPanelState }) {
  const { config, termHeight, termWidth } = useContext(AppContext);
  const ui = SECURITY_UI[langOf(config.language)];
  const maxRows = Math.max(1, termHeight - 1);
  const rowBudget = Math.max(1, maxRows - CHROME_ROWS);
  const maxWidth = Math.max(8, termWidth - 2);

  const menu = securityMenu(panel, langOf(config.language));
  const lines: Array<{ key: string; text: string; dim?: boolean; yellow?: boolean }> = [];

  if (!panel.hook.gitRepo) {
    lines.push({ key: 's1', text: `  ${ui.notGitRepo}`, dim: true });
  } else {
    const hookState = ui.hookState(!panel.hook.hookExists ? 'missing' : panel.hook.ours ? 'ours' : 'foreign');
    lines.push({ key: 's1', text: ui.hookLine(hookState) });
    lines.push({ key: 's2', text: `  ${capLine(panel.hook.path || '', maxWidth)}`, dim: true });
  }

  if (panel.trackedSensitive.length > 0) {
    lines.push({
      key: 's3',
      text: ui.trackedSensitive(panel.trackedSensitive),
      yellow: true,
    });
  } else if (panel.hook.gitRepo) {
    lines.push({ key: 's3', text: ui.noTrackedSensitive, dim: true });
  }

  for (const item of menu) {
    lines.push({
      key: `m${item.index}`,
      text: `  ${item.index === panel.selected ? '❯ ' : '  '}${item.index + 1}. ${item.label}`,
    });
  }

  if (panel.notice) {
    lines.push({ key: 'n', text: `  ℹ ${capLine(panel.notice, maxWidth)}`, yellow: true });
  }
  if (panel.busy) {
    lines.push({ key: 'b', text: `  ⬡ ${ui.busy}`, dim: true });
  }

  const shown = lines.slice(0, rowBudget);

  return (
    <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
      <Text bold color="cyan">  {ui.title}</Text>
      <Text dimColor>  {ui.subtitle}</Text>
      <Box height={1} />
      {shown.map((l) => (
        <Text key={l.key} dimColor={l.dim} color={l.yellow ? 'yellow' : undefined}>
          {capLine(l.text, maxWidth)}
        </Text>
      ))}
      <Box height={1} />
      <Text dimColor>  {ui.footer}</Text>
    </Box>
  );
}

export function securityMenu(panel: SecurityPanelState, language: 'en' | 'zh-CN' = 'en'): Array<{ index: number; label: string; op: string }> {
  const ui = SECURITY_UI[langOf(language)];
  if (!panel.hook.gitRepo) return [{ index: 0, label: ui.menuScan, op: 'scan' }];
  if (panel.hook.hookExists && !panel.hook.ours) {
    return [
      { index: 0, label: ui.menuInspect, op: 'inspect' },
      { index: 1, label: ui.menuScan, op: 'scan' },
    ];
  }
  const installLabel = panel.hook.hookExists ? ui.menuReinstall : ui.menuInstall;
  return [
    { index: 0, label: installLabel, op: 'install' },
    ...(panel.hook.hookExists ? [{ index: 1, label: ui.menuUninstall, op: 'uninstall' }] : []),
    { index: panel.hook.hookExists ? 2 : 1, label: ui.menuScan, op: 'scan' },
  ];
}
