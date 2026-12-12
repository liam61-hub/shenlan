import type { Lang } from '@shenlan/core';

export interface McpCommandUiStrings {
  usage: string[];
  slashUsage: string;
  added: (name: string, scope: string, count: number) => string;
  addFailed: (name: string, scope: string, reason: string) => string;
  configPath: (path: string) => string;
  retryRefresh: string;
  removed: (name: string, scope: string, path?: string) => string;
  refreshError: (name: string, reason: string) => string;
  refreshSummary: (connected: number, total: number) => string;
  disabled: (name: string) => string;
  enabled: (name: string, count: number) => string;
  enableFailed: (name: string, reason: string) => string;
  connected: (name: string, count: number) => string;
  connectFailed: (name: string, reason: string) => string;
  disconnected: (name: string) => string;
  unknownError: string;
  invalidScope: string;
  missingUrl: string;
  kvExpected: (flag: string, token: string) => string;
  unknownOption: (flag: string) => string;
  unexpectedArg: (arg: string) => string;
  missingServerName: (op: string) => string;
  missingCommand: string;
}

export const MCP_COMMAND_UI: Record<Lang, McpCommandUiStrings> = {
  en: {
    usage: [
      'Usage:',
      '  shenlan mcp list [--json]',
      '  shenlan mcp add <name> [--scope project|global] [--env K=V]... -- <command> [args...]',
      '  shenlan mcp add <name> [--scope project|global] --url <url> [--headers K=V]...',
      '  shenlan mcp remove <name> [--scope project|global]',
      '  shenlan mcp enable|disable <name>       session-scoped enable/disable',
      '  shenlan mcp connect|disconnect <name>   connect/disconnect one server',
      '  shenlan mcp refresh',
    ],
    slashUsage: 'Usage: /mcp | /mcp list | /mcp add <name> [--scope global] -- <command> | /mcp remove <name> [--scope global] | /mcp enable|disable|connect|disconnect <name> | /mcp refresh',
    added: (name, scope, count) => `MCP server "${name}" added to ${scope} config and connected (${count} tools)`,
    addFailed: (name, scope, reason) => `MCP server "${name}" saved to ${scope} config, but connection failed: ${reason}`,
    configPath: (path) => `Config: ${path}`,
    retryRefresh: 'Retry with: shenlan mcp refresh',
    removed: (name, scope, path) => `MCP server "${name}" removed from ${scope} config${path ? ` (${path})` : ''}`,
    refreshError: (name, reason) => `✗ ${name}: ${reason}`,
    refreshSummary: (connected, total) => `MCP refresh: ${connected}/${total} connected`,
    disabled: (name) => `MCP server "${name}" disabled for this session (config unchanged)`,
    enabled: (name, count) => `MCP server "${name}" enabled and connected (${count} tools)`,
    enableFailed: (name, reason) => `MCP server "${name}" enabled, but connection failed: ${reason}`,
    connected: (name, count) => `MCP server "${name}" connected (${count} tools)`,
    connectFailed: (name, reason) => `MCP server "${name}" connect failed: ${reason}`,
    disconnected: (name) => `MCP server "${name}" disconnected (config unchanged)`,
    unknownError: 'unknown error',
    invalidScope: '--scope must be project or global',
    missingUrl: '--url requires a value',
    kvExpected: (flag, token) => `${flag} expects KEY=VALUE, got "${token}"`,
    unknownOption: (flag) => `Unknown option: ${flag}`,
    unexpectedArg: (arg) => `Unexpected argument: ${arg}`,
    missingServerName: (op) => `Missing MCP server name (mcp ${op} <name>)`,
    missingCommand: 'Missing command after "--" (mcp add <name> -- <command> [args...])',
  },
  'zh-CN': {
    usage: [
      '用法：',
      '  shenlan mcp list [--json]',
      '  shenlan mcp add <name> [--scope project|global] [--env K=V]... -- <command> [args...]',
      '  shenlan mcp add <name> [--scope project|global] --url <url> [--headers K=V]...',
      '  shenlan mcp remove <name> [--scope project|global]',
      '  shenlan mcp enable|disable <name>       在本次会话启用或停用',
      '  shenlan mcp connect|disconnect <name>   连接或断开单个服务器',
      '  shenlan mcp refresh',
    ],
    slashUsage: '用法：/mcp | /mcp list | /mcp add <name> [--scope global] -- <command> | /mcp remove <name> [--scope global] | /mcp enable|disable|connect|disconnect <name> | /mcp refresh',
    added: (name, scope, count) => `MCP server「${name}」已添加到${scope}配置并连接（${count} 个工具）`,
    addFailed: (name, scope, reason) => `MCP server「${name}」已保存到${scope}配置，但连接失败：${reason}`,
    configPath: (path) => `配置文件：${path}`,
    retryRefresh: '可重试：shenlan mcp refresh',
    removed: (name, scope, path) => `MCP server「${name}」已从${scope}配置移除${path ? `（${path}）` : ''}`,
    refreshError: (name, reason) => `✗ ${name}：${reason}`,
    refreshSummary: (connected, total) => `MCP 刷新：${connected}/${total} 已连接`,
    disabled: (name) => `MCP server「${name}」已在本次会话停用（配置未变）`,
    enabled: (name, count) => `MCP server「${name}」已启用并连接（${count} 个工具）`,
    enableFailed: (name, reason) => `MCP server「${name}」已启用，但连接失败：${reason}`,
    connected: (name, count) => `MCP server「${name}」已连接（${count} 个工具）`,
    connectFailed: (name, reason) => `MCP server「${name}」连接失败：${reason}`,
    disconnected: (name) => `MCP server「${name}」已断开连接（配置未变）`,
    unknownError: '未知错误',
    invalidScope: '--scope 必须是 project 或 global',
    missingUrl: '--url 需要提供值',
    kvExpected: (flag, token) => `${flag} 需要 KEY=VALUE 格式，收到 "${token}"`,
    unknownOption: (flag) => `未知选项：${flag}`,
    unexpectedArg: (arg) => `多余参数：${arg}`,
    missingServerName: (op) => `缺少 MCP server 名称（mcp ${op} <name>）`,
    missingCommand: '"--" 后缺少命令（mcp add <name> -- <command> [args...]）',
  },
};

