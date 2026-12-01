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
