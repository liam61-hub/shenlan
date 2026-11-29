/**
 * 配置界面（/config 面板与 shenlan config 命令）的双语文案。
 * 语言来自 config.language（默认 en）；配置项描述走 core 的 descText。
 */
import type { Lang } from '@shenlan/core';

/** 归一化语言取值：非 'zh-CN' 一律按 en（默认语言） */
export function langOf(language: unknown): Lang {
  return language === 'zh-CN' ? 'zh-CN' : 'en';
}

export const QUEUE_UI = {
  en: {
    preview: 'Queued',
    status: (count: number, paused: boolean) => `${count} queued${paused ? ' (paused)' : ''}`,
    empty: 'Queue is empty.',
    wait: 'Wait until the current task or panel closes before resuming the queue.',
    cleared: 'Queued messages cleared.',
    unsent: (count: number) => `${count} unsent ${count === 1 ? 'message was' : 'messages were'} discarded.`,
  },
  'zh-CN': {
    preview: '待发送',
    status: (count: number, paused: boolean) => `待发送 ${count} 条${paused ? '（已暂停）' : ''}`,
    empty: '队列为空。',
    wait: '请等当前任务结束或关闭面板后再恢复队列。',
    cleared: '已清除待发消息。',
    unsent: (count: number) => `有 ${count} 条消息未发送。`,
  },
};

export interface ConfigUiStrings {
  panelSubtitle: string;
  scopeLabel: (scope: 'global' | 'project') => string;
  footerList: (scopeLabel: string) => string;
  footerEdit: string;
  editPrefix: string;
  saved: (scopeLabel: string) => string;
  resetDefault: (scopeLabel: string) => string;
  notSet: (scopeLabel: string) => string;
  fromEnv: string;
  isArray: string;
  enterToEdit: string;
  usage: string;
  missingKey: string;
  missingArgs: string;
  unknownKey: (key: string) => string;
  removed: (scopeLabel: string) => string;
  cmdNotSet: string;
  unknownSub: (sub: string) => string;
  sourceDefault: string;
  sourceUnset: string;
  sourceProject: string;
  sourceGlobal: string;
  providerKeyTag: string;
  providerUrlTag: string;
}

/** /skills 面板与 shenlan skills list 的双语文案 */
export interface SkillUiStrings {
  panelTitle: (count: number) => string;
  panelHint: string;
  empty: string;
  overflow: (n: number) => string;
  sourceLabel: (source: 'builtin' | 'global' | 'project') => string;
}

export const SKILLS_UI: Record<Lang, SkillUiStrings> = {
  en: {
    panelTitle: (count) => `Installed Skills (${count})`,
    panelHint: '↑/↓ to navigate · Esc to close',
    empty: 'No skills installed',
    overflow: (n) => `… ${n} lines not shown`,
    sourceLabel: (s) => (s === 'builtin' ? 'Built-in 🔒' : s === 'global' ? 'Global' : 'Project'),
  },
  'zh-CN': {
    panelTitle: (count) => `已安装 Skills (${count})`,
    panelHint: '↑/↓ 浏览 · Esc 关闭',
    empty: '未安装 skills',
    overflow: (n) => `… ${n} 行未显示`,
    sourceLabel: (s) => (s === 'builtin' ? '内置 🔒' : s === 'global' ? '用户级' : '项目级'),
  },
};

/** /mcp 面板与 shenlan mcp list 的双语文案 */
export interface McpUiStrings {
  panelTitle: string;
  listHint: string;
  /** 列表滚动位置提示：第 from-to 项 / 共 total 项 */
  listRange: (from: number, to: number, total: number) => string;
  menuHint: string;
  empty: string;
  statusConnected: (toolCount: number) => string;
  statusConnectedShort: string;
  statusError: string;
  statusNotConnected: string;
  statusDisabled: string;
  enabledTag: string;
  toolsPrefix: string;
  noTools: string;
  scopeLabel: (scope: 'project' | 'global') => string;
  detailStatus: string;
  detailCommand: string;
  detailConfig: string;
  detailCapabilities: string;
  detailTools: string;
  menuViewTools: string;
  menuEnable: string;
  menuReconnect: string;
  menuConnect: string;
  menuDisable: string;
  headlessEmpty: string;
  toolsTitle: (name: string) => string;
  toolsMore: (n: number) => string;
  toolsBack: string;
  serverTitle: (name: string) => string;
  detailToolCount: (n: number) => string;
  working: string;
}

