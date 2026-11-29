/**
 * /skills 只读面板 — 动态区模态面板
 *
 * 列出内置 / 全局 / 项目 skills（名称、描述、来源、路径），↑/↓ 浏览，Esc 关闭。
 */
import { Box, Text } from 'ink';
import { useContext } from 'react';
import { AppContext } from '../context.js';
import type { SkillsPanelState } from '../context.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';
import { SKILLS_UI, langOf } from '../i18n.js';

const LINES_PER_SKILL = 1;

export function SkillsPanelView({ panel }: { panel: SkillsPanelState }) {
  const { termHeight, termWidth, config } = useContext(AppContext);
  const ui = SKILLS_UI[langOf(config.language)];
  const maxRows = Math.max(1, termHeight - 1);
  const totalLines = panel.skills.length * LINES_PER_SKILL;
  const startLine = totalLines <= maxRows
    ? 0
    : Math.max(0, Math.min(panel.selected * LINES_PER_SKILL - Math.floor(maxRows / 2), totalLines - maxRows));
  const endLine = Math.min(totalLines, startLine + maxRows);
  const visible = panel.skills.slice(
    Math.floor(startLine / LINES_PER_SKILL),
    Math.ceil(endLine / LINES_PER_SKILL),
  );
  const maxWidth = Math.max(8, termWidth - 2);

  return (
    <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
      <Text bold color="cyan">  {ui.panelTitle(panel.skills.length)}</Text>
      <Text dimColor>  {ui.panelHint}</Text>
      {visible.length === 0 && <Text dimColor>  {ui.empty}</Text>}
      {visible.map((s, i) => {
        const absIndex = Math.floor(startLine / LINES_PER_SKILL) + i;
        const selected = absIndex === panel.selected;
        const lock = s.source === 'builtin' ? '🔒 ' : '';
        const tag = ui.sourceLabel(s.source);
        const prefix = selected ? '  ›' : '   ';
        // 尾部 [来源] 标签保底可见：只截断描述，避免窄终端下标签折行或被整行截断
        const head = `${prefix} ${lock}${s.name} — `;
        const tail = ` [${tag}]`;
        const descBudget = maxWidth - displayWidth(head) - displayWidth(tail);
        const row = capLine(`${head}${capLine(s.description, descBudget)}${tail}`, maxWidth);
        return (
          <Box key={s.name}>
            <Text inverse={selected}>{row}</Text>
          </Box>
        );
      })}
      {endLine < totalLines && <Text dimColor>  {ui.overflow(totalLines - endLine)}</Text>}
    </Box>
  );
}
