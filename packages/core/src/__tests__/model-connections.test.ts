import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CONFIG,
  hasAnyProviderKey,
  loadConfig,
  resolveActiveModelConnection,
  resolveApiKey,
  resolveBaseUrl,
  resolveModelConfig,
  resolveModelProvider,
  updateConfig,
} from '../config.js';

const connection = {
  id: 'claude-work',
  name: 'Claude Work',
  protocol: 'anthropic' as const,
  baseUrl: 'https://api.anthropic.com',
  apiKey: 'fixture-key',
  model: 'claude-sonnet-latest',
  maxTokens: 8192,
  supportsTools: true,
  verified: true,
  nativeSearch: 'anthropic' as const,
};

const savedEnv = new Map<string, string | undefined>();
const envNames = ['TAVILY_API_KEY', 'SHENLAN_API_KEY', 'CLAUDE_WORK_API_KEY'];

beforeEach(() => {
  for (const name of envNames) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of envNames) {
    const value = savedEnv.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

function configured() {
  return {
    ...DEFAULT_CONFIG,
    modelConnections: [connection],
    activeModelConnectionId: connection.id,
  };
}

describe('named model connections', () => {
  it('resolves the active protocol and endpoint as the agent model configuration', () => {
    const config = configured();
    const { apiKey: credential } = connection;

    expect(resolveActiveModelConnection(config)).toEqual(connection);
    expect(resolveModelConfig(config)).toEqual({
      baseUrl: connection.baseUrl,
      apiKey: credential,
      model: connection.model,
      maxTokens: connection.maxTokens,
      protocol: connection.protocol,
      connectionId: connection.id,
      supportsTools: true,
      verified: true,
      nativeSearch: 'anthropic',
    });
  });

  it('keeps the selected connection when an explicit model id is used', () => {
    const config = configured();

    expect(resolveModelConfig(config, 'claude-opus-latest').model).toBe('claude-opus-latest');
    expect(resolveModelProvider(config, 'claude-opus-latest')).toBe(connection.id);
    expect(resolveBaseUrl(config, 'claude-opus-latest')).toBe(connection.baseUrl);
    expect(resolveApiKey(config, connection.id)).toBe('');
  });

  it('does not leak a selected connection key into another provider', () => {
    expect(resolveApiKey(configured(), 'tavily')).toBe('');
    const collision = { ...connection, id: 'tavily' };
    expect(resolveApiKey({ ...DEFAULT_CONFIG, modelConnections: [collision], activeModelConnectionId: 'tavily' }, 'tavily')).toBe('');
    expect(hasAnyProviderKey({ ...DEFAULT_CONFIG, modelConnections: [connection], activeModelConnectionId: connection.id })).toBe(true);
  });

  it('infers native search from the selected model and trusted endpoint, not a model name alone', () => {
    const direct = { ...DEFAULT_CONFIG, model: { ...DEFAULT_CONFIG.model, model: 'deepseek-v4-flash' } };
    expect(resolveModelConfig(direct, 'gpt-5.1').nativeSearch).toBe('openai-responses');
    expect(resolveModelConfig({
      ...direct,
      model: { ...direct.model, baseUrl: 'https://api.deepseek.com' },
    }, 'gpt-5.1').nativeSearch).toBe('openai-responses');
    expect(resolveModelConfig({
      ...direct,
      model: { ...direct.model, baseUrl: 'https://gateway.example/v1' },
    }).nativeSearch).toBe('none');
    expect(resolveModelConfig({
      ...direct,
      model: { ...direct.model, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode', model: 'deepseek-v4-pro-0813' },
    }).nativeSearch).toBe('openai-responses');
  });

  it('loads persisted model effort and keeps the legacy OpenAI protocol alias on the Responses path', () => {
    const root = mkdtempSync(join(tmpdir(), 'shenlan-model-effort-'));
    const saved = process.env.SHENLAN_CONFIG_DIR;
    try {
      process.env.SHENLAN_CONFIG_DIR = root;
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'config.json'), JSON.stringify({
        model: { ...DEFAULT_CONFIG.model, baseUrl: 'https://gateway.example/v1', model: 'gpt-6.2-astra', protocol: 'openai-compatible' },
        providerKeys: { openai: 'fixture-key' },
        modelEfforts: { 'gpt-6.2-astra': 'high' },
      }), 'utf8');

      const config = loadConfig(root);
      expect(config.modelEfforts).toEqual({ 'gpt-6.2-astra': 'high' });
      expect(resolveModelConfig(config)).toMatchObject({ protocol: 'openai-compatible', reasoningEffort: 'high' });
      updateConfig({ modelEfforts: { 'gpt-6.2-astra': 'medium' } }, { scope: 'global' });
      expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))).toMatchObject({
        modelEfforts: { 'gpt-6.2-astra': 'medium' },
      });
      expect(resolveModelConfig(loadConfig(root))).toMatchObject({ reasoningEffort: 'medium' });
      updateConfig({ modelEfforts: {} }, { scope: 'global' });
      expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).modelEfforts).toEqual({});
      expect(resolveModelConfig(loadConfig(root)).reasoningEffort).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.SHENLAN_CONFIG_DIR;
      else process.env.SHENLAN_CONFIG_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing or tool-incompatible active connections', () => {
    expect(() => resolveActiveModelConnection({
      ...DEFAULT_CONFIG,
      activeModelConnectionId: 'missing',
      modelConnections: [],
    })).toThrow(/active model connection .* not found/i);
    expect(() => resolveActiveModelConnection({
      ...DEFAULT_CONFIG,
      activeModelConnectionId: connection.id,
      modelConnections: [{ ...connection, supportsTools: false }],
    })).toThrow(/must support tool calling/i);
  });

  it.each([
    ['anthropic', 'claude-sonnet-example', 'https://api.anthropic.com'],
    ['gemini', 'gemini-example', 'https://generativelanguage.googleapis.com'],
  ])('uses the %s preset protocol and native search when switching models', (provider, model, baseUrl) => {
    const config = {
      ...DEFAULT_CONFIG,
      model: { ...DEFAULT_CONFIG.model, baseUrl: 'https://older-gateway.example' },
      providerBaseUrls: { [provider]: baseUrl },
      providerModels: { [provider]: [model] },
    };
    expect(resolveBaseUrl(config, model)).toBe(baseUrl);
    expect(resolveModelConfig(config, model)).toMatchObject({ protocol: provider, nativeSearch: provider });
    expect(resolveModelConfig(config, 'gpt-5.1')).toMatchObject({ protocol: 'openai-responses' });
    expect(resolveModelConfig({
      ...config, providerBaseUrls: { [provider]: 'https://compatible.example' },
    }, model)).toMatchObject({ protocol: 'openai-responses' });
  });

  it('accepts a bracketed IPv6 loopback endpoint over HTTP', () => {
    expect(resolveActiveModelConnection({
      ...DEFAULT_CONFIG,
      activeModelConnectionId: connection.id,
      modelConnections: [{ ...connection, baseUrl: 'http://[::1]:8080/v1' }],
    })).toMatchObject({ baseUrl: 'http://[::1]:8080/v1' });
  });

  it('merges project profiles over global profiles with the same id', () => {
    const root = mkdtempSync(join(tmpdir(), 'shenlan-model-profiles-'));
    const global = join(root, 'global');
    const project = join(root, 'project');
    const saved = process.env.SHENLAN_CONFIG_DIR;
    try {
      process.env.SHENLAN_CONFIG_DIR = global;
      mkdirSync(global, { recursive: true });
      mkdirSync(join(project, '.shenlan'), { recursive: true });
      writeFileSync(join(global, 'config.json'), JSON.stringify({ modelConnections: [connection] }), 'utf8');
      writeFileSync(join(project, '.shenlan', 'config.json'), JSON.stringify({
        modelConnections: [{ ...connection, name: 'Project Claude', model: 'claude-opus-latest' }],
        activeModelConnectionId: connection.id,
      }), 'utf8');

      const config = loadConfig(project);

      expect(config.modelConnections).toHaveLength(1);
      expect(config.modelConnections?.[0]).toMatchObject({ name: 'Project Claude', model: 'claude-opus-latest' });
      expect(resolveModelConfig(config)).toMatchObject({ model: 'claude-opus-latest', connectionId: connection.id });
    } finally {
      if (saved === undefined) delete process.env.SHENLAN_CONFIG_DIR;
      else process.env.SHENLAN_CONFIG_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
