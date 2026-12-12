import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveModelConfig } from '@shenlan/core';
import { runConnectionsCommand } from './connections.js';

describe('named API connection commands', () => {
  let tempDir: string;
  let projectDir: string;
  const originalConfigDir = process.env.SHENLAN_CONFIG_DIR;
  const originalKey = process.env.SHENLAN_TEST_CONNECTION_KEY;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'shenlan-connections-'));
    projectDir = join(tempDir, 'project');
    process.env.SHENLAN_CONFIG_DIR = join(tempDir, 'global');
    process.env.SHENLAN_TEST_CONNECTION_KEY = 'secret-fixture-key';
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
    else process.env.SHENLAN_CONFIG_DIR = originalConfigDir;
    if (originalKey === undefined) delete process.env.SHENLAN_TEST_CONNECTION_KEY;
    else process.env.SHENLAN_TEST_CONNECTION_KEY = originalKey;
    vi.unstubAllGlobals();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const addArgs = ['add', 'claude-work', '--name', 'Work', '--protocol', 'anthropic', '--base-url', 'https://api.anthropic.com', '--model', 'claude-sonnet-latest', '--api-key-env', 'SHENLAN_TEST_CONNECTION_KEY'];

  it('stores keys without echoing them and refuses to activate before tool verification', async () => {
    const added = await runConnectionsCommand(addArgs, projectDir);
    expect(added.exitCode).toBe(0);
    expect(added.message).not.toContain('secret-fixture-key');
    expect(added.message).toContain('verify');

    const listed = await runConnectionsCommand(['list'], projectDir);
    expect(listed.message).not.toContain('secret-fixture-key');
    expect(listed.message).toContain('claude-work');
    expect(listed.message).toContain('claude-sonnet-latest');

    const use = await runConnectionsCommand(['use', 'claude-work'], projectDir);
    expect(use.exitCode).toBe(2);
    expect(use.message).toMatch(/must support tool calling/i);
  });

  it('infers native search for known endpoints and rejects removing an inherited connection from the wrong scope', async () => {
    const qwen = await runConnectionsCommand([
      'add', 'qwen-work', '--name', 'Qwen Work', '--protocol', 'openai-responses',
      '--base-url', 'https://dashscope.aliyuncs.com/compatible-mode', '--model', 'qwen3.8-max',
      '--api-key-env', 'SHENLAN_TEST_CONNECTION_KEY',
    ], projectDir);
    expect(qwen.exitCode).toBe(0);
    expect(qwen.message).toContain('native search: qwen');
    expect(loadConfig(projectDir).modelConnections?.find(connection => connection.id === 'qwen-work')?.nativeSearch).toBe('qwen');

    const inheritedRemove = await runConnectionsCommand(['remove', 'qwen-work', '--project'], projectDir);
    expect(inheritedRemove.exitCode).toBe(2);
    expect(inheritedRemove.message).toContain('inherited from another scope');
    expect(loadConfig(projectDir).modelConnections?.some(connection => connection.id === 'qwen-work')).toBe(true);

    const openai = await runConnectionsCommand([
      'add', 'openai-work', '--name', 'OpenAI Work', '--protocol', 'openai-responses',
      '--base-url', 'https://api.openai.com/v1', '--model', 'gpt-5.1',
      '--api-key-env', 'SHENLAN_TEST_CONNECTION_KEY',
    ], projectDir);
    expect(openai.exitCode).toBe(0);
    expect(loadConfig(projectDir).modelConnections?.find(connection => connection.id === 'openai-work')?.nativeSearch).toBe('openai-responses');

    const gateway = await runConnectionsCommand([
      'add', 'gateway', '--name', 'Gateway', '--protocol', 'openai-responses',
      '--base-url', 'https://gateway.example/v1', '--model', 'gpt-5.1',
      '--api-key-env', 'SHENLAN_TEST_CONNECTION_KEY',
    ], projectDir);
    expect(gateway.exitCode).toBe(0);
    expect(loadConfig(projectDir).modelConnections?.find(connection => connection.id === 'gateway')?.nativeSearch).toBe('none');
  });

  it('verifies tool calling before making a connection active', async () => {
    await runConnectionsCommand(addArgs, projectDir);
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"message":{"usage":{"input_tokens":4}}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"probe-1","name":"shenlan_connection_probe","input":{"result":"tool_calling_supported"}}}\n\n'));
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {}\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));

    const verified = await runConnectionsCommand(['verify', 'claude-work'], projectDir);
    expect(verified.exitCode).toBe(0);
    expect(verified.message).toContain('verified');

    const switched = await runConnectionsCommand(['use', 'claude-work'], projectDir);
    expect(switched.exitCode).toBe(0);
    expect(loadConfig(projectDir).activeModelConnectionId).toBe('claude-work');
    expect(resolveModelConfig(loadConfig(projectDir))).toMatchObject({
      protocol: 'anthropic',
      model: 'claude-sonnet-latest',
      connectionId: 'claude-work',
      supportsTools: true,
      verified: true,
    });

    const remove = await runConnectionsCommand(['remove', 'claude-work'], projectDir);
    expect(remove.exitCode).toBe(2);
    expect(remove.message).toContain('Switch to another connection');
  });

  it('does not activate a project-only connection in the global scope', async () => {
    await runConnectionsCommand([...addArgs, '--project'], projectDir);
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"message":{"usage":{"input_tokens":4}}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"probe-1","name":"shenlan_connection_probe","input":{"result":"tool_calling_supported"}}}\n\n'));
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {}\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));

    const verified = await runConnectionsCommand(['verify', 'claude-work'], projectDir);
    expect(verified.exitCode).toBe(0);

    const switched = await runConnectionsCommand(['use', 'claude-work', '--global'], projectDir);
    expect(switched.exitCode).toBe(2);
    expect(switched.message).toContain('project scope');
  });

  it('localizes validation errors and removal notices according to config.language', async () => {
    mkdirSync(join(tempDir, 'global'), { recursive: true });
    writeFileSync(join(tempDir, 'global', 'config.json'), JSON.stringify({ language: 'zh-CN' }), 'utf-8');
    const missing = await runConnectionsCommand(['remove', 'nonexistent'], projectDir);
    expect(missing.exitCode).toBe(2);
    expect(missing.message).toContain('未找到连接「nonexistent」');
    const badId = await runConnectionsCommand(['add', 'bad id!'], projectDir);
    expect(badId.exitCode).toBe(2);
    expect(badId.message).toContain('连接 ID');

    await runConnectionsCommand(addArgs, projectDir);
    const removed = await runConnectionsCommand(['remove', 'claude-work'], projectDir);
    expect(removed.exitCode).toBe(0);
    expect(removed.message).toBe('已移除连接「claude-work」。');
  });
});
