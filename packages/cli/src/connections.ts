import {
  chatStream,
  globalConfigPath,
  loadConfig,
  maskSecret,
  projectConfigPath,
  readRawConfig,
  resolveActiveModelConnection,
  resolveModelConfig,
  writeConfigFile,
  type ModelConnection,
  type ModelConfig,
  type ModelProtocol,
  type NativeSearchProtocol,
  type ShenlanConfig,
} from '@shenlan/core';
import { langOf } from './i18n.js';

type Scope = 'global' | 'project';

interface ParsedArgs {
  positional: string[];
  values: Map<string, string>;
  scope?: Scope;
  error?: string;
}

const PROTOCOLS = new Set<ModelProtocol>(['openai-responses', 'openai-compatible', 'anthropic', 'gemini']);
const SEARCH_PROTOCOLS = new Set<NativeSearchProtocol>(['none', 'deepseek', 'qwen', 'openai-responses', 'anthropic', 'gemini']);
const PROBE_TOOL = {
  name: 'shenlan_connection_probe',
  description: 'Return the exact string "tool_calling_supported" to verify tool calls.',
  parameters: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] },
};

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const values = new Map<string, string>();
  let scope: Scope | undefined;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === '--global' || token === '--project') {
      if (scope) return { positional, values, error: 'Choose only one of --global or --project.' };
      scope = token === '--global' ? 'global' : 'project';
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    const value = args[index + 1];
    if (!value || value.startsWith('--')) return { positional, values, error: `Missing value for --${name}.` };
    values.set(name, value);
    index++;
  }
  return { positional, values, scope };
}

function scopePath(scope: Scope, cwd: string): string {
  return scope === 'global' ? globalConfigPath() : projectConfigPath(cwd);
}

function readScope(scope: Scope, cwd: string): Record<string, unknown> {
  return readRawConfig(scopePath(scope, cwd)) ?? {};
}

function profilesFrom(raw: Record<string, unknown>): ModelConnection[] {
  if (!Array.isArray(raw.modelConnections)) return [];
  return raw.modelConnections.filter((value): value is ModelConnection => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const profile = value as Record<string, unknown>;
    return typeof profile.id === 'string' && typeof profile.name === 'string' &&
      typeof profile.protocol === 'string' && typeof profile.baseUrl === 'string' &&
      typeof profile.apiKey === 'string' && typeof profile.model === 'string' &&
      typeof profile.maxTokens === 'number' && typeof profile.supportsTools === 'boolean' &&
      typeof profile.verified === 'boolean';
  });
}

function profileScope(id: string, cwd: string): Scope | null {
  if (profilesFrom(readScope('project', cwd)).some(profile => profile.id === id)) return 'project';
  if (profilesFrom(readScope('global', cwd)).some(profile => profile.id === id)) return 'global';
  return null;
}

function saveProfile(profile: ModelConnection, scope: Scope, cwd: string): void {
  const raw = readScope(scope, cwd);
  const profiles = profilesFrom(raw).filter(existing => existing.id !== profile.id);
  writeConfigFile(scopePath(scope, cwd), { ...raw, modelConnections: [...profiles, profile] });
}

function updateProfile(id: string, update: (profile: ModelConnection) => ModelConnection, cwd: string): void {
  const scope = profileScope(id, cwd);
  if (!scope) throw new Error(`Connection "${id}" was not found.`);
  const raw = readScope(scope, cwd);
  const profiles = profilesFrom(raw);
  const index = profiles.findIndex(profile => profile.id === id);
  if (index < 0) throw new Error(`Connection "${id}" was not found.`);
  profiles[index] = update(profiles[index]!);
  writeConfigFile(scopePath(scope, cwd), { ...raw, modelConnections: profiles });
}

function usage(language: 'en' | 'zh-CN'): string {
  return language === 'zh-CN'
    ? [
      '用法：shenlan connections list',
      '  shenlan connections add <id> --name <name> --protocol <openai-responses|openai-compatible|anthropic|gemini> --base-url <url> --model <model> --api-key-env <ENV> [--max-tokens <count>] [--search <none|deepseek|qwen|openai-responses|anthropic|gemini>] [--global|--project]',
      '  shenlan connections verify <id>',
      '  shenlan connections use <id> [--global|--project]',
      '  shenlan connections remove <id> [--global|--project]',
      '新增后先运行 verify；验证会发送一次很小的 API 工具调用请求。密钥不会通过命令参数传入或显示。',
    ].join('\n')
    : [
      'Usage: shenlan connections list',
      '  shenlan connections add <id> --name <name> --protocol <openai-responses|openai-compatible|anthropic|gemini> --base-url <url> --model <model> --api-key-env <ENV> [--max-tokens <count>] [--search <none|deepseek|qwen|openai-responses|anthropic|gemini>] [--global|--project]',
      '  shenlan connections verify <id>',
      '  shenlan connections use <id> [--global|--project]',
      '  shenlan connections remove <id> [--global|--project]',
      'Run verify after adding a connection. It sends one small API request that asks the model to call a test tool. API keys are read from an environment variable and are never displayed.',
    ].join('\n');
}

