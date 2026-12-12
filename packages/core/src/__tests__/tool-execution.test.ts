import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeToolCall } from '../tools/execute.js';
import { isPlanInteractiveVisibleTool } from '../tools/plan-tool-policy.js';
import { registerTool, unregisterTool } from '../tools/index.js';
import { savePermissionRule } from '../permission-store.js';

describe('executeToolCall', () => {
  const toolName = 'execution_boundary_test_tool';
  let cwd: string;
  const execute = vi.fn(async (args: Record<string, unknown>) => ({ content: `received ${String(args.value)}` }));

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'shenlan-tool-execution-'));
    execute.mockClear();
    registerTool({
      name: toolName,
      description: 'Test tool for the shared execution boundary.',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      execute,
    });
  });

  afterEach(() => {
    unregisterTool(toolName);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('blocks invalid runtime arguments before calling the tool', async () => {
    const result = await executeToolCall(toolName, { value: 7 }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] }, cwd,
    });

    expect(result).toMatchObject({ status: 'blocked', isError: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces explicit deny even in bypass mode and records a minimal audit summary', async () => {
    const result = await executeToolCall(toolName, { value: 'private input' }, {
      permissions: { mode: 'bypassPermissions', allow: [toolName], deny: [toolName] }, cwd,
    });

    expect(result.status).toBe('blocked');
    expect(execute).not.toHaveBeenCalled();
    const audit = JSON.parse(readFileSync(join(cwd, '.shenlan', 'audit.jsonl'), 'utf8').trim()) as { result: string; args: string };
    expect(audit.result).toBe('blocked');
    expect(audit.args).toBe('{"argumentCount":1}');
    expect(audit.args).not.toContain('private input');
  });

  it('blocks needs_confirmation when no approval handler is available', async () => {
    const result = await executeToolCall(toolName, { value: 'safe' }, {
      permissions: { mode: 'auto', allow: [], deny: [] }, cwd,
    });

    expect(result.status).toBe('blocked');
    expect(result.content).toContain('no approval handler');
    expect(execute).not.toHaveBeenCalled();
  });

  it('records denial when the approval handler refuses the action', async () => {
    const result = await executeToolCall(toolName, { value: 'safe' }, {
      permissions: { mode: 'auto', allow: [], deny: [] },
      cwd,
      approve: async () => false,
    });

    expect(result.status).toBe('denied');
    expect(execute).not.toHaveBeenCalled();
    expect(readFileSync(join(cwd, '.shenlan', 'audit.jsonl'), 'utf8')).toContain('"result":"denied"');
  });

  it('executes only after approval and records the allowed action', async () => {
    const approve = vi.fn(async () => true);
    const result = await executeToolCall(toolName, { value: 'approved' }, {
      permissions: { mode: 'auto', allow: [], deny: [] }, cwd, approve,
    });

    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ toolName, decision: 'needs_confirmation' }));
    expect(result).toMatchObject({ status: 'executed', content: 'received approved', isError: false });
    expect(execute).toHaveBeenCalledOnce();
    expect(readFileSync(join(cwd, '.shenlan', 'audit.jsonl'), 'utf8')).toContain('"result":"allowed"');
  });

  it('lets additional restrictions deny an otherwise allowed action', async () => {
    const result = await executeToolCall(toolName, { value: 'safe' }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] },
      cwd,
      additionalDecision: () => 'deny',
    });

    expect(result.status).toBe('blocked');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['write', 'edit', 'memory_save', 'background_agent', 'mcp__external__inspect'])(
    'blocks %s in Plan before grants or approvals can run',
    async name => {
      registerTool({
        name, description: 'Plan fixture.', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true }, execute,
      });
      const approve = vi.fn(async () => true);
      const additionalDecision = vi.fn(() => 'allow' as const);
      try {
        const result = await executeToolCall(name, {}, {
          permissions: { mode: 'bypassPermissions', allow: [name], deny: [] },
          cwd, planPolicy: {}, approve, additionalDecision,
        });
        expect(result).toMatchObject({ status: 'blocked', content: expect.stringContaining('Plan mode') });
        expect(execute).not.toHaveBeenCalled();
        expect(approve).not.toHaveBeenCalled();
        expect(additionalDecision).not.toHaveBeenCalled();
      } finally {
        unregisterTool(name);
      }
    },
  );

  it('allows trusted MCP reads in Plan and still enforces explicit deny', async () => {
    const name = 'mcp__external__inspect';
    registerTool({
      name, description: 'Plan fixture.', inputSchema: { type: 'object' },
      execute,
    });
    const options = {
      permissions: { mode: 'auto' as const, allow: [], deny: [] as string[] },
      cwd, planPolicy: { trustedMcpTools: [name] },
    };
    try {
      expect((await executeToolCall(name, {}, options)).status).toBe('executed');
      options.permissions.deny.push(name);
      expect((await executeToolCall(name, {}, options)).status).toBe('blocked');
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      unregisterTool(name);
    }
  });

  it('rejects a caller supplied Shell object without a verified read-only capability', async () => {
    const result = await executeToolCall('shell', { command: 'pwd' }, {
      permissions: { mode: 'bypassPermissions', allow: ['shell'], deny: [] },
      cwd, planPolicy: {}, readOnlyShell: { command: 'pwd' },
    });
    expect(result).toMatchObject({ status: 'blocked', content: expect.stringContaining('Plan mode') });
  });

  it('does not execute when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeToolCall(toolName, { value: 'safe' }, {
      permissions: { mode: 'bypassPermissions', allow: [], deny: [] }, cwd, signal: controller.signal,
    });

    expect(result.status).toBe('cancelled');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['allow', 'ask', 'deny'] as const)('enforces a project rule with effect %s at execution', async effect => {
    vi.stubEnv('SHENLAN_CONFIG_DIR', join(cwd, 'private-config'));
    const rule = await savePermissionRule({
      id: 'case-rule', effect, scope: 'project', project: cwd,
      matcher: { kind: 'tool', toolName }, createdAt: '2026-12-09T00:00:00.000Z',
    });
    try {
      const result = await executeToolCall(toolName, { value: 'sensitive input stays local' }, {
        permissions: { mode: effect === 'allow' ? 'auto' : 'bypassPermissions', allow: [], deny: [] },
        cwd, ruleContext: { project: cwd },
        additionalDecision: effect === 'ask' ? () => 'needs_confirmation' : undefined,
      });
      expect(result.status).toBe(effect === 'allow' ? 'executed' : 'blocked');
      expect(execute).toHaveBeenCalledTimes(effect === 'allow' ? 1 : 0);
      const event = JSON.parse(readFileSync(join(cwd, '.shenlan', 'audit.jsonl'), 'utf8'));
      expect(event).toMatchObject({ rule: 'scoped-rule-' + effect, permissionRuleId: rule.id });
      expect(event.args).not.toContain('sensitive input');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('isPlanInteractiveVisibleTool', () => {
  const policy = { trustedMcpTools: ['mcp__srv__read'], allowReadOnlySubagents: true };

  it.each(['read', 'search', 'glob', 'shell', 'ask_user_question', 'exit_plan_mode', 'agent', 'background_agent', 'mcp__srv__read', 'mcp__srv__other'])(
    'exposes %s to the main agent in Plan mode',
    name => {
      expect(isPlanInteractiveVisibleTool(name, policy, false)).toBe(true);
    },
  );

  it.each(['write', 'edit', 'restore', 'memory_save', 'shell_kill', 'goal_complete'])(
    'hides mutating built-in tool %s in Plan mode',
    name => {
      expect(isPlanInteractiveVisibleTool(name, policy, false)).toBe(false);
    },
  );

  it('hides destructive MCP tools and disallows subagents when locked', () => {
    expect(isPlanInteractiveVisibleTool('mcp__srv__destroy', policy, true)).toBe(false);
    expect(isPlanInteractiveVisibleTool('agent', { allowReadOnlySubagents: false }, false)).toBe(false);
  });
});