export interface SkillsCommandUiStrings {
  installUsage: string;
  usage: string;
  installed: (name: string, destination: string) => string;
  installFailed: (reason: string) => string;
}

export const SKILLS_COMMAND_UI: Record<Lang, SkillsCommandUiStrings> = {
  en: {
    installUsage: 'Usage: shenlan skills install <GitHub repository URL> [--project]',
    usage: 'Usage: shenlan skills list [--json]\nUsage: shenlan skills install <GitHub repository URL> [--project]',
    installed: (name, destination) => `Installed skill "${name}" in ${destination}`,
    installFailed: (reason) => `skills install: ${reason}`,
  },
  'zh-CN': {
    installUsage: '用法：shenlan skills install <GitHub 仓库 URL> [--project]',
    usage: '用法：shenlan skills list [--json]\n用法：shenlan skills install <GitHub 仓库 URL> [--project]',
    installed: (name, destination) => `已将 skill「${name}」安装到 ${destination}`,
    installFailed: (reason) => `skills install：${reason}`,
  },
};

export interface ConnectionsCommandUiStrings {
  onlyOneScope: string;
  missingFlagValue: (flag: string) => string;
  notFound: (id: string) => string;
  invalidId: string;
  alreadyExists: (id: string) => string;
  missingRequired: string;
  controlChars: string;
  invalidKeyEnv: string;
  invalidProtocol: string;
  unsupportedSearch: string;
  incompatibleSearch: string;
  invalidMaxTokens: string;
  invalidBaseUrl: string;
  emptyEnvVar: (env: string) => string;
  missingId: string;
  projectScopeOnly: (id: string) => string;
  cannotRemoveActive: string;
  inheritedFromOtherScope: (id: string) => string;
  removed: (id: string) => string;
  unknownCommand: (subcommand: string) => string;
}

export const CONNECTIONS_COMMAND_UI: Record<Lang, ConnectionsCommandUiStrings> = {
  en: {
    onlyOneScope: 'Choose only one of --global or --project.',
    missingFlagValue: (flag) => `Missing value for --${flag}.`,
    notFound: (id) => `Connection "${id}" was not found.`,
    invalidId: 'Connection id must be 1–64 letters, numbers, hyphens, or underscores.',
    alreadyExists: (id) => `Connection "${id}" already exists.`,
    missingRequired: 'Missing required option. Run "shenlan connections --help".',
    controlChars: 'Connection name and model must not contain control characters.',
    invalidKeyEnv: '--api-key-env must be a valid environment variable name.',
    invalidProtocol: 'Protocol must be openai-responses, openai-compatible, anthropic, or gemini.',
    unsupportedSearch: 'Unsupported native search protocol.',
    incompatibleSearch: 'The selected native search protocol is incompatible with the API protocol.',
    invalidMaxTokens: '--max-tokens must be a positive safe integer.',
    invalidBaseUrl: 'Base URL must be a valid HTTPS URL or a localhost HTTP URL without embedded credentials.',
    emptyEnvVar: (env) => `Environment variable "${env}" is empty or unavailable.`,
    missingId: 'Missing connection id.',
    projectScopeOnly: (id) => `Connection "${id}" is only available in project scope and cannot be selected globally.`,
    cannotRemoveActive: 'Switch to another connection before removing the active connection.',
    inheritedFromOtherScope: (id) => `Connection "${id}" is inherited from another scope; remove it from that scope instead.`,
    removed: (id) => `Removed connection "${id}".`,
    unknownCommand: (subcommand) => `Unknown connections command "${subcommand}".`,
  },
  'zh-CN': {
    onlyOneScope: '--global 和 --project 只能二选一。',
    missingFlagValue: (flag) => `--${flag} 缺少参数值。`,
    notFound: (id) => `未找到连接「${id}」。`,
    invalidId: '连接 ID 须为 1–64 个字母、数字、连字符或下划线。',
    alreadyExists: (id) => `连接「${id}」已存在。`,
    missingRequired: '缺少必填参数，请运行 "shenlan connections --help"。',
    controlChars: '连接名称和模型名不能包含控制字符。',
    invalidKeyEnv: '--api-key-env 必须是合法的环境变量名。',
    invalidProtocol: '协议必须为 openai-responses、openai-compatible、anthropic 或 gemini。',
    unsupportedSearch: '不支持的原生搜索协议。',
    incompatibleSearch: '所选原生搜索协议与 API 协议不兼容。',
    invalidMaxTokens: '--max-tokens 必须是正安全整数。',
    invalidBaseUrl: 'Base URL 必须是合法的 HTTPS URL 或无内嵌凭据的 localhost HTTP URL。',
    emptyEnvVar: (env) => `环境变量 "${env}" 为空或不可用。`,
    missingId: '缺少连接 ID。',
    projectScopeOnly: (id) => `连接「${id}」仅存在于项目级配置中，无法设为全局默认。`,
    cannotRemoveActive: '删除当前正在使用的连接前，请先切换到其他连接。',
    inheritedFromOtherScope: (id) => `连接「${id}」继承自其他作用域，请从该作用域移除。`,
    removed: (id) => `已移除连接「${id}」。`,
    unknownCommand: (subcommand) => `未知的 connections 子命令「${subcommand}」。`,
  },
};