function formatList(config: ShenlanConfig, language: 'en' | 'zh-CN'): string {
  const profiles = profilesFrom(config as unknown as Record<string, unknown>);
  if (!profiles.length) return language === 'zh-CN' ? '尚未配置模型连接。' : 'No model connections are configured.';
  const activeId = config.activeModelConnectionId;
  const lines = profiles.map(profile => {
    const state = profile.verified && profile.supportsTools
      ? (language === 'zh-CN' ? '可用' : 'ready')
      : (language === 'zh-CN' ? '待验证' : 'needs verification');
    const active = profile.id === activeId ? (language === 'zh-CN' ? '（当前）' : ' (active)') : '';
    const key = profile.apiKey ? maskSecret(profile.apiKey) : (language === 'zh-CN' ? '未配置密钥' : 'no key');
    return `  ${profile.id}${active}  ${profile.protocol}  ${profile.model}  ${state}  key ${key}\n    ${profile.baseUrl}`;
  });
  return [`${language === 'zh-CN' ? '模型连接：' : 'Model connections:'}`, ...lines].join('\n');
}

function validateBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function inferNativeSearch(protocol: ModelProtocol, baseUrl: string, model: string): NativeSearchProtocol {
  if (protocol === 'anthropic' || protocol === 'gemini') return protocol;
  let host = '';
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return 'none'; }
  if (host === 'api.deepseek.com') return /^deepseek(?:-|$)/i.test(model) ? 'deepseek' : 'none';
  if (host === 'api.openai.com') return /^(?:gpt-|o[1-9](?:-|$))/i.test(model) ? 'openai-responses' : 'none';
  if (host === 'dashscope.aliyuncs.com') {
    if (/^qwen(?:-|\d|$)/i.test(model)) return 'qwen';
    if (/^deepseek(?:-|$)/i.test(model)) return 'openai-responses';
  }
  // Don't assume a custom compatible endpoint implements a vendor's search API.
  return 'none';
}

async function verifyProfile(profile: ModelConnection, config: ShenlanConfig): Promise<boolean> {
  const probe = { ...profile, supportsTools: true, verified: true };
  const probeConfig = {
    ...config,
    modelConnections: [...profilesFrom(config as unknown as Record<string, unknown>).filter(item => item.id !== profile.id), probe],
    activeModelConnectionId: profile.id,
  };
  return verifyModelTools(resolveModelConfig(probeConfig));
}

