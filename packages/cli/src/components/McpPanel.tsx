/**
 * /mcp 交互面板 — 动态区模态面板（对齐 Claude Code /mcp）
 *
 * 两级视图：
 *   列表：所有 server 的启用/连接状态，最多 10 项（↑/↓ 滚动），
 *        Enter 进入详情，f 全部重连；按键说明固定在列表底部
 *   详情：Status / Command / Config location / Capabilities / Tools + 操作菜单
 *        （View tools · Reconnect/Connect · Disable/Enable）
 *   工具：View tools 后的工具名列表，Esc 返回
 * 输入框隐藏，按键由 InputBox useInput 捕获。
 * 骨架文案随 config.language 双语切换（默认 en）。
 */
import { Box, Text } from 'ink';
import { useContext } from 'react';
import { AppContext, mcpMenuFor } from '../context.js';
import type { McpPanelState } from '../context.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';
import { MCP_UI, langOf } from '../i18n.js';

/** 每个 server 固定占 2 行：状态行 + 工具摘要行 */
const LINES_PER_SERVER = 2;
/** 列表单页最多展示的 server 数，超出通过 ↑/↓ 滚动查看 */
export const MAX_LIST_ITEMS = 10;
/** 列表视图固定开销：标题 / 滚动位置 / 底部按键说明 */
const LIST_CHROME_LINES = 3;

/**
 * 计算列表可视窗口 [start, start + count)。
 * 条目上限 MAX_LIST_ITEMS，并按终端高度收缩；选中项始终落在窗口内。
 */
export function computeListWindow(
  total: number,
  selected: number,
  maxRows: number,
): { start: number; count: number } {
  if (total <= 0) return { start: 0, count: 0 };
  const rowBudget = Math.max(LINES_PER_SERVER, maxRows - LIST_CHROME_LINES);
  const count = Math.max(1, Math.min(total, MAX_LIST_ITEMS, Math.floor(rowBudget / LINES_PER_SERVER)));
  const sel = Math.min(Math.max(0, selected), total - 1);
  const start = Math.min(Math.max(0, sel - count + 1), total - count);
  return { start, count };
}

function detailLabel(value: string): string {
  return value.padEnd(18);
}

export function McpPanelView({ panel }: { panel: McpPanelState }) {
  const { termHeight, termWidth, config } = useContext(AppContext);
  const ui = MCP_UI[langOf(config.language)];
  const maxRows = Math.max(1, termHeight - 1); // 输入框隐藏，底部留白 1 行
  const maxWidth = Math.max(8, termWidth - 2);

  // 工具列表视图
  if (panel.detail && panel.toolsView) {
    const tools = panel.detail.tools;
    const visible = tools.slice(0, maxRows - 3);
    return (
      <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
        <Text bold color="cyan">  {ui.toolsTitle(panel.detail.name)}</Text>
        {tools.length === 0 && <Text dimColor>  {ui.noTools}</Text>}
        {visible.map(t => (
          <Text key={t}>  • {capLine(t, maxWidth - 4)}</Text>
        ))}
        {visible.length < tools.length && <Text dimColor>  {ui.toolsMore(tools.length - visible.length)}</Text>}
        <Text dimColor>  {ui.toolsBack}</Text>
      </Box>
    );
  }

  // 详情视图
  if (panel.detail) {
    const s = panel.detail;
    const menu = mcpMenuFor(s, langOf(config.language));
    return (
      <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
        <Text bold color="cyan">  {ui.serverTitle(s.name)}</Text>
        <Text>  </Text>
        <Text>  {detailLabel(ui.detailStatus)}{s.enabled
          ? (s.connected ? ui.statusConnectedShort : s.error ? ui.detailError(capLine(s.error, maxWidth - 24)) : ui.statusNotConnected)
          : ui.statusDisabled}
        </Text>
        <Text>  {detailLabel(ui.detailCommand)}{capLine(
          s.transport === 'http'
            ? (s.url || '—')
            : [s.command, ...(s.args || [])].filter(Boolean).join(' ') || '—',
          maxWidth - 24,
        )}</Text>
        <Text>  {detailLabel(ui.detailConfig)}{capLine(s.configFile, maxWidth - 24)}</Text>
        <Text>  {detailLabel(ui.detailCapabilities)}{s.capabilities.length > 0 ? s.capabilities.join(' · ') : 'tools'}</Text>
        <Text>  {detailLabel(ui.detailTools)}{ui.detailToolCount(s.toolCount)}</Text>
        <Text>  </Text>
        {panel.busy && <Text dimColor>  {panel.notice || ui.working}</Text>}
        {menu.map((item, i) => (
          <Text key={item.op} inverse={i === panel.detailMenu && !panel.busy}>
            {i === panel.detailMenu ? '  ❯' : '   '} {i + 1}. {item.label}
          </Text>
        ))}
        {panel.busy && <Text>  </Text>}
        <Text dimColor>  {ui.menuHint}</Text>
      </Box>
    );
  }

  // 列表视图：标题 + 最多 10 个 server（选中项驱动滚动）+ 底部按键说明
  const total = panel.servers.length;
  const { start, count } = computeListWindow(total, panel.selected, maxRows);
  const visible = panel.servers.slice(start, start + count);
  const selectedIndex = Math.min(Math.max(0, panel.selected), Math.max(0, total - 1));

  return (
    <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
      <Text bold color="cyan">  {ui.panelTitle}</Text>
      {panel.busy
        ? <Text dimColor>  {panel.notice || ui.working}</Text>
        : count < total && <Text dimColor>  {ui.listRange(start + 1, start + count, total)}</Text>}
      {visible.length === 0 && <Text dimColor>{`  ${ui.empty}`}</Text>}
      {visible.map((s, i) => {
        const absIndex = start + i;
        const selected = absIndex === selectedIndex;
        const statusText = !s.enabled
          ? ui.statusDisabled
          : s.connected
            ? ui.statusConnected(s.toolCount)
            : s.error
              ? ui.statusError
              : ui.statusNotConnected;
        const toolsText = s.tools.length > 0
          ? `${ui.toolsPrefix} ${s.tools.join(', ')}`
          : ui.noTools;
        const prefix = selected ? '  ❯' : '   ';
        // 尾部状态保底可见：只截断名字，避免窄终端下状态折行或被整行截断
        const tail = `  ${s.transport}  ${ui.scopeLabel(s.scope)}  ${statusText}`;
        const nameBudget = maxWidth - displayWidth(`${prefix} `) - displayWidth(tail);
        const row = capLine(`${prefix} ${capLine(s.name, nameBudget)}${tail}`, maxWidth);
        return (
          <Box key={s.name} flexDirection="column">
            <Text inverse={selected}>{row}</Text>
            <Text dimColor>  {capLine(toolsText, maxWidth - 2)}</Text>
          </Box>
        );
      })}
      <Text dimColor>  {ui.listHint}</Text>
    </Box>
  );
}
