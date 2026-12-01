/**
 * MCP 管理 — /mcp 斜杠命令与 `shenlan mcp` CLI 子命令共享逻辑
 *
 * 对齐 Claude Code（会话内 /mcp 状态 + add/remove/refresh、作用域）与
 * Codex CLI（`codex mcp list/add/remove`、--json、env:VAR 引用）。
 */
import {
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  refreshMcpServers,
  connectMcpServers,
  connectMcpServer,
  disconnectMcpServer,
  setMcpServerEnabled,
  disconnectAll,
  loadConfig,
  readConfigLanguage,
  type McpServerStatus,
  type McpServerConfig,
  type ConfigScope,
  type Lang,
} from '@shenlan/core';
import { parseShellArgs } from './slash-commands.js';
import { MCP_UI, langOf } from './i18n.js';
import { MCP_COMMAND_UI } from './command-ui.js';
import type { SystemMessageKind } from './context.js';

export interface McpAddSpec {
  name: string;
  scope: ConfigScope;
  cfg: McpServerConfig;
}

/** 作用域展示标签（项目级 / 用户级），随语言切换 */
export function mcpScopeLabel(scope: ConfigScope, lang: Lang = 'en'): string {
  return MCP_UI[langOf(lang)].scopeLabel(scope);
}

function splitKV(token: string, flag: string): { key: string; value: string } {
  const idx = token.indexOf('=');
  if (idx <= 0) throw new Error(`${flag} expects KEY=VALUE, got "${token}"`);
  return { key: token.slice(0, idx), value: token.slice(idx + 1) };
}

/**
 * 解析 `mcp add` 参数（CLI argv 或斜杠命令切词结果）。
 *
 * 用法：
 *   add <name> [--scope project|global] [--env K=V]... -- <command> [args...]
 *   add <name> [--scope project|global] --url <url> [--headers K=V]...
 */
export function parseMcpAdd(tokens: string[]): McpAddSpec {
  const dash = tokens.indexOf('--');
  const pre = dash >= 0 ? tokens.slice(0, dash) : tokens;
  const commandArgs = dash >= 0 ? tokens.slice(dash + 1) : [];

  let name: string | undefined;
  let scope: ConfigScope = 'project';
  let url: string | undefined;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};

  for (let i = 0; i < pre.length; i++) {
    const t = pre[i];
    switch (t) {
      case '--scope': {
        const v = pre[++i];
        if (v !== 'project' && v !== 'global') throw new Error('--scope must be project or global');
        scope = v;
        break;
      }
      case '--url':
        url = pre[++i];
        if (!url) throw new Error('--url requires a value');
        break;
      case '--env': {
        const kv = splitKV(pre[++i] || '', '--env');
        env[kv.key] = kv.value;
        break;
      }
      case '--headers': {
        const kv = splitKV(pre[++i] || '', '--headers');
        headers[kv.key] = kv.value;
        break;
      }
      default:
        if (t.startsWith('-')) throw new Error(`Unknown option: ${t}`);
        if (name) throw new Error(`Unexpected argument: ${t}`);
        name = t;
    }
  }

  if (!name) throw new Error('Missing MCP server name (mcp add <name> ...)');

  let cfg: McpServerConfig;
  if (url) {
    cfg = { name, transport: 'http', url, headers };
  } else {
    if (commandArgs.length === 0) {
      throw new Error('Missing command after "--" (mcp add <name> -- <command> [args...])');
    }
    cfg = {
      name,
      transport: 'stdio',
      command: commandArgs[0],
      args: commandArgs.slice(1),
      env,
    };
  }
  return { name, scope, cfg };
}

/** 人类可读的 server 状态表（/mcp 与 shenlan mcp list 共用，文案随语言切换） */
export function formatMcpStatus(servers: McpServerStatus[], lang: Lang = 'en'): string {
  const ui = MCP_UI[langOf(lang)];
  if (servers.length === 0) return `  ${ui.headlessEmpty}`;
  return servers.map(s => {
    const enabledTag = s.enabled ? '' : ui.enabledTag;
    const status = s.connected ? ui.statusConnected(s.toolCount) : s.error ? ui.statusError : ui.statusNotConnected;
    let line = `  ${s.name}  ${s.transport}  ${ui.scopeLabel(s.scope)}  ${status}${enabledTag}`;
    if (!s.connected && s.error) line += `: ${s.error}`;
    if (s.tools.length > 0) line += `\n    ${ui.toolsPrefix} ${s.tools.join(', ')}`;
    return line;
  }).join('\n');
}