export const MCP_UI: Record<Lang, McpUiStrings> = {
  en: {
    panelTitle: 'MCP Servers',
    listHint: '↑/↓ to navigate · Enter to view · f refresh all · Esc to close',
    listRange: (from, to, total) => `${from}-${to} of ${total} · ↑/↓ to scroll`,
    menuHint: '↑/↓ to navigate · Enter to select · Esc to back',
    empty: 'No MCP servers configured (exit and run /mcp add <name> -- <command>)',
    statusConnected: (n) => `✔ connected (${n} tools)`,
    statusConnectedShort: '✔ connected',
    statusError: '✗ error',
    statusNotConnected: '○ not connected',
    statusDisabled: '○ disabled',
    enabledTag: ' [disabled]',
    toolsPrefix: 'tools:',
    noTools: '(no tools discovered)',
    scopeLabel: (s) => (s === 'global' ? 'Global' : 'Project'),
    detailStatus: 'Status:',
    detailCommand: 'Command:',
    detailConfig: 'Config location:',
    detailCapabilities: 'Capabilities:',
    detailTools: 'Tools:',
    menuViewTools: 'View tools',
    menuEnable: 'Enable',
    menuReconnect: 'Reconnect',
    menuConnect: 'Connect',
    menuDisable: 'Disable',
    headlessEmpty: 'No MCP servers configured (add with: /mcp add <name> -- <command>)',
    toolsTitle: (name) => `Tools — ${name}`,
    toolsMore: (n) => `… ${n} more`,
    toolsBack: 'Esc to back',
    serverTitle: (name) => `${name} MCP Server`,
    detailToolCount: (n) => `${n} tools`,
    working: 'working...',
  },
  'zh-CN': {
    panelTitle: 'MCP Servers',
    listHint: '↑/↓ 浏览 · Enter 查看 · f 全部刷新 · Esc 关闭',
    listRange: (from, to, total) => `第 ${from}-${to} 项 / 共 ${total} 项 · ↑/↓ 滚动`,
    menuHint: '↑/↓ 浏览 · Enter 选择 · Esc 返回',
    empty: '未配置 MCP servers（退出后运行 /mcp add <name> -- <command> 添加）',
    statusConnected: (n) => `✔ 已连接 (${n} 个工具)`,
    statusConnectedShort: '✔ 已连接',
    statusError: '✗ 错误',
    statusNotConnected: '○ 未连接',
    statusDisabled: '○ 已停用',
    enabledTag: ' [已停用]',
    toolsPrefix: '工具:',
    noTools: '(未发现工具)',
    scopeLabel: (s) => (s === 'global' ? '用户级' : '项目级'),
    detailStatus: '状态:',
    detailCommand: '命令:',
    detailConfig: '配置位置:',
    detailCapabilities: '能力:',
    detailTools: '工具:',
    menuViewTools: '查看工具',
    menuEnable: '启用',
    menuReconnect: '重连',
    menuConnect: '连接',
    menuDisable: '停用',
    headlessEmpty: '未配置 MCP servers（用 /mcp add <name> -- <command> 添加）',
    toolsTitle: (name) => `工具 — ${name}`,
    toolsMore: (n) => `… 还有 ${n} 个`,
    toolsBack: 'Esc 返回',
    serverTitle: (name) => `${name} MCP Server`,
    detailToolCount: (n) => `${n} 个工具`,
    working: '处理中…',
  },
};

export const UI: Record<Lang, ConfigUiStrings> = {
  en: {
    panelSubtitle: 'List all settings; changes are saved and applied immediately',
    scopeLabel: (s) => (s === 'global' ? 'Global' : 'Project'),
    footerList: (scope) =>
      `Scope: ${scope} (g/p toggle) · ←/→ toggle · Enter edit · d reset default · Esc close`,
    footerEdit: 'Enter save · Esc cancel',
    editPrefix: 'Edit',
    saved: (scope) => `saved (${scope})`,
    resetDefault: (scope) => `reset to default (${scope})`,
    notSet: (scope) => `not set in ${scope} config`,
    fromEnv: 'set by environment variable; edit the env var instead',
    isArray: 'is an array; edit the config file',
    enterToEdit: 'Press Enter to edit this value',
    usage: 'Usage: /config [get <key> | set <key> <value> [--global] | unset <key> [--global]]',
    missingKey: 'Missing key.',
    missingArgs: 'Missing arguments.',
    unknownKey: (key) => `Unknown config key: ${key} (run /config to list all keys)`,
    removed: (scope) => `removed (default restored, ${scope})`,
    cmdNotSet: 'not set',
    unknownSub: (sub) => `Unknown subcommand: ${sub}.`,
    sourceDefault: 'default',
    sourceUnset: 'unset',
    sourceProject: 'project',
    sourceGlobal: 'global',
    providerKeyTag: 'API key',
    providerUrlTag: 'endpoint override',
  },
  'zh-CN': {
    panelSubtitle: '列出全部配置项，修改即时写入并生效',
    scopeLabel: (s) => (s === 'global' ? '全局' : '项目'),
    footerList: (scope) =>
      `作用域：${scope}（g/p 切换） · ←/→ 切换 · Enter 编辑 · d 恢复默认 · Esc 关闭`,
    footerEdit: 'Enter 保存 · Esc 取消',
    editPrefix: '编辑',
    saved: (scope) => `已写入（${scope}）`,
    resetDefault: (scope) => `已恢复默认（${scope}）`,
    notSet: (scope) => `未在 ${scope} 配置中设置`,
    fromEnv: '来自环境变量，请修改环境变量',
    isArray: '为数组，请编辑配置文件',
    enterToEdit: 'Enter 编辑该值',
    usage: '用法: /config [get <key> | set <key> <value> [--global] | unset <key> [--global]]',
    missingKey: '缺 key。',
    missingArgs: '缺参数。',
    unknownKey: (key) => `未知配置项: ${key}（/config 查看全部可配键）`,
    removed: (scope) => `已移除（恢复默认，${scope}）`,
    cmdNotSet: '未设置',
    unknownSub: (sub) => `未知子命令: ${sub}。`,
    sourceDefault: '默认',
    sourceUnset: '未设置',
    sourceProject: '项目',
    sourceGlobal: '全局',
    providerKeyTag: 'API Key',
    providerUrlTag: '请求端点',
  },
};
