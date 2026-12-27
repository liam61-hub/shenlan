/**
 * 配置界面（/config 面板与 shenlan config 命令）的双语文案。
 * 语言来自 config.language（默认 en）；配置项描述走 core 的 descText。
 */
import type { Lang } from '@shenlan/core';
import type { ShellTaskEvent } from './shell-task-monitor.js';

/** 归一化语言取值：非 'zh-CN' 一律按 en（默认语言） */
export function langOf(language: unknown): Lang {
  return language === 'zh-CN' ? 'zh-CN' : 'en';
}

export function formatDuration(durationMs: number, language?: Lang): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (langOf(language) === 'zh-CN') {
    return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export const QUEUE_UI = {
  en: {
    preview: 'Queued',
    pendingPreview: 'Pending',
    sendNow: (shortcut: string) => `${shortcut} send now`,
    status: (count: number, paused: boolean) => `${count} queued${paused ? ' (paused)' : ''}`,
    compactStatus: (count: number, paused: boolean) => `${count}q${paused ? ' paused' : ''}`,
    empty: 'Queue is empty.',
    wait: 'Wait until the current task or panel closes before resuming the queue.',
    cleared: 'Queued messages cleared.',
    unsent: (count: number) => `${count} unsent ${count === 1 ? 'message was' : 'messages were'} discarded.`,
  },
  'zh-CN': {
    preview: '待发送',
    pendingPreview: '待处理',
    sendNow: (shortcut: string) => `${shortcut} 立即发送`,
    status: (count: number, paused: boolean) => `待发送 ${count} 条${paused ? '（已暂停）' : ''}`,
    compactStatus: (count: number, paused: boolean) => `待发${count}${paused ? '暂停' : ''}`,
    empty: '队列为空。',
    wait: '请等当前任务结束或关闭面板后再恢复队列。',
    cleared: '已清除待发消息。',
    unsent: (count: number) => `有 ${count} 条消息未发送。`,
  },
};

export interface StatusLinePhrase {
  full: string;
  compact: string;
}

export interface StatusLineUiStrings {
  agentsShortcut: StatusLinePhrase;
  runningAgents: (count: number) => StatusLinePhrase;
}

export const STATUS_LINE_UI: Record<Lang, StatusLineUiStrings> = {
  en: {
    agentsShortcut: { full: '← for agents', compact: '← Agents' },
    runningAgents: count => ({
      full: `${count} ${count === 1 ? 'agent' : 'agents'} · ↓ to manage`,
      compact: `${count}a · ↓`,
    }),
  },
  'zh-CN': {
    agentsShortcut: { full: '← 查看 Agents', compact: '← Agents' },
    runningAgents: count => ({
      full: `${count} 个 agent · ↓ 管理`,
      compact: `${count}a · ↓`,
    }),
  },
};

export interface ReportUiStrings {
  context: {
    total: (tokens: string, messageCount: number, limit: string) => string;
    breakdown: (system: string, summary: string, keepTurns: number, recent: string, tools: string, middle: string) => string;
    toolOutputLimit: (value: string) => string;
    memory: (tokens: string, budget: number, entries: number, folded: string) => string;
    folded: (count: number) => string;
    rules: (tokens: string, files: number, folded: string, pathsNote: string) => string;
    pathsPerTurn: (count: number) => string;
    compressionHistory: (count: number, recent: string) => string;
    llmMethod: string;
    ruleMethod: string;
    compactAdvice: string;
    summaryPresent: string;
  };
  status: {
    model: string;
    provider: string;
    routing: string;
    permissionMode: string;
    workspace: string;
    sessionId: string;
    context: (usage: string, window: string, percent: number) => string;
    contextWindowUnavailable: (usage: string) => string;
    tokenUsage: (total: string, input: string, output: string, calls: number) => string;
    tokenUsageNotReported: string;
    unavailable: string;
  };
  prices: {
    file: (path: string) => string;
    empty: string;
    lastSync: (date: string) => string;
    sourceBuiltin: string;
    sourceManual: string;
    sourceAuto: string;
    peak: string;
    offPeak: string;
    cache: (price: number) => string;
    context: (tokens: number) => string;
    longContext: (threshold: number, inputMultiplier: number, outputMultiplier: number, cacheReadMultiplier: number) => string;
    unpricedWarning: string;
    estimated: (model: string, input: number, output: number, models: string[]) => string;
    cannotEstimate: (model: string) => string;
    updated: (models: string[], sources: string[]) => string;
    added: (models: string[]) => string;
    skippedManual: (models: string[]) => string;
    notFound: (models: string[]) => string;
    syncFailed: (provider: string, reason: string) => string;
    latest: string;
  };
  audit: {
    empty: string;
    heading: (shown: number, total: number) => string;
  };
}

/** Human-readable reports. Dynamic identifiers, values, paths and provider reasons stay untouched. */
export const REPORT_UI: Record<Lang, ReportUiStrings> = {
  en: {
    context: {
      total: (tokens, count, limit) => `  ~${tokens} tokens / ${count} ${count === 1 ? 'message' : 'messages'} (auto-compaction threshold ${limit})`,
      breakdown: (system, summary, turns, recent, tools, middle) => `  system ${system} · summary ${summary} · recent ${turns} turns ${recent} · tool results ${tools} · middle history ${middle}`,
      toolOutputLimit: (value) => `  toolOutputLimit=${value} chars`,
      memory: (tokens, budget, entries, folded) => `  memory ~${tokens} tokens / budget ${budget} (${entries} ${entries === 1 ? 'entry' : 'entries'}${folded})`,
      folded: (count) => `, ${count} folded`,
      rules: (tokens, files, folded, pathsNote) => `  rules ~${tokens} tokens (${files} ${files === 1 ? 'file' : 'files'}${folded}${pathsNote})`,
      pathsPerTurn: (count) => `; ${count} paths rules injected per turn`,
      compressionHistory: (count, recent) => `  compression history: ${count} ${count === 1 ? 'event' : 'events'}${recent}`,
      llmMethod: 'LLM',
      ruleMethod: 'rules',
      compactAdvice: '  Suggestion: run /compact to compact manually, or /clear to start a new session',
      summaryPresent: '  Note: context includes a compacted summary; keep chatting to continue',
    },
    status: {
      model: 'Model', provider: 'Provider', routing: 'Routing', permissionMode: 'Permission mode',
      workspace: 'Workspace', sessionId: 'Session ID',
      context: (usage, window, percent) => `  Context: ~${usage} / ${window} tokens (${percent}% estimated)`,
      contextWindowUnavailable: (usage) => `  Context: ~${usage} tokens (window unavailable)`,
      tokenUsage: (total, input, output, calls) => `  Session token usage (current process): ${total} total (${input} input, ${output} output) · ${calls} API ${calls === 1 ? 'call' : 'calls'}`,
      tokenUsageNotReported: '  Session token usage (current process): not reported yet',
      unavailable: 'Unavailable',
    },
    prices: {
      file: (path) => `  prices.json: ${path}`,
      empty: '  (empty)',
      lastSync: (date) => `  last sync: ${date}`,
      sourceBuiltin: 'built-in', sourceManual: 'manual', sourceAuto: 'automatic',
      peak: 'peak', offPeak: 'off-peak', cache: (price) => `cache ${price}`,
      context: (tokens) => `context ${tokens}`,
      longContext: (threshold, inputMultiplier, outputMultiplier, cacheReadMultiplier) =>
        `  OpenAI short-context base rates; more than ${Math.round(threshold / 1000)}K input tokens (cached included): multipliers apply to the whole request (input ×${inputMultiplier}, output ×${outputMultiplier}, cache ×${cacheReadMultiplier})`,
      unpricedWarning: '  ⚠ No built-in price (conservatively estimated at the highest price in the same tier; run /prices check to sync official prices):',
      estimated: (model, input, output, models) => `    ${model} ~${input}/${output} estimate (based on ${models.join(', ')})`,
      cannotEstimate: (model) => `    ${model} cannot be estimated (/cost will omit the amount)`,
      updated: (models, sources) => `  ✔ Price table updated: ${models.join(', ')}${sources.length ? ` (source: ${sources.join(', ')})` : ''}`,
      added: (models) => `  ✔ Added price models: ${models.join(', ')}`,
      skippedManual: (models) => `  ⏭ Skipped manual entries: ${models.join(', ')}`,
      notFound: (models) => `  ⚠ Official prices not found for these model IDs: ${models.join(', ')}`,
      syncFailed: (provider, reason) => `  ⚠ ${provider} sync failed: ${reason}`,
      latest: '  Prices are up to date (match the official list)',
    },
    audit: {
      empty: '  No audit events',
      heading: (shown, total) => `  Action audit (latest ${shown} of ${total})`,
    },
  },
  'zh-CN': {
    context: {
      total: (tokens, count, limit) => `  ~${tokens} tokens / ${count} 条消息（自动压缩阈值 ${limit}）`,
      breakdown: (system, summary, turns, recent, tools, middle) => `  系统 ${system} · 摘要 ${summary} · 最近 ${turns} 轮 ${recent} · 工具结果 ${tools} · 中间历史 ${middle}`,
      toolOutputLimit: (value) => `  toolOutputLimit=${value} chars`,
      memory: (tokens, budget, entries, folded) => `  记忆 ~${tokens} tokens / 预算 ${budget}（${entries} 条${folded}）`,
      folded: (count) => `，已折叠 ${count} 条`,
      rules: (tokens, files, folded, pathsNote) => `  规则 ~${tokens} tokens（${files} 个文件${folded}${pathsNote}）`,
      pathsPerTurn: (count) => `；paths 条件规则 ${count} 条按轮注入`,
      compressionHistory: (count, recent) => `  压缩记录：${count} 次${recent}`,
      llmMethod: 'LLM',
      ruleMethod: '规则',
      compactAdvice: '  建议：/compact 手动压缩，或 /clear 新开会话',
      summaryPresent: '  提示：上下文已含压缩摘要，继续输入可接着运行',
    },
    status: {
      model: '模型', provider: '提供商', routing: '路由', permissionMode: '权限模式',
      workspace: '工作区', sessionId: '会话 ID',
      context: (usage, window, percent) => `  上下文：~${usage} / ${window} tokens（估算 ${percent}%）`,
      contextWindowUnavailable: (usage) => `  上下文：~${usage} tokens（窗口不可用）`,
      tokenUsage: (total, input, output, calls) => `  本会话 Token 用量（当前进程）：${total}（输入 ${input}，输出 ${output}）· ${calls} 次 API 调用`,
      tokenUsageNotReported: '  本会话 Token 用量（当前进程）：尚无 API 返回数据',
      unavailable: '不可用',
    },
    prices: {
      file: (path) => `  prices.json：${path}`,
      empty: '  （空）',
      lastSync: (date) => `  最近同步：${date}`,
      sourceBuiltin: '内置', sourceManual: '手动', sourceAuto: '自动',
      peak: '高峰', offPeak: '空闲', cache: (price) => `缓存 ${price}`,
      context: (tokens) => `上下文 ${tokens}`,
      longContext: (threshold, inputMultiplier, outputMultiplier, cacheReadMultiplier) =>
        `  OpenAI 短上下文基础价；超过 ${Math.round(threshold / 1000)}K input tokens（含缓存读取）时，倍数应用于整次请求（输入 ×${inputMultiplier}、输出 ×${outputMultiplier}、缓存 ×${cacheReadMultiplier}）`,
      unpricedWarning: '  ⚠ 无内置价（按同档最高价保守估算计费，可运行 /prices check 同步官方价）：',
      estimated: (model, input, output, models) => `    ${model} ~估 ${input}/${output}（依据 ${models.join('、')}）`,
      cannotEstimate: (model) => `    ${model} 无法估算（/cost 不显示金额）`,
      updated: (models, sources) => `  ✔ 价格表已自动更新：${models.join(', ')}${sources.length ? `（来源 ${sources.join('、')}）` : ''}`,
      added: (models) => `  ✔ 新增价格模型：${models.join(', ')}`,
      skippedManual: (models) => `  ⏭ 手动条目跳过：${models.join(', ')}`,
      notFound: (models) => `  ⚠ 官方未找到对应模型（ID 不一致不猜测）：${models.join(', ')}`,
      syncFailed: (provider, reason) => `  ⚠ ${provider} 同步失败：${reason}`,
      latest: '  价格已是最新（与官方一致）',
    },
    audit: {
      empty: '  暂无审计事件',
      heading: (shown, total) => `  动作审计（最近 ${shown} / 共 ${total}）`,
    },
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
  invalidBoolean: (key: string, value: string) => string;
  invalidNumber: (key: string, value: string) => string;
  invalidAllowedValues: (key: string, allowed: string, value: string) => string;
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
  detailError: (reason: string) => string;
  working: string;
  enableBusy: string;
  disableBusy: string;
  connectBusy: string;
  enableSuccess: (name: string, count: number) => string;
  enableFailed: (name: string, reason: string) => string;
  disableSuccess: (name: string) => string;
  connectSuccess: (name: string, count: number) => string;
  connectFailed: (name: string, reason: string) => string;
  operationFailed: (reason: string) => string;
  refreshAllBusy: string;
  refreshAllSummary: (connected: number, total: number, failed: number) => string;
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
    detailError: (reason) => `✗ error: ${reason}`,
    working: 'working...',
    enableBusy: 'Enabling...', disableBusy: 'Disabling...', connectBusy: 'Reconnecting...',
    enableSuccess: (name, count) => `✔ ${name} enabled (${count} tools)`,
    enableFailed: (name, reason) => `✗ ${name} enable failed: ${reason}`,
    disableSuccess: (name) => `○ ${name} disabled for this session`,
    connectSuccess: (name, count) => `✔ ${name} connected (${count} tools)`,
    connectFailed: (name, reason) => `✗ ${name} connect failed: ${reason}`,
    operationFailed: (reason) => `✗ ${reason}`,
    refreshAllBusy: 'Refreshing all MCP servers',
    refreshAllSummary: (connected, total, failed) => `⇄ refresh: ${connected}/${total} connected${failed ? ` (${failed} failed)` : ''}`,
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
    detailError: (reason) => `✗ 错误：${reason}`,
    working: '处理中…',
    enableBusy: '正在启用…', disableBusy: '正在停用…', connectBusy: '正在重连…',
    enableSuccess: (name, count) => `✔ ${name} 已启用（${count} 个工具）`,
    enableFailed: (name, reason) => `✗ ${name} 启用失败：${reason}`,
    disableSuccess: (name) => `○ ${name} 已在本次会话停用`,
    connectSuccess: (name, count) => `✔ ${name} 已连接（${count} 个工具）`,
    connectFailed: (name, reason) => `✗ ${name} 连接失败：${reason}`,
    operationFailed: (reason) => `✗ ${reason}`,
    refreshAllBusy: '正在刷新所有 MCP servers',
    refreshAllSummary: (connected, total, failed) => `⇄ 刷新结果：${connected}/${total} 已连接${failed ? `（${failed} 个失败）` : ''}`,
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
    invalidBoolean: (key, value) => `${key} must be boolean (true/false); received: ${value}`,
    invalidNumber: (key, value) => `${key} must be a number; received: ${value}`,
    invalidAllowedValues: (key, allowed, value) => `${key} only allows: ${allowed}; received: ${value}`,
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
    invalidBoolean: (key, value) => `${key} 需要 boolean（true/false），收到：${value}`,
    invalidNumber: (key, value) => `${key} 需要 number，收到：${value}`,
    invalidAllowedValues: (key, allowed, value) => `${key} 只允许：${allowed}，收到：${value}`,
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

export interface ModelUiStrings {
  title: string;
  subtitle: string;
  defaultModel: string;
  automaticRouting: string;
  deepseekOfficial: string;
  bailian: string;
  openaiOfficial: string;
  other: string;
  context: (value: string) => string;
  effortControl: (value: string) => string;
  effortDefault: string;
  noKey: string;
  noAvailable: string;
  refreshing: string;
  refreshed: (count: number) => string;
  refreshPartial: (succeeded: number, failed: number) => string;
  refreshFallback: string;
  footer: string;
  hidden: (count: number) => string;
  tags: {
    auto: (policy: string, model: string) => string;
    strongestReasoning: string;
    strongest: string;
    reasoning: string;
    balanced: string;
    fast: string;
    discovered: string;
    custom: string;
  };
  command: {
    model: string;
    locked: string;
    automatic: (routing: string) => string;
    routing: string;
    policy: string;
    auto: string;
    qualityFirst: string;
    switched: string;
    sessionOnly: string;
  };
}

export const MODEL_UI: Record<Lang, ModelUiStrings> = {
  en: {
    title: 'Select model',
    subtitle: '↑/↓ select a model · Default omits the effort parameter',
    defaultModel: 'Default (automatic routing)',
    automaticRouting: 'Automatic routing',
    deepseekOfficial: 'DeepSeek (official API)',
    bailian: 'Bailian DashScope',
    openaiOfficial: 'OpenAI (official API)',
    other: 'Other',
    context: (value) => `${value} context`,
    effortControl: (value) => `Effort: ${value} · ←/→ to adjust`,
    effortDefault: 'Default',
    noKey: 'no key',
    noAvailable: 'No model keys are available. Configure providerKeys or an environment variable.',
    refreshing: 'Refreshing live models from providers…',
    refreshed: (count) => `Live models updated (${count} available)`,
    refreshPartial: (succeeded, failed) => `Updated ${succeeded} provider(s); ${failed} offline/failed (showing fallback)`,
    refreshFallback: 'Offline or provider request failed · showing cached/catalog models',
    footer: 'Enter save · s use for this session · r refresh · Esc cancel',
    hidden: (count) => `… ${count} not shown`,
    tags: {
      auto: (policy, model) => `automatic · ${policy} · baseline ${model}`,
      strongestReasoning: 'strongest reasoning', strongest: 'strongest', reasoning: 'reasoning',
      balanced: 'balanced', fast: 'fast', discovered: 'discovered · manual only', custom: 'custom model',
    },
    command: {
      model: 'model: ', locked: 'locked', automatic: (routing) => ` (auto · ${routing})`,
      routing: 'Routing: ', policy: 'Policy: ', auto: 'automatic',
      qualityFirst: 'quality-first', switched: 'switched to: ', sessionOnly: 'this session only',
    },
  },
  'zh-CN': {
    title: '选择模型',
    subtitle: '↑/↓ 选择模型 · Default 不发送 effort 参数',
    defaultModel: '默认（自动路由）',
    automaticRouting: '自动路由',
    deepseekOfficial: 'DeepSeek（官方 API）',
    bailian: '百炼 DashScope',
    openaiOfficial: 'OpenAI（官方 API）',
    other: '其他',
    context: (value) => `${value} 上下文`,
    effortControl: (value) => `Effort：${value} · ←/→ 调节`,
    effortDefault: 'Default',
    noKey: '无 key',
    noAvailable: '当前没有可用的模型 key：配置 providerKeys 或环境变量后可用',
    refreshing: '正在从提供商实时拉取开放模型…',
    refreshed: (count) => `已实时更新模型列表（${count} 个可用）`,
    refreshPartial: (succeeded, failed) => `已更新 ${succeeded} 个提供商，${failed} 个离线或失败（已回退缓存/目录）`,
    refreshFallback: '离线或接口拉取失败 · 显示缓存/内置目录模型',
    footer: 'Enter 保存 · s 仅本次会话 · r 刷新 · Esc 取消',
    hidden: (count) => `… ${count} 个未显示`,
    tags: {
      auto: (policy, model) => `自动路由 · ${policy} · 基线 ${model}`,
      strongestReasoning: '推理最强', strongest: '最强', reasoning: '推理', balanced: '均衡', fast: '快速',
      discovered: '动态发现 · 手动使用', custom: '自定义模型',
    },
    command: {
      model: '模型：', locked: '已锁定', automatic: (routing) => `（自动 · ${routing}）`,
      routing: '路由：', policy: '策略：', auto: '自动',
      qualityFirst: 'quality-first', switched: '已切换到：', sessionOnly: '仅本次会话',
    },
  },
};

export interface KeysUiStrings {
  title: string;
  subtitle: string;
  scope: (scope: 'global' | 'project') => string;
  footer: (scope: string) => string;
  inputFooter: string;
  customFooter: string;
  customStep: (step: number, prompt: string) => string;
  customPrompts: [string, string, string];
  chooseModel: (count: number) => string;
  hiddenModels: (count: number) => string;
  enterPrompt: (provider: string) => string;
  enterGenericPrompt: string;
  endpointPrompt: (provider: string, current: string) => string;
  endpointSaved: (provider: string, scope: string, connection: string) => string;
  endpointCleared: (provider: string, scope: string, connection: string) => string;
  endpointDefault: (provider: string, scope: string, connection: string) => string;
  endpointInvalid: string;
  cancelNoKey: string;
  saving: string;
  testing: string;
  saved: (provider: string, scope: string, connection: string) => string;
  deleted: (provider: string) => string;
  notConfigured: (provider: string) => string;
  saveFailed: (reason: string) => string;
  deleteFailed: (reason: string) => string;
  connectionOk: string;
  connectionFailed: (reason: string) => string;
  toolVerificationFailed: string;
  notSet: string;
  apiKeyEmpty: string;
  probingModels: string;
  modelsFound: (count: number) => string;
  noModelsFound: string;
  modelNameEmpty: string;
  modelChoiceOutOfRange: (count: number) => string;
}

export const KEYS_UI: Record<Lang, KeysUiStrings> = {
  en: {
    title: 'API keys',
    subtitle: 'Keys are stored in the local config file (0600); environment variables take priority. Enter key · e endpoint · d delete',
    scope: (scope) => scope === 'global' ? 'Global' : 'Project',
    footer: (scope) => `Scope: ${scope} (g/p toggle) · Enter key · e endpoint · d delete · Esc close`,
    inputFooter: 'Enter save · Esc cancel',
    customFooter: 'Enter continue · Esc cancel',
    customStep: (step, prompt) => `Custom OpenAI-compatible · step ${step}/3: ${prompt}`,
    customPrompts: [
      'Base URL (OpenAI-compatible root URL; empty = infer the official endpoint)',
      'API Key (empty = cancel)',
      'Model name (for example: gpt-5.4 / llama-3.1-70b)',
    ],
    chooseModel: (count) => count ? `Choose a model (1-${count}), or enter a model name` : 'Enter a model name',
    hiddenModels: (count) => `… ${count} more hidden; enter a model name directly`,
    enterPrompt: (provider) => `Enter ${provider} API Key (paste supported)`,
    enterGenericPrompt: 'Enter API Key (paste supported)',
    endpointPrompt: (provider, current) => `Endpoint for ${provider} (current: ${current || 'provider default'}; empty = restore default)`,
    endpointSaved: (provider, scope, connection) => `${provider} endpoint saved (${scope})${connection ? ` · ${connection}` : ''}`,
    endpointCleared: (provider, scope, connection) => `${provider} endpoint restored to default (${scope})${connection ? ` · ${connection}` : ''}`,
    endpointDefault: (provider, scope, connection) => `${provider} keeps the built-in default endpoint (${scope})${connection ? ` · ${connection}` : ''}`,
    endpointInvalid: 'Endpoint must start with http:// or https://',
    cancelNoKey: 'No API Key entered; canceled',
    saving: 'Saving...',
    testing: 'Testing connection...',
    saved: (provider, scope, connection) => `${provider} saved (${scope}, 0600)${connection ? ` · ${connection}` : ''}`,
    deleted: (provider) => `${provider} deleted`,
    notConfigured: (provider) => `${provider} has no configured key`,
    saveFailed: (reason) => `Save failed: ${reason}`,
    deleteFailed: (reason) => `Delete failed: ${reason}`,
    connectionOk: 'connection ✓',
    connectionFailed: (reason) => `connection ⚠ ${reason}`,
    toolVerificationFailed: 'Tool calling verification failed. Check the key or choose another model.',
    notSet: '(not configured)',
    apiKeyEmpty: 'API key cannot be empty',
    probingModels: 'Discovering provider models...',
    modelsFound: (count) => `Found ${count} models; pick a number or enter a model name`,
    noModelsFound: 'Could not fetch model list; enter a model name manually',
    modelNameEmpty: 'Model name cannot be empty',
    modelChoiceOutOfRange: (count) => `Number out of range (1-${count}); or enter a model name`,
  },
  'zh-CN': {
    title: 'API 密钥',
    subtitle: '密钥只保存在本地配置文件（0600），环境变量优先。Enter 配 key · e 配端点 · d 删除',
    scope: (scope) => scope === 'global' ? '全局' : '项目级',
    footer: (scope) => `作用域：${scope}（g/p 切换） · Enter 配 key · e 配端点 · d 删除 · Esc 关闭`,
    inputFooter: 'Enter 保存 · Esc 取消',
    customFooter: 'Enter 下一步 · Esc 取消',
    customStep: (step, prompt) => `自定义 OpenAI 兼容配置 · 步骤 ${step}/3：${prompt}`,
    customPrompts: [
      'Base URL（OpenAI 兼容根路径，留空 = 自动推导官方端点）',
      'API Key（留空 = 取消）',
      '模型名（如 gpt-5.4 / llama-3.1-70b）',
    ],
    chooseModel: (count) => count ? `选择模型（序号 1-${count}，或直接输入模型名）` : '请输入模型名',
    hiddenModels: (count) => `… 其余 ${count} 个未显示，可直接输入模型名`,
    enterPrompt: (provider) => `输入 ${provider} API Key（支持粘贴）`,
    enterGenericPrompt: '输入 API Key（支持粘贴）',
    endpointPrompt: (provider, current) => `输入 ${provider} API 端点（当前：${current || '厂商默认'}，留空 = 恢复默认）`,
    endpointSaved: (provider, scope, connection) => `${provider} 端点已保存（${scope}）${connection ? ` · ${connection}` : ''}`,
    endpointCleared: (provider, scope, connection) => `${provider} 端点已恢复默认（${scope}）${connection ? ` · ${connection}` : ''}`,
    endpointDefault: (provider, scope, connection) => `${provider} 使用内置默认端点（${scope}）${connection ? ` · ${connection}` : ''}`,
    endpointInvalid: '端点需以 http:// 或 https:// 开头',
    cancelNoKey: '未输入 API Key，已取消',
    saving: '保存中...',
    testing: '测试连接中...',
    saved: (provider, scope, connection) => `${provider} 已保存（${scope}，0600）${connection ? ` · ${connection}` : ''}`,
    deleted: (provider) => `${provider} 已删除`,
    notConfigured: (provider) => `${provider} 未配置 key`,
    saveFailed: (reason) => `保存失败：${reason}`,
    deleteFailed: (reason) => `删除失败：${reason}`,
    connectionOk: '连通性 ✓',
    connectionFailed: (reason) => `连通性 ⚠ ${reason}`,
    toolVerificationFailed: '工具调用验证失败。请检查密钥，或更换模型。',
    notSet: '(未配置)',
    apiKeyEmpty: 'API key 不能为空',
    probingModels: '正在探测厂商模型清单…',
    modelsFound: (count) => `发现 ${count} 个模型，可按序号选择（或直接输入模型名）`,
    noModelsFound: '未获取到模型清单，请手动输入模型名',
    modelNameEmpty: '模型名不能为空',
    modelChoiceOutOfRange: (count) => `序号超出范围（1-${count}），或直接输入模型名`,
  },
};

export interface SecurityUiStrings {
  title: string;
  subtitle: string;
  notGitRepo: string;
  hookState: (state: 'missing' | 'ours' | 'foreign') => string;
  hookLine: (state: string) => string;
  trackedSensitive: (files: string[]) => string;
  noTrackedSensitive: string;
  footer: string;
  menuScan: string;
  menuInspect: string;
  menuReinstall: string;
  menuInstall: string;
  menuUninstall: string;
  inspectNotice: string;
  installing: string;
  installSuccess: (action: string, path: string) => string;
  foreignHook: string;
  installFailed: (reason: string) => string;
  uninstalling: string;
  uninstallSuccess: (path: string) => string;
  uninstallFailed: (reason: string) => string;
  scanning: string;
  scanFailed: (reason: string) => string;
  scanHits: (count: number, hits: string) => string;
  scanClean: string;
  busy: string;
}

export const SECURITY_UI: Record<Lang, SecurityUiStrings> = {
  en: {
    title: 'Security', subtitle: 'Pre-commit checks scan staged content and block suspected secrets',
    notGitRepo: 'Not a git repository — hook not applicable',
    hookState: (state) => state === 'missing' ? 'not installed' : state === 'ours' ? 'installed (shenlan)' : 'existing hook (not shenlan; preserved)',
    hookLine: (state) => `  pre-commit hook: ${state}`,
    trackedSensitive: (files) => `  ⚠ Tracked sensitive config: ${files.join(', ')} (consider git rm --cached)`,
    noTrackedSensitive: '  Tracked sensitive config files: none',
    footer: '↑/↓ select · Enter run · Esc close',
    menuScan: 'Scan staged content again',
    menuInspect: 'Inspect existing hook (preserve; do not overwrite)',
    menuReinstall: 'Reinstall hook', menuInstall: 'Install pre-commit hook', menuUninstall: 'Uninstall hook',
    inspectNotice: 'Existing hook preserved; merge the security check manually if needed',
    installing: 'Installing...',
    installSuccess: (action, path) => `✓ Hook ${action} (${path})`,
    foreignHook: '⚠ Existing non-shenlan hook was not overwritten',
    installFailed: (reason) => `⚠ Install failed: ${reason}`,
    uninstalling: 'Uninstalling...',
    uninstallSuccess: (path) => `✓ Hook uninstalled (${path})`,
    uninstallFailed: (reason) => `⚠ Not uninstalled: ${reason}`,
    scanning: 'Scanning staged content...',
    scanFailed: (reason) => `⚠ ${reason}`,
    scanHits: (count, hits) => `⚠ ${count} suspected secret(s): ${hits}`,
    scanClean: '✓ No suspected secrets found',
    busy: 'running...',
  },
  'zh-CN': {
    title: '安全检查', subtitle: '提交时由 pre-commit 钩子扫描暂存内容，拦截疑似密钥',
    notGitRepo: '当前目录不是 git 仓库 — 钩子不适用',
    hookState: (state) => state === 'missing' ? '未安装' : state === 'ours' ? '已安装（shenlan）' : '已存在（非 shenlan，未覆盖）',
    hookLine: (state) => `  pre-commit 钩子：${state}`,
    trackedSensitive: (files) => `  ⚠ 已跟踪敏感配置：${files.join(', ')}（建议 git rm --cached）`,
    noTrackedSensitive: '  已跟踪敏感配置文件：无',
    footer: '↑/↓ 选择 · Enter 执行 · Esc 关闭',
    menuScan: '重新扫描（暂存区）',
    menuInspect: '查看（保留现有钩子，不覆盖）',
    menuReinstall: '重装钩子', menuInstall: '安装 pre-commit 钩子', menuUninstall: '卸载钩子',
    inspectNotice: '已保留现有钩子（不覆盖），可手动合并安全检查逻辑',
    installing: '安装中...',
    installSuccess: (action, path) => `✓ 钩子已${action}（${path}）`,
    foreignHook: '⚠ 已有非 shenlan 钩子，未覆盖',
    installFailed: (reason) => `⚠ 安装失败：${reason}`,
    uninstalling: '卸载中...',
    uninstallSuccess: (path) => `✓ 钩子已卸载（${path}）`,
    uninstallFailed: (reason) => `⚠ 未卸载：${reason}`,
    scanning: '扫描暂存区...',
    scanFailed: (reason) => `⚠ ${reason}`,
    scanHits: (count, hits) => `⚠ 发现 ${count} 处疑似密钥：${hits}`,
    scanClean: '✓ 未发现疑似密钥',
    busy: '运行中...',
  },
};

export interface SecurityCommandUiStrings {
  usage: string[];
  noRepository: string;
  hookStatus: (state: string) => string;
  path: (path: string) => string;
  trackedHeader: string;
  noTracked: string;
  installSuccess: (path: string) => string;
  installExisting: (path: string) => string;
  notOurs: (path: string) => string;
  nothingToUninstall: (reason: string) => string;
  removeSuccess: (path: string) => string;
  scanError: (reason: string) => string;
  scanBlocked: string;
  scanClean: string;
  hookTimeout: string;
  hookMissing: string;
}

export const SECURITY_COMMAND_UI: Record<Lang, SecurityCommandUiStrings> = {
  en: {
    usage: [
      'Usage:', '  shenlan security status', '  shenlan security install', '  shenlan security uninstall',
      '  shenlan security scan --staged', '  shenlan security scan --path <file>',
    ],
    noRepository: '  Not a git repository — pre-commit hook not applicable.',
    hookStatus: (state) => `  pre-commit hook: ${state}`,
    path: (path) => `  path: ${path}`,
    trackedHeader: '  ⚠ Tracked sensitive config files (consider git rm --cached):',
    noTracked: '  Tracked sensitive files: none',
    installSuccess: (path) => `  ✓ shenlan pre-commit hook installed: ${path}`,
    installExisting: (path) => `  ⚠ ${path} already contains a non-shenlan hook; it was not overwritten.\n  Run /security in shenlan or merge the secret check manually.`,
    notOurs: (path) => `  ⚠ ${path} was not installed by shenlan; it was not removed.`,
    nothingToUninstall: (reason) => `  Nothing to uninstall (${reason}).`,
    removeSuccess: (path) => `  ✓ shenlan pre-commit hook removed: ${path}`,
    scanError: (reason) => `  Security scan: ${reason}`,
    scanBlocked: '  ⚠ Suspected secrets were blocked. Remove them before committing (use git commit --no-verify only for a confirmed false positive).',
    scanClean: '  ✓ No suspected secrets found',
    hookTimeout: 'shenlan-security-hook: scan timed out (10s) - skipped',
    hookMissing: 'shenlan-security-hook: shenlan not found - skipped (run /security to inspect)',
  },
  'zh-CN': {
    usage: [
      '用法：', '  shenlan security status', '  shenlan security install', '  shenlan security uninstall',
      '  shenlan security scan --staged', '  shenlan security scan --path <file>',
    ],
    noRepository: '  当前目录不是 git 仓库 — 不适用 pre-commit 钩子。',
    hookStatus: (state) => `  pre-commit 钩子：${state}`,
    path: (path) => `  路径：${path}`,
    trackedHeader: '  ⚠ 仓库已跟踪敏感配置文件（建议 git rm --cached 移除）：',
    noTracked: '  已跟踪敏感文件：无',
    installSuccess: (path) => `  ✓ shenlan pre-commit 钩子已安装：${path}`,
    installExisting: (path) => `  ⚠ ${path} 已存在非 shenlan 钩子，未覆盖。\n  可在 shenlan 内运行 /security 查看，或手动合并安全检查。`,
    notOurs: (path) => `  ⚠ ${path} 不是 shenlan 安装的钩子，未删除。`,
    nothingToUninstall: (reason) => `  无需卸载（${reason}）。`,
    removeSuccess: (path) => `  ✓ shenlan pre-commit 钩子已移除：${path}`,
    scanError: (reason) => `  安全扫描：${reason}`,
    scanBlocked: '  ⚠ 疑似密钥已拦截 — 请移除后再提交（确认误报时可用 git commit --no-verify 绕过）。',
    scanClean: '  ✓ 未发现疑似密钥',
    hookTimeout: 'shenlan-security-hook：扫描超时（10 秒），已跳过',
    hookMissing: 'shenlan-security-hook：未找到 shenlan，已跳过（运行 /security 查看）',
  },
};

export interface OnboardingUiStrings {
  stepOne: string;
  keySubtitle: string;
  backToWelcome: string;
  setupComplete: (provider: string, masked: string) => string;
  quickStart: string;
  modelTip: string;
  goalTip: string;
  securityTip: string;
  keysTip: string;
  helpTip: string;
  begin: string;
  welcome: string;
  description: string;
  configureKey: string;
  providers: string;
  envPriority: string;
  startOrSkip: string;
  tagline: string;
  finishedNotice: string;
}

export const ONBOARDING_UI: Record<Lang, OnboardingUiStrings> = {
  en: {
    stepOne: 'Step 1 · Configure an API key',
    keySubtitle: 'Keys are stored in the local config file (0600); environment variables take priority. Esc returns to welcome',
    backToWelcome: 'Esc returns to welcome',
    setupComplete: (provider, masked) => `✓ Setup complete${provider ? ` (${provider} ${masked})` : ''}`,
    quickStart: 'Quick start:',
    modelTip: '/model     Switch model (automatic routing / manual lock)',
    goalTip: '/goal      Long-running task goal mode (/goal <verifiable goal>)',
    securityTip: '/security  Pre-commit secret checks',
    keysTip: '/keys      Configure API keys at any time',
    helpTip: '/help      Show all commands',
    begin: '[Enter] Start using Shenlan',
    welcome: '⚡ Welcome to shenlan',
    description: 'An AI coding assistant in your terminal (private distribution · bring your API key · keys stay local)',
    configureKey: 'Set up an API key to get started:',
    providers: 'Supports DeepSeek / Qwen / OpenAI / custom OpenAI-compatible APIs; saved in ~/.shenlan/config.json (0600)',
    envPriority: 'Environment variables (for example DEEPSEEK_API_KEY) take priority',
    startOrSkip: '[Enter] Configure  ·  [Esc] Skip (run /keys later)',
    tagline: 'shenlan is an AI coding assistant for file operations, code search, shell commands, web search, and sub-agents.',
    finishedNotice: 'Setup complete. Welcome to shenlan! Run /help to see all commands.',
  },
  'zh-CN': {
    stepOne: '第 1 步 · 配置 API Key',
    keySubtitle: '密钥只保存在本地配置文件（0600），环境变量优先。Esc 返回欢迎页',
    backToWelcome: 'Esc 返回欢迎页',
    setupComplete: (provider, masked) => `✓ 配置完成${provider ? `（${provider} ${masked}）` : ''}`,
    quickStart: '快速上手：',
    modelTip: '/model     切换模型（自动路由 / 手动锁定）',
    goalTip: '/goal      长任务目标模式（/goal <可验证目标>）',
    securityTip: '/security  提交时安全检查（pre-commit 钩子）',
    keysTip: '/keys      随时重新配置 API Key',
    helpTip: '/help      查看全部命令',
    begin: '[Enter] 开始使用',
    welcome: '⚡ 欢迎使用 shenlan',
    description: '终端里的 AI 编程助手（私有分发 · 自带 API Key · 密钥仅存本地）',
    configureKey: '首次使用只需配置 API Key：',
    providers: '支持 DeepSeek / qwen / OpenAI / 自定义 OpenAI 兼容接口，写入 ~/.shenlan/config.json（0600）',
    envPriority: '环境变量（如 DEEPSEEK_API_KEY）优先级更高',
    startOrSkip: '[Enter] 开始配置  ·  [Esc] 跳过（随时用 /keys 配置）',
    tagline: 'shenlan 为 AI 编程助手：文件操作、代码搜索、shell 执行、联网搜索、子代理分解。',
    finishedNotice: '配置完成，欢迎使用 shenlan！输入 /help 查看全部命令',
  },
};

export interface HelpUiStrings {
  title: (version: string) => string;
  interactive: string;
  update: string;
  setup: string;
  continue: string;
  resume: string;
  acp: string;
  run: string;
  readonly: string;
  runPlan: string;
  mcp: string;
  skills: string;
  skillInstall: string;
  security: string;
  audit: string;
  cleanup: string;
  trash: string;
  connections: string;
  config: string;
}

export const HELP_UI: Record<Lang, HelpUiStrings> = {
  en: {
    title: (version) => `shenlan v${version}`,
    interactive: 'interactive TUI REPL', setup: 'first-time setup wizard', continue: 'resume last session',
    update: 'upgrade the npm global installation',
    resume: 'resume specific session', acp: 'serve editor chats over ACP v1',
    run: 'single task (headless)', readonly: 'read-only single task',
    runPlan: 'execute a saved plan file (headless)',
    mcp: 'manage MCP servers', skills: 'list installed skills',
    skillInstall: 'install a Skill from a GitHub repository', security: 'pre-commit secret scan',
    audit: 'action audit events (recent 20)', cleanup: 'clean snapshots, expired trash, and temp refs',
    trash: 'list, restore, or empty project trash',
    connections: 'configure API model connections', config: 'view/change config (same as /config)',
  },
  'zh-CN': {
    title: (version) => `深蓝 shenlan v${version}`,
    interactive: '交互式 TUI 对话', setup: '首次配置向导', continue: '继续最近会话',
    update: '升级 npm 全局安装的深蓝',
    resume: '继续指定会话', acp: '通过 ACP v1 接入编辑器对话',
    run: '单次无界面任务', readonly: '单次只读任务',
    runPlan: '按已保存的计划文件执行无界面任务',
    mcp: '管理 MCP servers', skills: '列出已安装 skills',
    skillInstall: '从 GitHub 仓库安装 Skill', security: 'pre-commit 疑似密钥扫描',
    audit: '查看最近 20 条操作审计', cleanup: '清理快照、超期回收站与临时引用',
    trash: '查看、恢复或清空项目回收站',
    connections: '配置模型 API 连接', config: '查看或修改配置（同 /config）',
  },
};

export interface SlashUiStrings {
  descriptions: Record<string, string>;
  overflow: (direction: 'up' | 'down', count: number) => string;
}

export const SLASH_UI: Record<Lang, SlashUiStrings> = {
  en: {
    descriptions: {
      '/help': 'Show command help', '/h': 'Show command help', '/model': 'Switch model',
      '/keys': 'Manage API keys (masked; global/project)', '/security': 'Pre-commit security checks',
      '/goal': 'Long-running task goal (/goal <goal>, pause|resume|clear)', '/mcp': 'Manage MCP servers',
      '/a': 'View agents or run subtasks in parallel',
      '/skills': 'List installed skills', '/memory': 'Browse local memory (edit, delete, or open)',
      '/config': 'View or change settings (get|set|unset; Tab completes keys)',
      '/permissions': 'List and manage scoped permissions', '/sessions': 'List sessions',
      '/status': 'Show current session status', '/plan': 'Plan mode and save plans',
      '/agents': 'View agents or run subtasks in parallel', '/cost': 'Show this session token usage and API calls',
      '/update': 'Check for a Shenlan CLI update',
      '/context': 'Context breakdown and compaction threshold', '/compact': 'Compact context manually',
      '/verbose': 'Toggle compact/verbose execution output (/verbose [on|off])',
      '/undo': 'Restore the previous snapshot', '/pitfall': 'View, add, or import pitfalls',
      '/trash': 'Manage the snapshot trash', '/temp': 'Show snapshot count', '/audit': 'Session and model audit',
      '/cleanup': 'Remove snapshot files', '/clear': 'Clear the session', '/stop': 'Stop the current task',
      '/queue': 'View, resume, or clear queued messages', '/quit': 'Exit', '/exit': 'Exit', '/q': 'Exit',
    },
    overflow: (direction, count) => `${direction === 'up' ? '↑' : '↓'} ${count} more`,
  },
  'zh-CN': {
    descriptions: {
      '/help': '显示命令帮助', '/h': '显示命令帮助', '/model': '切换模型',
      '/keys': '管理 API Key（掩码显示，全局/项目级）', '/security': '提交时安全检查（pre-commit 钩子）',
      '/goal': '长任务目标模式（/goal <目标>，pause|resume|clear）', '/mcp': '管理 MCP servers',
      '/skills': '列出已安装 skills', '/memory': '查看本地记忆（edit 编辑 / rm 删除 / open 打开目录）',
      '/config': '查看或修改配置（get|set|unset，Tab 补全键路径）',
      '/permissions': '查看和管理会话、项目及用户权限', '/sessions': '列出会话',
      '/status': '查看当前会话状态', '/plan': '计划模式与计划落盘',
      '/agents': '查看 Agents 面板或并行运行子任务', '/a': '查看 Agents 面板或并行运行子任务', '/cost': '查看本会话 Token 用量和 API 调用数',
      '/update': '立即检查 shenlan CLI 新版本',
      '/context': '上下文构成与压缩阈值', '/compact': '手动压缩上下文',
      '/verbose': '切换执行过程输出详略（/verbose [on|off]）',
      '/undo': '撤销快照恢复', '/pitfall': '查看、添加或导入坑记录',
      '/trash': '回收站管理', '/temp': '查看快照数量', '/audit': '会话与模型审计',
      '/cleanup': '清理快照文件', '/clear': '清空会话', '/stop': '停止当前任务',
      '/queue': '查看、恢复或清空待发送消息', '/quit': '退出', '/exit': '退出', '/q': '退出',
    },
    overflow: (direction, count) => `${direction === 'up' ? '↑' : '↓'} 还有 ${count} 个`,
  },
};

export function slashDescriptions(language?: unknown): Record<string, string> {
  return SLASH_UI[langOf(language)].descriptions;
}

export interface ReplUiStrings {
  help: string;
  queueUsage: string;
  checkingUpdates: string;
  updateFailed: (reason: string) => string;
  mcpError: (reason: string) => string;
  goal: {
    active: string;
    paused: string;
    completed: string;
    status: (state: string, text: string) => string;
    unsetUsage: string;
    unset: string;
    pausedNotice: string;
    alreadyActive: string;
    cleared: string;
    busySet: string;
    busyResume: string;
    resumePrompt: (text: string) => string;
  };
  plan: {
    saved: (file: string, steps: number) => string;
    wait: string;
    normal: string;
    planMode: string;
    implement: string;
    stay: string;
    unavailable: string;
    approved: (mode: string) => string;
    feedback: (text: string) => string;
    scopeChanged: string;
  };
  memory: {
    auto: (enabled: boolean, file: string) => string;
    waitForDelete: string;
    usageRm: string;
    notFound: (name: string) => string;
    openingDirectory: string;
    directoryOpened: (path: string) => string;
    openFailed: (reason: string) => string;
    usageEdit: string;
    opening: (name: string) => string;
    opened: (name: string) => string;
    noMemories: string;
    globalLocation: string;
    projectLocation: string;
    error: string;
    unknownError: string;
    deleted: (file: string, scope: string) => string;
    deleteNotFound: (name: string) => string;
  };
  permissions: {
    revokeSuccess: (id: string) => string;
    revokeMissing: string;
    revokeFailed: string;
    usage: string;
    mode: (label: string, mode: string, description: string) => string;
    modeDescription: (mode: string) => string;
    allow: (values: string) => string;
    deny: (values: string) => string;
    grant: (id: string, kind: string) => string;
    cwd: (cwd: string) => string;
    revokeTip: string;
    none: string;
    savedGrantReadError: string;
    savedGrantExecutableChanged: string;
    autoUnavailable: string;
  };
  notices: {
    pitfallHit: (title: string, hits: number) => string;
    pitfallEscalation: (title: string, hits: number) => string;
    compressionThrash: string;
    contextCompacted: string;
    contextCleared: string;
    backgroundTask: (success: boolean, goal: string) => string;
    shellTask: (event: ShellTaskEvent) => string;
    outputBudgetFallback: (maxTokens: number) => string;
    providerFailover: (model: string) => string;
    toolCallTruncatedRetry: (current: number, next: number) => string;
    toolCallTruncatedLimit: (limit: number) => string;
    emptyReasoningRetry: (current: number, reasoningChars: number, next: number) => string;
    emptyReasoningLimit: (limit: number) => string;
    responseContinuationLimit: (count: number) => string;
    emptyReplyRetry: string;
    emptyReplyNoOutput: string;
    goalNoProgress: string;
    goalCompleting: string;
    repeatedToolsNoProgress: string;
    savedShellGrant: (id: string) => string;
    saveShellGrantFailed: string;
    permissionSaved: (id: string, scope: string) => string;
    permissionSaveFailed: string;
    trustedPlanMcpSaved: (tool: string) => string;
    trustedPlanMcpFailed: string;
    preferenceLearned: (scope: 'user' | 'project', id: string, behavior: string) => string;
    preferenceConflict: (key: string, id: string, behavior: string) => string;
  };
  sessionsNone: string;
  cost: {
    session: (input: string, output: string, total: string, calls: number) => string;
    model: (model: string, input: string, output: string, calls: number) => string;
    noUsage: string;
  };
  undo: { none: string; restored: (file: string) => string; failed: string };
  pitfall: {
    added: (title: string) => string;
    empty: string;
    none: string;
    imported: (count: number, skipped: number) => string;
  };
  trash: { emptied: (count: number) => string; items: (count: number) => string; empty: string };
  cleanup: (count: number) => string;
  compact: {
    busy: string;
    working: string;
    none: string;
    methodLlm: string;
    methodRule: string;
    done: (method: string, saved: string) => string;
    failed: (reason: string) => string;
  };
  verbose: {
    compact: string;
    verbose: string;
    usage: string;
  };
  agents: {
    starting: string;
    error: (reason: string) => string;
    cannotDecompose: string;
    splitStarting: (count: number) => string;
    taskProgress: (id: number, total: number, goal: string, status: string) => string;
    completedSummary: (successCount: number, total: number, durationMs: number) => string;
    statusStarted: string;
    statusRound: (title: string) => string;
    statusTool: (title: string) => string;
  };
  toolsOverflow: (tools: number, bg: number) => string;
  stopped: string;
  checkingPrices: string;
  priceSyncFailed: (reason: string) => string;
  audit: (sessions: number, model: string) => string;
  temp: { files: (count: number) => string; none: string };
  unknownCommand: (name: string) => string;
  onboardingDone: string;
  config: { mcpError: (reason: string) => string };
}

export const REPL_UI: Record<Lang, ReplUiStrings> = {
  en: {
    help: '  /mcp  /skills  /model  /keys  /security  /goal  /memory  /config\n  /permissions  /plan  /agents  /sessions  /status  /cost  /update\n  /context  /compact  /verbose  /undo  /pitfall  /trash  /cleanup  /clear  /stop\n  /queue [resume|clear]  /help  /quit',
    queueUsage: '  Usage: /queue [resume|clear]',
    checkingUpdates: '  Checking for updates...',
    updateFailed: (reason) => `  Update check failed: ${reason}`,
    mcpError: (reason) => `  MCP error: ${reason}`,
    goal: {
      active: 'running', paused: 'paused', completed: 'completed',
      status: (state, value) => `  goal: ${state} — ${value}\n  /goal pause|resume|clear`,
      unsetUsage: '  No goal set. Usage: /goal <verifiable goal>; /goal pause|resume|clear',
      unset: '  No goal set', pausedNotice: '  Goal paused (Esc interrupts an in-flight task; use /goal resume to continue)',
      alreadyActive: '  Goal is already running', cleared: '  Goal cleared',
      busySet: '  Wait for the active task or queue to finish before setting a goal.',
      busyResume: '  Wait for the active task or queue to finish before resuming a goal.',
      resumePrompt: (text) => `Continue goal: ${text}`,
    },
    plan: {
      saved: (file, steps) => `  Plan saved: ${file} (${steps} steps)`,
      wait: '  Wait for the current task before leaving Plan mode.', normal: '  Mode: AUTO',
      planMode: '  PLAN MODE', implement: 'Your plan is ready. Switch to implementation?', stay: 'Staying in PLAN mode',
      unavailable: '  Plan confirmation did not produce a valid choice. Plan mode is still active.',
      approved: (mode) => `  Implement plan — mode: ${mode}`,
      feedback: (text) => `  Plan feedback: ${text}`,
      scopeChanged: '  The plan scope changed. Plan mode is active while the revised plan awaits approval.',
    },
    memory: {
      auto: (enabled, file) => `  Auto memory: ${enabled ? 'ON' : 'OFF'} (saved to ${file})`,
      waitForDelete: '  Wait for the current task before opening a deletion confirmation.',
      usageRm: '  Usage: /memory rm <name>', notFound: (name) => `  Memory not found: ${name}`,
      openingDirectory: '  ⬡ Opening memory directory...',
      directoryOpened: (path) => `  Opened memory directory: ${path}`,
      openFailed: (reason) => `  Failed to open memory directory: ${reason}`,
      usageEdit: '  Usage: /memory edit <name>', opening: (name) => `  ⬡ Opening memory "${name}"...`,
      opened: (name) => `  Opened memory: ${name} (changes apply to the next message)`,
      noMemories: '  No memories', globalLocation: '  Global: ~/.shenlan/memory/ (.md)',
      projectLocation: '  Project: .shenlan/memory/ (.md)', error: '  Error',
      unknownError: 'unknown error',
      deleted: (file, scope) => `  Memory deleted: ${file} (${scope})`,
      deleteNotFound: (name) => `  Memory not found: ${name}`,
    },
    permissions: {
      revokeSuccess: (id) => `  Revoked command permission ${id}`,
      revokeMissing: '  Command permission ID not found in this project.',
      revokeFailed: '  Could not revoke the command permission.',
      usage: '  /permissions\n  /permissions revoke <id>',
      mode: (label, mode, description) => `  Mode: ${mode === 'auto' ? 'Permission Auto' : label} (${mode} · ${description})`,
      modeDescription: (mode) => mode === 'auto' ? 'safe actions proceed automatically'
        : mode === 'bypassPermissions' ? 'ordinary permission prompts are skipped'
          : mode === 'plan' ? 'read-only planning' : mode,
      allow: (values) => `  Config allow: ${values}`, deny: (values) => `  Config deny: ${values}`,
      grant: (id, kind) => `  ${id} (${kind})`, cwd: (value) => `  cwd ${value}`,
      revokeTip: '  Revoke with /permissions revoke <id>', none: '  No saved project command permissions.',
      savedGrantReadError: 'Saved Shell permissions could not be read or validated. Check /permissions.',
      savedGrantExecutableChanged: 'The executable for a saved Shell permission changed. Review it in /permissions.',
      autoUnavailable: 'Auto could not assess this action. Your confirmation is required.',
    },
    notices: {
      pitfallHit: (title, hits) => `  Pitfall matched: ${title} (hits=${hits})`,
      pitfallEscalation: (title, hits) => `  Pitfall “${title}” matched ${hits} times; consider raising its severity to hard (/pitfall)`,
      compressionThrash: '  Repeated context compaction detected. Start a new session or run /clear.',
      contextCompacted: '  Context compacted. Run /context for details.',
      contextCleared: 'Context cleared — new session, ready for input',
      backgroundTask: (success, goal) => `${success ? '✓' : '✗'} Background task: ${goal} (${success ? 'completed' : 'failed'})`,
      shellTask: event => `Background command ${event.id}: ${event.status === 'killed' ? 'cancelled' : event.status}${'exitCode' in event && event.exitCode !== null ? ` (exit ${event.exitCode})` : ''}`,
      outputBudgetFallback: (maxTokens) => `  The endpoint rejected the increased output budget; retried with max_tokens=${maxTokens}.`,
      providerFailover: (model) => `  Primary provider failed; switched to ${model} for a retry.`,
      toolCallTruncatedRetry: (current, next) => `  Tool call was truncated at max_tokens=${current}; increased the output budget to ${next} and retrying.`,
      toolCallTruncatedLimit: (limit) => `  Tool call was truncated at max_tokens and the model limit (${limit}) was reached. Run /compact or switch to a model with a higher output limit.`,
      emptyReasoningRetry: (current, reasoningChars, next) => `  Output was truncated at max_tokens=${current}${reasoningChars > 0 ? ` (reasoning used about ${reasoningChars} characters)` : ''}; increased the output budget to ${next} and retrying.`,
      emptyReasoningLimit: (limit) => `  Reasoning used the output budget and the model limit (${limit}) was reached. Increase model.maxOutputTokens (/model), run /compact, or switch to a non-reasoning model.`,
      responseContinuationLimit: (count) => `  Response exceeded the continuation limit (${count}); keeping the output received so far.`,
      emptyReplyRetry: '  The model returned an empty response; retrying once.',
      emptyReplyNoOutput: '  The model returned an empty response. This run produced no output.',
      goalNoProgress: '  The goal made no progress for 3 rounds and was paused. Run /goal resume to continue.',
      goalCompleting: '  Goal completed. The model is preparing a final summary.',
      repeatedToolsNoProgress: '  Repeated tool calls made no progress for 6 rounds after correction; stopped. Try a different approach or run /clear.',
      savedShellGrant: (id) => `  Saved project Shell permission ${id}`,
      saveShellGrantFailed: '  Could not save or validate the Shell permission. Confirm the command again.',
      permissionSaved: (id, scope) => `Permission rule saved ${id} (${scope})`,
      permissionSaveFailed: 'The permission rule could not be saved.',
      trustedPlanMcpSaved: (tool) => `  Trusted ${tool} as read-only in Plan mode (saved globally)`,
      trustedPlanMcpFailed: '  Could not save global Plan MCP trust; allowing this call once.',
      preferenceLearned: (scope, id, behavior) =>
        `  Learned ${scope} preference (${id}): ${behavior}. Use /memory preferences, /memory correct ${id} <behavior>, or /memory forget ${id} to manage.`,
      preferenceConflict: (key, id, behavior) =>
        `  Collaboration preference conflict for ${key} (${id}); kept "${behavior}". Use /memory correct ${id} <behavior> or /memory forget ${id} to update.`,
    },
    sessionsNone: '  None',
    cost: {
      session: (input, output, total, calls) => `  Session: ${input} input + ${output} output = ${total} tokens · ${calls} calls`,
      model: (model, input, output, calls) => `  ${model}: ${input} input + ${output} output · ${calls} calls`,
      noUsage: '  No token usage has been reported by an API in this session.',
    },
    undo: { none: '  None', restored: (file) => `  Restored: ${file}`, failed: '  Failed' },
    pitfall: {
      added: (title) => `  Added: ${title}`, empty: '  Empty entry', none: '  None',
      imported: (count, skipped) => `  Imported ${count} pitfall(s)${skipped > 0 ? `, skipped ${skipped} duplicate title(s)` : ''} from CLAUDE.md/AGENTS.md`,
    },
    trash: { emptied: (count) => `  Emptied ${count} files`, items: (count) => `  ${count} items`, empty: '  Empty' },
    cleanup: (count) => `  Cleaned ${count}`,
    compact: {
      busy: '  Agent is running; compact after the task finishes.',
      working: '  ⬡ working...',
      none: '  Nothing to compact (no compressible middle section yet).',
      methodLlm: 'LLM summary',
      methodRule: 'rule summary',
      done: (method, saved) => `  Context compacted (${method}, freed ~${saved} tokens). Run /context for details.`,
      failed: (reason) => `  Compaction failed: ${reason}`,
    },
    verbose: {
      compact: '  Execution output: compact (milestones first, exploration folded). Use /verbose on for full tool logs.',
      verbose: '  Execution output: verbose (showing every tool call). Use /verbose off to return to compact mode.',
      usage: '  Usage: /verbose [on|off|compact|verbose]',
    },
    agents: {
      starting: '  ⬡ Decomposing and running sub-agents...',
      error: (reason) => `  Agent error: ${reason}`,
      cannotDecompose: 'Task cannot be decomposed — try providing numbered sub-tasks (e.g. "1. Analyze frontend 2. Analyze backend")',
      splitStarting: (count) => `Split into ${count} sub-tasks; starting them in parallel.`,
      taskProgress: (id, total, goal, status) => `Task ${id}/${total} · ${goal}: ${status}`,
      completedSummary: (successCount, total, durationMs) => `## ${successCount}/${total} sub-tasks completed in ${formatDuration(durationMs, 'en')}\n\n`,
      statusStarted: 'started',
      statusRound: (title) => `${title} in progress`,
      statusTool: (title) => `working on ${title}`,
    },
    toolsOverflow: (tools, bg) => bg === 0
      ? `${tools} ${tools === 1 ? 'tool' : 'tools'} running`
      : `${[
        tools > 0 ? `${tools} ${tools === 1 ? 'tool' : 'tools'}` : '',
        bg > 0 ? `${bg} ${bg === 1 ? 'background task' : 'background tasks'}` : '',
      ].filter(Boolean).join(' / ')} running`,
    stopped: '  Stopped', checkingPrices: '  ⬡ Checking official prices...',
    priceSyncFailed: (reason) => `  Price sync failed: ${reason}`,
    audit: (sessions, model) => `  Sessions: ${sessions}  Model: ${model}`,
    temp: { files: (count) => `  ${count} files`, none: '  None' },
    unknownCommand: (name) => `  Unknown: ${name}. /help`,
    onboardingDone: 'Setup complete. Welcome to shenlan! Run /help to see all commands.',
    config: { mcpError: (reason) => `  MCP error: ${reason}` },
  },
  'zh-CN': {
    help: '  /mcp  /skills  /model  /keys  /security  /goal  /memory  /config\n  /permissions  /plan  /agents  /sessions  /status  /cost  /update\n  /context  /compact  /verbose  /undo  /pitfall  /trash  /cleanup  /clear  /stop\n  /queue [resume|clear]  /help  /quit',
    queueUsage: '  用法：/queue [resume|clear]',
    checkingUpdates: '  正在检查更新...',
    updateFailed: (reason) => `  更新检查失败：${reason}`,
    mcpError: (reason) => `  MCP 错误：${reason}`,
    goal: {
      active: '执行中', paused: '已暂停', completed: '已完成',
      status: (state, value) => `  目标：${state} — ${value}\n  /goal pause|resume|clear`,
      unsetUsage: '  未设置目标。用法：/goal <可验证目标>；/goal pause|resume|clear',
      unset: '  未设置目标', pausedNotice: '  目标已暂停（在途任务可 Esc 中断，/goal resume 继续）',
      alreadyActive: '  目标已在执行中', cleared: '  目标已清除',
      busySet: '  当前任务或队列运行中，请等待后再设置目标',
      busyResume: '  当前任务或队列运行中，请等待后再恢复目标',
      resumePrompt: (text) => `继续执行目标：${text}`,
    },
    plan: {
      saved: (file, steps) => `  计划已保存：${file}（${steps} 步）`,
      wait: '  请等待当前任务结束后再退出 Plan 模式。', normal: '  模式：AUTO',
      planMode: '  计划模式', implement: '计划已就绪，要切换到实施吗？', stay: '继续留在计划模式',
      unavailable: '  未收到有效的实施确认，仍留在 Plan 模式。',
      approved: (mode) => `  实施计划 — 模式：${mode}`,
      feedback: (text) => `  计划修改意见：${text}`,
      scopeChanged: '  计划范围有变更，已回到 Plan 模式，等待确认修订后的计划。',
    },
    memory: {
      auto: (enabled, file) => `  自动记忆：${enabled ? '开启' : '关闭'}（已写入 ${file}）`,
      waitForDelete: '  请等待当前任务结束后再打开删除确认。',
      usageRm: '  用法：/memory rm <name>', notFound: (name) => `  未找到记忆：${name}`,
      openingDirectory: '  ⬡ 正在打开记忆目录...',
      directoryOpened: (path) => `  已打开记忆目录：${path}`,
      openFailed: (reason) => `  打开记忆目录失败：${reason}`,
      usageEdit: '  用法：/memory edit <name>', opening: (name) => `  ⬡ 正在打开记忆“${name}”...`,
      opened: (name) => `  已打开记忆：${name}（外部编辑后下一条消息生效）`,
      noMemories: '  暂无记忆', globalLocation: '  全局：~/.shenlan/memory/（.md）',
      projectLocation: '  项目：.shenlan/memory/（.md）', error: '  错误',
      unknownError: '未知错误',
      deleted: (file, scope) => `  已删除记忆：${file}（${scope}）`,
      deleteNotFound: (name) => `  未找到记忆：${name}`,
    },
    permissions: {
      revokeSuccess: (id) => `  已撤销命令权限 ${id}`,
      revokeMissing: '  当前项目未找到该命令权限 ID。', revokeFailed: '  撤销命令权限失败。',
      usage: '  /permissions\n  /permissions revoke <id>',
      mode: (label, mode, description) => `  模式：${mode === 'auto' ? '权限 Auto' : label}（${mode} · ${description}）`,
      modeDescription: (mode) => mode === 'auto' ? '安全操作自动执行'
        : mode === 'bypassPermissions' ? '跳过普通权限确认'
          : mode === 'plan' ? '只读规划' : mode,
      allow: (values) => `  配置允许：${values}`, deny: (values) => `  配置拒绝：${values}`,
      grant: (id, kind) => `  ${id}（${kind}）`, cwd: (value) => `  工作目录 ${value}`,
      revokeTip: '  使用 /permissions revoke <id> 撤销', none: '  没有已保存的项目命令权限。',
      savedGrantReadError: '已保存的 Shell 权限无法读取或校验，请检查 /permissions。',
      savedGrantExecutableChanged: '已保存 Shell 权限对应的可执行文件已更改，请在 /permissions 中复核。',
      autoUnavailable: 'Auto 无法评估此操作，请确认是否执行。',
    },
    notices: {
      pitfallHit: (title, hits) => `  坑记录命中：${title}（命中 ${hits} 次）`,
      pitfallEscalation: (title, hits) => `  坑记录「${title}」已命中 ${hits} 次，可考虑在 /pitfall 中升级为 hard。`,
      compressionThrash: '  检测到上下文反复压缩，请新建会话或运行 /clear。',
      contextCompacted: '  上下文已压缩，运行 /context 查看详情。',
      contextCleared: '上下文已清空 — 新会话已就绪，可继续输入',
      backgroundTask: (success, goal) => `${success ? '✓' : '✗'} 后台任务：${goal}（${success ? '已完成' : '失败'}）`,
      shellTask: event => `后台命令 ${event.id}：${{ running: '仍在运行', completed: '已退出', failed: '失败', killed: '已取消' }[event.status]}${'exitCode' in event && event.exitCode !== null ? `（退出码 ${event.exitCode}）` : ''}`,
      outputBudgetFallback: (maxTokens) => `  端点不接受增大的输出预算，已使用 max_tokens=${maxTokens} 重试。`,
      providerFailover: (model) => `  主 provider 失败，已切换到 ${model} 重试。`,
      toolCallTruncatedRetry: (current, next) => `  工具调用在 max_tokens=${current} 时被截断，已将输出预算提高到 ${next} 并重试。`,
      toolCallTruncatedLimit: (limit) => `  工具调用被 max_tokens 截断，且已达到模型上限（${limit}）。请运行 /compact 或切换到输出上限更高的模型。`,
      emptyReasoningRetry: (current, reasoningChars, next) => `  输出在 max_tokens=${current} 时被截断${reasoningChars > 0 ? `（思考约占 ${reasoningChars} 个字符）` : ''}，已将输出预算提高到 ${next} 并重试。`,
      emptyReasoningLimit: (limit) => `  思考内容占满输出预算，且已达到模型上限（${limit}）。请提高 model.maxOutputTokens（/model）、运行 /compact，或切换到非思考模型。`,
      responseContinuationLimit: (count) => `  回复达到连续续写上限（${count} 次），已保留当前内容。`,
      emptyReplyRetry: '  模型返回空回复，正在重试一次。',
      emptyReplyNoOutput: '  模型返回空回复，本次运行没有输出。',
      goalNoProgress: '  目标连续 3 轮没有进展，已暂停。运行 /goal resume 继续。',
      goalCompleting: '  目标已完成，模型正在生成最终总结。',
      repeatedToolsNoProgress: '  重复工具调用在纠正后连续 6 轮没有进展，已停止。请尝试其他方式或运行 /clear。',
      savedShellGrant: (id) => `  已保存项目 Shell 权限 ${id}`,
      saveShellGrantFailed: '  无法保存或校验 Shell 权限，请重新确认命令。',
      permissionSaved: (id, scope) => `已保存权限规则 ${id}（${scope}）`,
      permissionSaveFailed: '无法保存权限规则。',
      trustedPlanMcpSaved: (tool) => `  已将 ${tool} 记住为 Plan 模式只读工具（全局生效）`,
      trustedPlanMcpFailed: '  无法保存全局 Plan 只读工具配置，本次先临时放行。',
      preferenceLearned: (scope, id, behavior) =>
        `  已学习${scope === 'user' ? '全局' : '项目'}偏好 (${id})：${behavior}。可用 /memory preferences、/memory correct ${id} <行为> 或 /memory forget ${id} 管理。`,
      preferenceConflict: (key, id, behavior) =>
        `  协作偏好 ${key} (${id}) 存在冲突，已保留“${behavior}”。可用 /memory correct ${id} <行为> 或 /memory forget ${id} 修改。`,
    },
    sessionsNone: '  暂无会话',
    cost: {
      session: (input, output, total, calls) => `  本会话：${input} 输入 + ${output} 输出 = ${total} tokens · ${calls} 次调用`,
      model: (model, input, output, calls) => `  ${model}：${input} 输入 + ${output} 输出 · ${calls} 次调用`,
      noUsage: '  本会话尚无 API 返回的 token usage。',
    },
    undo: { none: '  无', restored: (file) => `  已恢复：${file}`, failed: '  失败' },
    pitfall: {
      added: (title) => `  已添加：${title}`, empty: '  条目不能为空', none: '  暂无记录',
      imported: (count, skipped) => `  已从 CLAUDE.md/AGENTS.md 导入 ${count} 条${skipped > 0 ? `，跳过 ${skipped} 条重复标题` : ''}`,
    },
    trash: { emptied: (count) => `  已清空 ${count} 个文件`, items: (count) => `  ${count} 项`, empty: '  回收站为空' },
    cleanup: (count) => `  已清理 ${count} 个快照`,
    compact: {
      busy: '  Agent 运行中，任务结束后再压缩',
      working: '  ⬡ 压缩中…',
      none: '  无需压缩（无可压缩中间段，消息太少）',
      methodLlm: 'LLM 摘要',
      methodRule: '规则摘要',
      done: (method, saved) => `  上下文已压缩（${method}，释放 ~${saved} tokens），/context 查看`,
      failed: (reason) => `  压缩失败: ${reason}`,
    },
    verbose: {
      compact: '  执行过程输出：精简模式（里程碑优先，零散探索折叠）。可用 /verbose on 切回详细输出。',
      verbose: '  执行过程输出：详细模式（逐条显示工具调用）。可用 /verbose off 切回精简模式。',
      usage: '  用法：/verbose [on|off|compact|verbose]',
    },
    agents: {
      starting: '  ⬡ 正在拆解并运行子代理...',
      error: (reason) => `  子代理错误：${reason}`,
      cannotDecompose: '任务无法拆解 — 请提供编号子任务（例如："1. 分析前端 2. 分析后端"）',
      splitStarting: (count) => `已拆分为 ${count} 个子任务，开始并发执行。`,
      taskProgress: (id, total, goal, status) => `任务 ${id}/${total} · ${goal}：${status}`,
      completedSummary: (successCount, total, durationMs) => `## ${successCount}/${total} 个子任务已完成（耗时 ${formatDuration(durationMs, 'zh-CN')}）\n\n`,
      statusStarted: '已启动',
      statusRound: (title) => `${title} 进行中`,
      statusTool: (title) => `正在处理 ${title}`,
    },
    toolsOverflow: (tools, bg) => bg === 0
      ? `${tools} 个工具运行中`
      : `${[tools > 0 ? `${tools} 个工具` : '', bg > 0 ? `${bg} 个后台任务` : ''].filter(Boolean).join(' / ')} 运行中`,
    stopped: '  已停止', checkingPrices: '  ⬡ 正在检查官方价格...',
    priceSyncFailed: (reason) => `  价格同步失败：${reason}`,
    audit: (sessions, model) => `  会话：${sessions}  模型：${model}`,
    temp: { files: (count) => `  ${count} 个文件`, none: '  无' },
    unknownCommand: (name) => `  未知命令：${name}。输入 /help 查看帮助`,
    onboardingDone: '配置完成，欢迎使用 shenlan！输入 /help 查看全部命令',
    config: { mcpError: (reason) => `  MCP 错误：${reason}` },
  },
};

export interface CliUiStrings {
  processStopped: (reason: string, errorType: string) => string;
  savedSession: (id: string) => string;
  resumeSession: (command: string) => string;
  recoveredSession: (project: string, line: number, count: number) => string;
  resumed: (id: string, project: string, count: number) => string;
  continued: (id: string, project: string, count: number) => string;
  noSavedSession: (project: string) => string;
  noApiKey: string;
  outdatedPrices: string;
  foreignHook: string;
  suspendedNotice: string;
  resumedNotice: string;
  balanceUnavailable: (error: string, hasError: boolean) => string;
  lowBalance: (amount: string, threshold: string) => string;
  runUsage: string;
  runFailed: (reason: string) => string;
  resumeRequiresId: string;
  resumeNotFound: (id: string) => string;
  resumeMissingProject: (id: string) => string;
  resumeWrongProject: (id: string, project: string) => string;
  failed: (reason: string) => string;
  updateFailed: (reason: string) => string;
  updateAvailable: (current: string, latest: string, command: string) => string;
  upToDate: (version: string) => string;
  selfUpdateUsage: string;
  selfUpdateUnsupported: string;
  selfUpdateNpmMissing: string;
  selfUpdateInstalling: (current: string, latest: string) => string;
  selfUpdateDone: (version: string) => string;
  selfUpdateUnverified: string;
}

export const CLI_UI: Record<Lang, CliUiStrings> = {
  en: {
    processStopped: (reason, errorType) => `  Shenlan stopped (${reason}${errorType ? ` (${errorType})` : ''}).`,
    savedSession: (id) => `  Session saved (id: ${id})`,
    resumeSession: (command) => `  Resume this session: ${command}`,
    recoveredSession: (project, line, count) => `  ⚠ Session data for ${project} is incomplete at line ${line}; restored ${count} valid messages. The original session file was kept unchanged.\n`,
    resumed: (id, project, count) => `  Resumed session ${id} for ${project} (${count} messages)\n`,
    continued: (id, project, count) => `  Continued session ${id} for ${project} (${count} messages)\n`,
    noSavedSession: (project) => `  No saved session found for ${project}; starting a new session.\n`,
    noApiKey: '  ⚠ No API key is configured — run /keys or shenlan --setup\n',
    outdatedPrices: '  ⚠ Price table may be outdated. Check official pricing.',
    foreignHook: '  ⚠ An existing non-shenlan pre-commit hook was not overwritten; use /security to inspect it',
    suspendedNotice: '⏸ shenlan suspended — enter fg to resume',
    resumedNotice: 'Resumed after being suspended',
    balanceUnavailable: (error, hasError) => `  ⚠ DeepSeek balance unavailable${hasError ? ` (${error})` : ' (insufficient balance)'}; requests may be rejected with 402. Add funds or use /keys to change the key`,
    lowBalance: (amount, threshold) => `  ⚠ DeepSeek balance is low: ¥${amount} (threshold ¥${threshold})`,
    runUsage: 'Usage: shenlan run [--readonly] [--plan <file>] <task description>', runFailed: (reason) => `Run failed: ${reason}`,
    resumeRequiresId: 'Failed: --resume requires a session ID.',
    resumeNotFound: (id) => `Cannot resume session "${id}": session ID is invalid or the session file does not exist.`,
    resumeMissingProject: (id) => `Cannot resume session "${id}": project identity is missing from its metadata.`,
    resumeWrongProject: (id, project) => `Cannot resume session "${id}": it belongs to another project (${project}).`,
    failed: (reason) => `Failed: ${reason}`,
    updateFailed: (reason) => `Update check failed: ${reason}`,
    updateAvailable: (current, latest, command) => `✨ Update available: ${current} → ${latest}\nRun: ${command}`,
    upToDate: (version) => `shenlan v${version} is up to date.`,
    selfUpdateUsage: 'Usage: shenlan update',
    selfUpdateUnsupported: 'Run shenlan update from an npm global installation. For a source checkout, pull its changes and rebuild.',
    selfUpdateNpmMissing: 'Could not find npm. Use a Node.js installation that includes npm.',
    selfUpdateInstalling: (current, latest) => `Updating Shenlan from v${current} to v${latest}…`,
    selfUpdateDone: (version) => `Updated to shenlan v${version}.`,
    selfUpdateUnverified: 'Could not verify the registry version or the installed package.',
  },
  'zh-CN': {
    processStopped: (reason, errorType) => `  Shenlan 已停止（${reason}${errorType ? `（${errorType}）` : ''}）。`,
    savedSession: (id) => `  会话已保存（ID：${id}）`,
    resumeSession: (command) => `  继续本次会话：${command}`,
    recoveredSession: (project, line, count) => `  ⚠ ${project} 的会话数据在第 ${line} 行不完整；已恢复 ${count} 条有效消息。原会话文件未修改。\n`,
    resumed: (id, project, count) => `  已恢复会话 ${id}（${project}，${count} 条消息）\n`,
    continued: (id, project, count) => `  已继续会话 ${id}（${project}，${count} 条消息）\n`,
    noSavedSession: (project) => `  ${project} 没有已保存的会话，开始新会话。\n`,
    noApiKey: '  ⚠ 未配置 API Key — 输入 /keys 配置（或运行 shenlan --setup）\n',
    outdatedPrices: '  ⚠ 价格表可能已过期，请核对官方价格。',
    foreignHook: '  ⚠ 检测到已有非 shenlan pre-commit 钩子，未覆盖；可用 /security 查看',
    suspendedNotice: '⏸ shenlan 已挂起 — 输入 fg 恢复',
    resumedNotice: '已恢复（曾被挂起）',
    balanceUnavailable: (error, hasError) => `  ⚠ DeepSeek 余额不可用${hasError ? `（${error}）` : '（余额不足）'}——请求可能被 402 拒绝，建议充值或 /keys 更换 key`,
    lowBalance: (amount, threshold) => `  ⚠ DeepSeek 余额偏低：¥${amount}（阈值 ¥${threshold}）`,
    runUsage: '用法：shenlan run [--readonly] [--plan <file>] <任务描述>', runFailed: (reason) => `任务执行失败：${reason}`,
    resumeRequiresId: '失败：--resume 缺少会话 ID。',
    resumeNotFound: (id) => `无法恢复会话 "${id}"：会话 ID 无效或会话文件不存在。`,
    resumeMissingProject: (id) => `无法恢复会话 "${id}"：元数据缺少项目标识。`,
    resumeWrongProject: (id, project) => `无法恢复会话 "${id}"：它属于另一个项目（${project}）。`,
    failed: (reason) => `失败：${reason}`,
    updateFailed: (reason) => `更新检查失败：${reason}`,
    updateAvailable: (current, latest, command) => `✨ 有新版本：${current} → ${latest}\n运行：${command}`,
    upToDate: (version) => `shenlan v${version} 已是最新版本。`,
    selfUpdateUsage: '用法：shenlan update',
    selfUpdateUnsupported: '此命令适用于 npm 全局安装。源码版请拉取更新后重新构建。',
    selfUpdateNpmMissing: '找不到 npm。请使用随附 npm 的 Node.js 安装。',
    selfUpdateInstalling: (current, latest) => `正在将深蓝从 v${current} 升级到 v${latest}…`,
    selfUpdateDone: (version) => `已升级到 shenlan v${version}。`,
    selfUpdateUnverified: '无法核对 registry 版本或本机安装的包。',
  },
};

export interface WizardUiStrings {
  saveScopePrompt: string;
  invalidScope: string;
  providerPrompt: (list: string) => string;
  invalidProvider: (count: number) => string;
  modelPrompt: (provider: string, options: string) => string;
  invalidModel: (count: number) => string;
  discoveredList: (options: string, more: number) => string;
  discoveredPrompt: (provider: string, count: number) => string;
  invalidDiscovered: (count: number) => string;
  defaultModelPrompt: (options: string) => string;
  invalidDefaultModel: (count: number) => string;
  customModelPrompt: (provider: string) => string;
  emptyModelName: string;
  customUrlPrompt: (provider: string) => string;
  apiKeyPrompt: (provider: string) => string;
  skipping: (provider: string) => string;
  discovering: (provider: string) => string;
  connected: (count: number) => string;
  skippedProbe: string;
  testing: (provider: string) => string;
  setupTitle: string;
  intro: string;
  scopeSaved: (scope: string) => string;
  noneConfigured: string;
  startCommand: string;
  setupComplete: string;
  providersTitle: string;
  defaultModel: (model: string) => string;
  envTip: (commands: string) => string;
  keysSaved: (scope: string) => string;
}

export const WIZARD_UI: Record<Lang, WizardUiStrings> = {
  en: {
    saveScopePrompt: '  Save API keys to — (g)lobal ~/.shenlan/config.json, (p)roject .shenlan/config.json (default: g): ',
    invalidScope: '  ⚠ Invalid input — enter g (global) or p (project).',
    providerPrompt: (list) => `  Providers ${list} (default: 1): `,
    invalidProvider: (count) => `  ⚠ Invalid input — enter a number 1-${count} (for example: 1,2).`,
    modelPrompt: (provider, options) => `  ${provider} model — ${options} (default: 1): `,
    invalidModel: (count) => `  ⚠ Invalid input — enter a number 1-${count}.`,
    discoveredList: (options, more) => `    ${options}${more > 0 ? ` …(+${more} more)` : ''}`,
    discoveredPrompt: (provider, count) => `  ${provider} model — number 1-${count} or a model name (default: 1): `,
    invalidDiscovered: (count) => `  ⚠ Invalid input — enter a number 1-${count} or a model name.`,
    defaultModelPrompt: (options) => `  Default model — ${options} (default: 1): `,
    invalidDefaultModel: (count) => `  ⚠ Invalid input — enter a number 1-${count}.`,
    customModelPrompt: (provider) => `  ${provider} Model name (for example: gpt-5.4, deepseek-v4-flash): `,
    emptyModelName: '  ⚠ Model name cannot be empty.',
    customUrlPrompt: (provider) => `  ${provider} Base URL (empty = infer official endpoint; required for unknown models): `,
    apiKeyPrompt: (provider) => `  ${provider} API Key (leave empty to skip ${provider}): `,
    skipping: (provider) => `  Skipping ${provider}.`,
    discovering: (provider) => `  Discovering ${provider} models... `,
    connected: (count) => `✓ Connected${count ? ` · discovered ${count} models` : ''}`,
    skippedProbe: 'skipped (no endpoint to verify — resolves at runtime)',
    testing: (provider) => `  Testing ${provider} connection... `,
    setupTitle: '\n  shenlan — First-time Setup\n',
    intro: '  API keys are saved locally (providerKeys, 0600); environment variables take priority.\n',
    scopeSaved: (scope) => `  Keys will be saved to: ${scope}\n`,
    noneConfigured: '\n  ⚠ No provider configured — rerun --setup to configure.',
    startCommand: '  Start: node packages/cli/dist/index.js\n',
    setupComplete: '\n  ✓ Setup complete!', providersTitle: '  Configured providers:',
    defaultModel: (model) => `  Default model: ${model}`,
    envTip: (commands) => `  Tip: ${commands} overrides config (environment variables take priority).`,
    keysSaved: (scope) => `  Keys saved to: ${scope}`,
  },
  'zh-CN': {
    saveScopePrompt: '  API Key 保存位置 — (g)全局 ~/.shenlan/config.json，(p)项目 .shenlan/config.json（默认 g）：',
    invalidScope: '  ⚠ 输入无效 — 请输入 g（全局）或 p（项目）。',
    providerPrompt: (list) => `  服务商 ${list}（默认：1）：`,
    invalidProvider: (count) => `  ⚠ 输入无效 — 请输入 1-${count} 的编号（如：1,2）。`,
    modelPrompt: (provider, options) => `  ${provider} 模型 — ${options}（默认：1）：`,
    invalidModel: (count) => `  ⚠ 输入无效 — 请输入 1-${count} 的编号。`,
    discoveredList: (options, more) => `    ${options}${more > 0 ? ` …（另有 ${more} 个）` : ''}`,
    discoveredPrompt: (provider, count) => `  ${provider} 模型 — 输入 1-${count} 的编号或模型名（默认：1）：`,
    invalidDiscovered: (count) => `  ⚠ 输入无效 — 请输入 1-${count} 的编号或模型名。`,
    defaultModelPrompt: (options) => `  默认模型 — ${options}（默认：1）：`,
    invalidDefaultModel: (count) => `  ⚠ 输入无效 — 请输入 1-${count} 的编号。`,
    customModelPrompt: (provider) => `  ${provider} 模型名（如 gpt-5.4、deepseek-v4-flash）：`,
    emptyModelName: '  ⚠ 模型名不能为空。',
    customUrlPrompt: (provider) => `  ${provider} Base URL（留空 = 自动推导官方端点；未知模型需填写）：`,
    apiKeyPrompt: (provider) => `  ${provider} API Key（留空跳过 ${provider}）：`,
    skipping: (provider) => `  跳过 ${provider}。`,
    discovering: (provider) => `  正在发现 ${provider} 模型... `,
    connected: (count) => `✓ 已连接${count ? ` · 发现 ${count} 个模型` : ''}`,
    skippedProbe: '已跳过（没有可验证的端点，将在运行时解析）',
    testing: (provider) => `  正在测试 ${provider} 连接... `,
    setupTitle: '\n  🔧 深蓝 shenlan — 首次配置向导\n',
    intro: '  API Key 保存在本地（providerKeys，0600）；环境变量仍优先生效。\n',
    scopeSaved: (scope) => `  密钥将保存到：${scope}\n`,
    noneConfigured: '\n  ⚠ 未配置任何服务商 — 可随时重新运行 --setup。',
    startCommand: '  启动：node packages/cli/dist/index.js\n',
    setupComplete: '\n  ✓ 配置完成！', providersTitle: '  已配置的服务商：',
    defaultModel: (model) => `  默认模型：${model}`,
    envTip: (commands) => `  提示：${commands} 会覆盖配置（环境变量优先）。`,
    keysSaved: (scope) => `  密钥已保存到：${scope}`,
  },
};

/** Execution process output strings (compact milestones, exploration batches, Bash cards). */
export interface ExecutionUiStrings {
  exploring: string;
  exploredPrefix: string;
  readSingle: (file: string) => string;
  readsCount: (count: number) => string;
  searchesCount: (count: number) => string;
  commandsCount: (count: number) => string;
  webCount: (count: number) => string;
  currentPrefix: string;
  moreLines: (count: number) => string;
  runningInBackground: string;
  noOutput: string;
}

export const EXECUTION_UI: Record<Lang, ExecutionUiStrings> = {
  en: {
    exploring: 'Exploring',
    exploredPrefix: 'Explored',
    readSingle: (file) => `Read ${file}`,
    readsCount: (count) => `${count} ${count === 1 ? 'file' : 'files'}`,
    searchesCount: (count) => `${count} ${count === 1 ? 'search' : 'searches'}`,
    commandsCount: (count) => `${count} ${count === 1 ? 'command' : 'commands'}`,
    webCount: (count) => `${count} web ${count === 1 ? 'search' : 'searches'}`,
    currentPrefix: 'now',
    moreLines: (count) => `… +${count} ${count === 1 ? 'line' : 'lines'}`,
    runningInBackground: 'running in background',
    noOutput: '(no output)',
  },
  'zh-CN': {
    exploring: '探索工作区',
    exploredPrefix: '探索',
    readSingle: (file) => `读取 ${file}`,
    readsCount: (count) => `读取 ${count} 个文件`,
    searchesCount: (count) => `搜索 ${count} 次`,
    commandsCount: (count) => `只读命令 ${count} 条`,
    webCount: (count) => `联网搜索 ${count} 次`,
    currentPrefix: '当前',
    moreLines: (count) => `… 另有 ${count} 行`,
    runningInBackground: '后台运行中',
    noOutput: '（无输出）',
  },
};

/** All locale maps are enumerated for the catalog-shape regression check. */
export const LANGUAGE_CATALOGS: readonly Record<Lang, unknown>[] = [
  QUEUE_UI, STATUS_LINE_UI, REPORT_UI, UI, SKILLS_UI, MCP_UI, MODEL_UI, KEYS_UI,
  SECURITY_UI, SECURITY_COMMAND_UI, ONBOARDING_UI, HELP_UI, SLASH_UI,
  REPL_UI, CLI_UI, WIZARD_UI, EXECUTION_UI,
];