/** 会话内 /mcp 子命令处理（reply 用于回写系统消息） */
export async function runMcpSlashCommand(
  args: string,
  reply: (text: string, systemKind?: SystemMessageKind) => void,
  cwd = process.cwd(),
  language: Lang = 'en',
): Promise<void> {
  const lang = langOf(language);
  const ui = MCP_COMMAND_UI[lang];
  const tokens = parseShellArgs(args.trim());
  const op = tokens[0]?.toLowerCase();
  const rest = tokens.slice(1);

  switch (op) {
    case 'list':
      reply(formatMcpStatus(listMcpServers(cwd), lang));
      return;
    case 'add': {
      const spec = parseMcpAdd(rest);
      const r = await addMcpServer(spec.cfg, spec.scope, cwd);
      const scope = mcpScopeLabel(spec.scope, lang);
      if (r.connected) {
        reply(`  ${ui.added(spec.name, scope, r.toolCount)}`, 'success');
      } else {
        reply(`  ${ui.addFailed(spec.name, scope, r.error || ui.unknownError)}`, 'error');
        reply(`  ${ui.retryRefresh}`, 'info');
      }
      return;
    }
    case 'remove': {
      let name: string | undefined;
      let scope: ConfigScope = 'project';
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--scope') {
          const v = rest[++i];
          if (v !== 'project' && v !== 'global') throw new Error('--scope must be project or global');
          scope = v;
        } else if (!name) {
          name = rest[i];
        } else {
          throw new Error(`Unexpected argument: ${rest[i]}`);
        }
      }
      if (!name) throw new Error('Missing MCP server name (mcp remove <name>)');
      const r = await removeMcpServer(name, scope, cwd);
      reply(`  ${ui.removed(name, mcpScopeLabel(scope, lang))}`, r.removed ? 'success' : 'warning');
      return;
    }
    case 'refresh': {
      const r = await refreshMcpServers(cwd);
      const errs = r.errors.length
        ? `\n` + r.errors.map(e => `    ${ui.refreshError(e.name, e.error)}`).join('\n')
        : '';
      const kind: SystemMessageKind = r.errors.length > 0 ? 'error' : r.total > 0 ? 'success' : 'info';
      reply(`  ${ui.refreshSummary(r.connected, r.total)}${errs}`, kind);
      return;
    }
    case 'enable': case 'disable': {
      let name: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--scope') { i++; continue; }
        if (!name) name = rest[i];
      }
      if (!name) throw new Error(`Missing MCP server name (mcp ${op} <name>)`);
      const r = await setMcpServerEnabled(name, op === 'enable', cwd);
      if (op === 'disable') {
        reply(`  ${ui.disabled(name)}`, 'success');
      } else {
        reply(r.connected
          ? `  ${ui.enabled(name, r.toolCount)}`
          : `  ${ui.enableFailed(name, r.error || ui.unknownError)}`,
        r.connected ? 'success' : 'error');
      }
      return;
    }
    case 'connect': {
      let name: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--scope') { i++; continue; }
        if (!name) name = rest[i];
      }
      if (!name) throw new Error('Missing MCP server name (mcp connect <name>)');
      const r = await connectMcpServer(name, cwd);
      reply(r.connected
        ? `  ${ui.connected(name, r.toolCount)}`
        : `  ${ui.connectFailed(name, r.error || ui.unknownError)}`,
      r.connected ? 'success' : 'error');
      return;
    }
    case 'disconnect': {
      let name: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--scope') { i++; continue; }
        if (!name) name = rest[i];
      }
      if (!name) throw new Error('Missing MCP server name (mcp disconnect <name>)');
      disconnectMcpServer(name);
      reply(`  ${ui.disconnected(name)}`, 'success');
      return;
    }
    default:
      throw new Error(ui.slashUsage);
  }
}

function printUsage(language: Lang): void {
  for (const line of MCP_COMMAND_UI[language].usage) console.error(line);
}