/** Check that the selected model can emit a function call before saving it. */
export async function verifyModelTools(modelConfig: ModelConfig): Promise<boolean> {
  return new Promise(resolve => {
    let complete = false;
    const timer = setTimeout(() => {
      if (!complete) resolve(false);
    }, 30_000).unref();
    void chatStream(modelConfig, [{
      role: 'user',
      content: 'Call shenlan_connection_probe now with result set to "tool_calling_supported". Do not reply with text.',
    }], [PROBE_TOOL], {
      onToken() {},
      onComplete(message) {
        complete = true;
        clearTimeout(timer);
        resolve(message.tool_calls?.some(call => call.function.name === PROBE_TOOL.name) === true);
      },
      onError() {
        complete = true;
        clearTimeout(timer);
        resolve(false);
      },
    }, AbortSignal.timeout(30_000)).catch(() => {
      complete = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export async function runConnectionsCommand(args: string[], cwd = process.cwd()): Promise<{ message: string; exitCode: number }> {
  const parsed = parseArgs(args);
  const config = loadConfig(cwd);
  const language = langOf(config.language);
  const fail = (message: string) => ({ message, exitCode: 2 });
  if (parsed.error) return fail(parsed.error);
  const [subcommand, id] = parsed.positional;
  if (!subcommand || subcommand === '--help' || subcommand === 'help') return { message: usage(language), exitCode: 0 };
  if (subcommand === 'list') return { message: formatList(config, language), exitCode: 0 };

  if (subcommand === 'add') {
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) return fail('Connection id must be 1–64 letters, numbers, hyphens, or underscores.');
    if (profilesFrom(config as unknown as Record<string, unknown>).some(profile => profile.id === id)) return fail(`Connection "${id}" already exists.`);
    const name = parsed.values.get('name');
    const protocol = parsed.values.get('protocol') as ModelProtocol | undefined;
    const baseUrl = parsed.values.get('base-url');
    const model = parsed.values.get('model');
    const keyEnv = parsed.values.get('api-key-env');
    const maxTokensRaw = parsed.values.get('max-tokens') ?? '8192';
    const maxTokens = Number(maxTokensRaw);
    const nativeSearch = (parsed.values.get('search') ?? (protocol && baseUrl && model
      ? inferNativeSearch(protocol, baseUrl, model)
      : 'none')) as NativeSearchProtocol;
    const apiKey = keyEnv ? process.env[keyEnv] : undefined;
    if (!name || !protocol || !baseUrl || !model || !keyEnv) return fail('Missing required option. Run "shenlan connections --help".');
    if (!name.trim() || !model.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(name) || /[\u0000-\u001f\u007f-\u009f]/u.test(model)) {
      return fail('Connection name and model must not contain control characters.');
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) return fail('--api-key-env must be a valid environment variable name.');
    if (!PROTOCOLS.has(protocol)) return fail('Protocol must be openai-responses, openai-compatible, anthropic, or gemini.');
    if (!SEARCH_PROTOCOLS.has(nativeSearch)) return fail('Unsupported native search protocol.');
    if ((nativeSearch === 'anthropic' && protocol !== 'anthropic') ||
        (nativeSearch === 'gemini' && protocol !== 'gemini') ||
        ((nativeSearch === 'openai-responses' || nativeSearch === 'deepseek' || nativeSearch === 'qwen') && protocol !== 'openai-compatible' && protocol !== 'openai-responses')) {
      return fail('The selected native search protocol is incompatible with the API protocol.');
    }
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) return fail('--max-tokens must be a positive safe integer.');
    if (!validateBaseUrl(baseUrl)) return fail('Base URL must be a valid HTTPS URL or a localhost HTTP URL without embedded credentials.');
    if (!apiKey) return fail(`Environment variable "${keyEnv}" is empty or unavailable.`);
    const profile: ModelConnection = {
      id,
      name,
      protocol,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      apiKey,
      model,
      maxTokens,
      supportsTools: false,
      verified: false,
      nativeSearch,
    };
    saveProfile(profile, parsed.scope ?? 'global', cwd);
    const success = language === 'zh-CN'
      ? `已保存连接「${name}」（原生搜索：${nativeSearch}）。运行 shenlan connections verify ${id} 验证工具调用后即可切换。`
      : `Saved connection "${name}" (native search: ${nativeSearch}). Run "shenlan connections verify ${id}" to verify tool calling before switching to it.`;
    return { message: success, exitCode: 0 };
  }

  if (!id) return fail(`Missing connection id.\n${usage(language)}`);
  const profile = profilesFrom(config as unknown as Record<string, unknown>).find(candidate => candidate.id === id);
  if (!profile) return fail(`Connection "${id}" was not found.`);

  if (subcommand === 'verify') {
    const valid = await verifyProfile(profile, config).catch(() => false);
    if (!valid) {
      const message = language === 'zh-CN'
        ? `连接「${id}」未通过工具调用验证；它不能作为 Agent 模型启用。`
        : `Connection "${id}" did not pass tool-calling verification and cannot be used as the Agent model.`;
      return fail(message);
    }
    updateProfile(id, current => ({ ...current, supportsTools: true, verified: true }), cwd);
    const message = language === 'zh-CN' ? `连接「${id}」已验证，支持工具调用。` : `Connection "${id}" is verified and supports tool calling.`;
    return { message, exitCode: 0 };
  }

  if (subcommand === 'use') {
    const scope = parsed.scope ?? profileScope(id, cwd) ?? 'global';
    const globalProfiles = profilesFrom(readScope('global', cwd));
    if (scope === 'global' && !globalProfiles.some(candidate => candidate.id === id)) {
      return fail(`Connection "${id}" is only available in project scope and cannot be selected globally.`);
    }
    try {
      resolveActiveModelConnection({
        ...config,
        ...(scope === 'global' ? { modelConnections: globalProfiles } : {}),
        activeModelConnectionId: id,
      });
    } catch (error) {
      return fail((error as Error).message);
    }
    const raw = readScope(scope, cwd);
    writeConfigFile(scopePath(scope, cwd), { ...raw, activeModelConnectionId: id });
    const message = language === 'zh-CN' ? `已切换到连接「${profile.name}」（${profile.model}）。` : `Switched to connection "${profile.name}" (${profile.model}).`;
    return { message, exitCode: 0 };
  }

  if (subcommand === 'remove') {
    if (config.activeModelConnectionId === id) return fail('Switch to another connection before removing the active connection.');
    const scope = parsed.scope ?? profileScope(id, cwd);
    if (!scope) return fail(`Connection "${id}" was not found.`);
    const raw = readScope(scope, cwd);
    const existing = profilesFrom(raw);
    if (!existing.some(candidate => candidate.id === id)) {
      return fail(`Connection "${id}" is inherited from another scope; remove it from that scope instead.`);
    }
    const next = existing.filter(candidate => candidate.id !== id);
    writeConfigFile(scopePath(scope, cwd), { ...raw, modelConnections: next });
    return { message: `Removed connection "${id}".`, exitCode: 0 };
  }

  return fail(`Unknown connections command "${subcommand}".\n${usage(language)}`);
}