/** CLI 入口：shenlan mcp ... */
export async function runMcpCommand(argv: string[], language?: Lang): Promise<number> {
  const lang = langOf(language ?? readConfigLanguage());
  const ui = MCP_COMMAND_UI[lang];
  const op = argv[0]?.toLowerCase();
  const rest = argv.slice(1);

  switch (op) {
    case 'list': case undefined: {
      // 全新进程无启动连接：先探测一次，让状态/工具数准确
      const config = loadConfig();
      if (config.mcpServers?.length) await connectMcpServers(config.mcpServers);
      try {
        const servers = listMcpServers();
        if (argv.includes('--json')) {
          console.log(JSON.stringify(servers, null, 2));
        } else {
          console.log(formatMcpStatus(servers, lang));
        }
        return 0;
      } finally {
        disconnectAll();
      }
    }
    case 'add': {
      try {
        const spec = parseMcpAdd(rest);
        const r = await addMcpServer(spec.cfg, spec.scope);
        const scope = mcpScopeLabel(spec.scope, lang);
        if (r.connected) {
          console.log(ui.added(spec.name, scope, r.toolCount));
          console.log(ui.configPath(r.configFile));
        } else {
          console.error(ui.addFailed(spec.name, scope, r.error || ui.unknownError));
          console.error(ui.configPath(r.configFile));
          console.error(ui.retryRefresh);
        }
        return 0;
      } catch (err) {
        console.error(String((err as Error).message));
        printUsage(lang);
        return 1;
      } finally {
        disconnectAll();
      }
    }
    case 'remove': {
      try {
        let name: string | undefined;
        let scope: ConfigScope = 'project';
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '--scope') {
            const v = rest[++i];
            if (v !== 'project' && v !== 'global') throw new Error('--scope must be project or global');
            scope = v;
          } else if (!name) {
            name = rest[i];
          } else {
            throw new Error(`Unexpected argument: ${rest[i]}`);
          }
        }
        if (!name) throw new Error('Missing MCP server name (mcp remove <name>)');
        const r = await removeMcpServer(name, scope);
        console.log(ui.removed(name, mcpScopeLabel(scope, lang), r.configFile));
        return 0;
      } catch (err) {
        console.error(String((err as Error).message));
        printUsage(lang);
        return 1;
      } finally {
        disconnectAll();
      }
    }
    case 'refresh': {
      try {
        const r = await refreshMcpServers();
        if (r.errors.length) {
          for (const e of r.errors) console.error(ui.refreshError(e.name, e.error));
        }
        console.log(ui.refreshSummary(r.connected, r.total));
        return r.errors.length ? 1 : 0;
      } finally {
        disconnectAll();
      }
    }
    case 'enable': case 'disable': {
      try {
        const name = rest.find(t => !t.startsWith('--')) || rest[0];
        if (!name) throw new Error(`Missing MCP server name (mcp ${op} <name>)`);
        const r = await setMcpServerEnabled(name, op === 'enable');
        if (op === 'disable') {
          console.log(ui.disabled(name));
        } else if (r.connected) {
          console.log(ui.enabled(name, r.toolCount));
        } else {
          console.error(ui.enableFailed(name, r.error || ui.unknownError));
          return 1;
        }
        return 0;
      } catch (err) {
        console.error(String((err as Error).message));
        printUsage(lang);
        return 1;
      } finally {
        disconnectAll();
      }
    }
    case 'connect': {
      try {
        const name = rest.find(t => !t.startsWith('--')) || rest[0];
        if (!name) throw new Error('Missing MCP server name (mcp connect <name>)');
        const r = await connectMcpServer(name);
        if (r.connected) {
          console.log(ui.connected(name, r.toolCount));
          return 0;
        }
        console.error(ui.connectFailed(name, r.error || ui.unknownError));
        return 1;
      } catch (err) {
        console.error(String((err as Error).message));
        printUsage(lang);
        return 1;
      } finally {
        disconnectAll();
      }
    }
    case 'disconnect': {
      try {
        const name = rest.find(t => !t.startsWith('--')) || rest[0];
        if (!name) throw new Error('Missing MCP server name (mcp disconnect <name>)');
        disconnectMcpServer(name);
        console.log(ui.disconnected(name));
        return 0;
      } catch (err) {
        console.error(String((err as Error).message));
        printUsage(lang);
        return 1;
      } finally {
        disconnectAll();
      }
    }
    default:
      printUsage(lang);
      return 2;
  }
}
