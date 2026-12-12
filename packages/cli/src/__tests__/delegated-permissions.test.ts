import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalizePermissionPath, clearBackgroundTasks, DEFAULT_CONFIG, executeToolCall, listAgentTasks, readAuditEvents, recordPreferenceObservation,
  registerAllTools, savePermissionRule, setAgentActionRestriction, setAgentConfig, setAgentPermissions, setAgentPlanPolicy,
} from '@shenlan/core';
import { runAgents } from '../agents.js';
import {
  approvePlanImplementation, currentPlanPolicy, finishPlanImplementation, getApprovedPlan, planActionInScope,
  planEffect, presentPlan, setMode,
} from '../mode.js';
import { interactivePermissions, launchLiveBackgroundTask } from '../repl.js';
import { initRoutingFromConfig } from '../router.js';

const entryPoints = ['agent', 'background_agent', '/agents', 'live'] as const;

describe('delegated permission enforcement', () => {
  let cwd: string;
  let oldCwd: string;
  let target: string;
  let pitfallFile: string;
  const config = {
    ...DEFAULT_CONFIG,
    permissions: { mode: 'bypassPermissions' as const, allow: [], deny: [] },
  };

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'shenlan-delegated-policy-'));
    oldCwd = process.cwd();
    process.chdir(cwd);
    cwd = process.cwd();
    vi.stubEnv('SHENLAN_CONFIG_DIR', join(cwd, 'config'));
    vi.stubEnv('XDG_CONFIG_HOME', join(cwd, 'xdg'));
    vi.stubEnv('APPDATA', join(cwd, 'appdata'));
    vi.stubEnv('XDG_DATA_HOME', join(cwd, 'data'));
    vi.stubEnv('LOCALAPPDATA', join(cwd, 'localappdata'));
    target = join(cwd, 'delegated-fixture.txt');
    pitfallFile = join(cwd, '.shenlan', 'pitfalls.md');
    setMode('bypassPermissions');
    setAgentConfig(config, config.model.model);
    setAgentPermissions(interactivePermissions);
    setAgentPlanPolicy(currentPlanPolicy);
    setAgentActionRestriction((agentConfig) => {
      const approved = getApprovedPlan();
      if (!approved) return;
      return (name, args, cwd, shell, destructive) => planActionInScope(approved, name, args, cwd, shell, destructive, agentConfig);
    });
    initRoutingFromConfig(config);
    await registerAllTools(config);
  });

  afterEach(() => {
    clearBackgroundTasks();
    setMode('auto');
    setAgentPermissions(undefined);
    setAgentPlanPolicy(undefined);
    setAgentActionRestriction(undefined);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.chdir(oldCwd);
    rmSync(cwd, { recursive: true, force: true });
  });

  // Replace only the provider transport. A real model loop and executor handle the tool call.
  function proposeTool(
    name = 'write',
    args: Record<string, unknown> = { file_path: target, content: 'delegated output' },
    beforeProposal?: () => void,
  ): void {
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { input: Array<{ type: string; output?: string }> };
      const result = request.input.find(item => item.type === 'function_call_output');
      if (!result) beforeProposal?.();
      const output = result
        ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: result.output }] }]
        : [{ type: 'function_call', call_id: 'child-call', name, arguments: JSON.stringify(args) }];
      return new Response('data: ' + JSON.stringify({
        type: 'response.completed', response: { status: 'completed', output },
      }) + '\n\n');
    });
  }

  async function requireBackgroundCompletion() {
    await vi.waitFor(() => expect(
      listAgentTasks().filter(task => task.origin === 'background_agent' || task.origin === 'auto'),
    ).toEqual([
      expect.objectContaining({ status: 'done' }),
    ]));
  }

  async function runDelegate(entry: (typeof entryPoints)[number]): Promise<void> {
    if (entry === '/agents') {
      expect(await runAgents('1. First check\n2. Second check', config)).toContain('2/2');
    } else if (entry === 'live') {
      launchLiveBackgroundTask('Check the fixture', config, config.model.model, cwd);
      await requireBackgroundCompletion();
    } else {
      const result = await executeToolCall(entry, { goal: 'Check the fixture', task: 'Inspect the fixture' }, {
        cwd, permissions: config.permissions, ruleContext: { project: cwd },
      });
      expect(result.status).toBe('executed');
      if (entry === 'background_agent') await requireBackgroundCompletion();
    }
  }

  function presentFilePlan(path: string) {
    const file = canonicalizePermissionPath(path, cwd);
    if (file === undefined) throw new Error('Expected a canonical path for the planned fixture');
    return presentPlan('Update the named fixture.', { files: [file], actions: [] });
  }

  it('filters delegated prompt preferences using the subtask and canonical project', async () => {
    for (const [key, condition, behavior, observationHash] of [
      ['testing', 'when running Python tests', 'Use the specialized Python test runner.', 'b'.repeat(64)],
      ['language', 'when replying', 'Keep the summary short.', 'c'.repeat(64)],
    ] as const) {
      await recordPreferenceObservation({
        key, condition, behavior, observationHash, project: cwd, scope: 'project',
        signalKind: 'direct', confidence: 1, evidenceSummary: 'Fixture preference', sessionHash: 'a'.repeat(64),
      });
    }
    let requestBody = '';
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      requestBody = String(init.body);
      return new Response('data: ' + JSON.stringify({
        type: 'response.completed',
        response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [
          { type: 'output_text', text: 'The translation is ready.' },
        ] }] },
      }) + '\n\n');
    });

    const result = await executeToolCall('agent', { goal: 'Translate', task: 'Translate this message into Japanese.' }, {
      cwd, permissions: config.permissions, ruleContext: { project: cwd },
    });
    expect(result.status).toBe('executed');
    expect(requestBody).toContain('Keep the summary short.');
    expect(requestBody).not.toContain('Use the specialized Python test runner.');
  });

  it.each(entryPoints)(
    'blocks a hard pitfall and audits the denial for %s',
    async entry => {
      mkdirSync(join(cwd, '.shenlan'));
      writeFileSync(pitfallFile, '# Block fixture writes\nseverity: hard\nhits: 0\ntrigger: delegated-fixture.txt\n');
      proposeTool();

      await runDelegate(entry);

      const count = entry === '/agents' ? 2 : 1;
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(pitfallFile, 'utf8')).toContain(`hits: ${count}`);
      const audit = readAuditEvents(cwd).filter(item => item.tool === 'write');
      expect(audit).toHaveLength(count);
      expect(audit.every(item => item.rule === 'pitfall' && item.result === 'blocked')).toBe(true);
    },
  );

  it.each(['auto', 'bypassPermissions'] as const)(
    'uses a scoped allow in a live task launched in %s and executing in Auto',
    async startMode => {
      await savePermissionRule({
        id: 'delegated-write-allow', scope: 'project', project: cwd, effect: 'allow',
        createdAt: '2026-12-09T00:00:00.000Z', matcher: { kind: 'path', toolName: 'write', path: target },
      });
      setMode(startMode);
      proposeTool('write', { file_path: target, content: 'delegated output' }, () => setMode('auto'));

      launchLiveBackgroundTask('Write the fixture', config, config.model.model, cwd);
      await requireBackgroundCompletion();

      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('delegated output');
      expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
        tool: 'write', rule: 'scoped-rule-allow', result: 'allowed', permissionRuleId: 'delegated-write-allow',
      }));
    },
  );

  it.each(entryPoints)(
    'blocks an unapproved %s write when the session tightens to Auto',
    async entry => {
      proposeTool('write', { file_path: target, content: 'delegated output' }, () => setMode('auto'));

      await runDelegate(entry);

      expect(existsSync(target)).toBe(false);
      expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
        tool: 'write', rule: 'confirm-required', result: 'blocked',
      }));
    },
  );

  it('keeps the launch-time Auto restrictions when a live session switches to Bypass', async () => {
    setMode('auto');
    proposeTool('write', { file_path: target, content: 'delegated output' }, () => setMode('bypassPermissions'));

    await runDelegate('live');

    expect(existsSync(target)).toBe(false);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'write', rule: 'confirm-required', result: 'blocked',
    }));
  });

  it.each(['ask', 'deny'] as const)('keeps an explicit scoped %s in Bypass', async effect => {
    await savePermissionRule({
      id: 'delegated-write-restricted', scope: 'project', project: cwd, effect,
      createdAt: '2026-12-09T00:00:00.000Z', matcher: { kind: 'path', toolName: 'write', path: target },
    });
    proposeTool();

    await runDelegate('live');

    expect(existsSync(target)).toBe(false);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'write', rule: `scoped-rule-${effect}`, result: 'blocked', permissionRuleId: 'delegated-write-restricted',
    }));
  });

  it('leaves pitfall hits untouched when a verified Shell read runs in Plan', async () => {
    mkdirSync(join(cwd, '.shenlan'));
    const pitfall = '# Shell advisories\nseverity: hard\nhits: 0\ntrigger: pwd\n';
    writeFileSync(pitfallFile, pitfall);
    setMode('plan');
    proposeTool('shell', { command: 'pwd' });

    launchLiveBackgroundTask('Show this directory', config, config.model.model, cwd);
    await requireBackgroundCompletion();

    expect(readFileSync(pitfallFile, 'utf8')).toBe(pitfall);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'shell', rule: 'shell-read-only', result: 'allowed',
    }));
  });

  it.each(entryPoints)('blocks a write outside the approved implementation scope from %s', async entry => {
    setMode('plan');
    const scope = presentFilePlan(join(cwd, 'approved.txt'));
    approvePlanImplementation('bypassPermissions', scope);
    proposeTool('write', { file_path: target, content: 'delegated output' }, finishPlanImplementation);

    await runDelegate(entry);

    expect(existsSync(target)).toBe(false);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'write', rule: 'policy', result: 'blocked',
    }));
  });

  it.each(['direct', 'alias'] as const)('executes an approved write and a verified Shell read (path: %s)', async pathKind => {
    if (pathKind === 'alias') {
      const directory = join(cwd, 'fixture');
      const alias = join(cwd, 'fixture-alias');
      mkdirSync(directory);
      symlinkSync(directory, alias, 'junction');
      target = join(alias, 'delegated-fixture.txt');
    }
    setMode('plan');
    const scope = presentFilePlan(target);
    approvePlanImplementation('bypassPermissions', scope);
    proposeTool();
    await runDelegate('agent');
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({ tool: 'write', result: 'allowed' }));
    expect(readFileSync(target, 'utf8')).toBe('delegated output');

    proposeTool('shell', { command: 'pwd' });
    await runDelegate('agent');
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'shell', rule: 'shell-read-only', result: 'allowed',
    }));
  });

  it('inherits the implementation scope when an approved delegate starts a nested background task', async () => {
    setMode('plan');
    const request = { goal: 'Nested check', task: 'Inspect the fixture' };
    const action = planEffect('background_agent', request, cwd, undefined, undefined, config)?.action;
    if (!action) throw new Error('Expected an exact action for the background delegate');
    const scope = presentPlan('Delegate the fixture check.', {
      files: [], actions: [action],
    });
    approvePlanImplementation('bypassPermissions', scope);
    proposeTool('background_agent', request, () => {
      finishPlanImplementation();
      proposeTool();
    });

    await runDelegate('agent');
    await requireBackgroundCompletion();

    expect(existsSync(target)).toBe(false);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'write', rule: 'policy', result: 'blocked',
    }));
  });

  it.each(['agent', 'background_agent'] as const)(
    'allows read-only %s in Plan mode with read-only tools and prompt',
    async entry => {
      setMode('plan');
      let seenToolNames: string[] = [];
      let seenPrompt = '';
      vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
        const request = JSON.parse(String(init.body)) as {
          tools?: Array<{ name?: string; function?: { name: string } }>;
          input: Array<{ type?: string; role?: string; content?: unknown; output?: string }>;
        };
        const result = request.input.find(item => item.type === 'function_call_output');
        if (!result) {
          seenToolNames = (request.tools ?? []).map(t => t.name ?? t.function?.name ?? '');
          seenPrompt = JSON.stringify(request.input);
        }
        const output = result
          ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: result.output }] }]
          : [{ type: 'function_call', call_id: 'child-call', name: 'shell', arguments: JSON.stringify({ command: 'pwd' }) }];
        return new Response('data: ' + JSON.stringify({
          type: 'response.completed', response: { status: 'completed', output },
        }) + '\n\n');
      });

      const result = await executeToolCall(entry, { goal: 'Inspect repo', task: 'Check working directory' }, {
        cwd,
        permissions: config.permissions,
        planPolicy: () => currentPlanPolicy(config),
        ruleContext: { project: cwd },
      });
      expect(result.status).toBe('executed');
      if (entry === 'background_agent') await requireBackgroundCompletion();

      expect(seenPrompt).toContain('[PLAN MODE — READ-ONLY]');
      expect(seenToolNames).toContain('read');
      expect(seenToolNames).toContain('search');
      expect(seenToolNames).toContain('shell');
      expect(seenToolNames).not.toContain('write');
      expect(seenToolNames).not.toContain('edit');
      expect(seenToolNames).not.toContain('background_agent');
      expect(seenToolNames).not.toContain('ask_user_question');
      expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
        tool: 'shell', rule: 'shell-read-only', result: 'allowed',
      }));
    },
  );

  it('blocks writes and nested background_agent inside a Plan-mode sub-agent even after leaving Plan mode', async () => {
    setMode('plan');
    proposeTool('write', { file_path: target, content: 'should not write' }, () => setMode('bypassPermissions'));

    const writeAttempt = await executeToolCall('agent', { goal: 'Explore', task: 'Read files only' }, {
      cwd,
      permissions: config.permissions,
      planPolicy: () => currentPlanPolicy(config),
      ruleContext: { project: cwd },
    });
    expect(writeAttempt.status).toBe('executed');
    expect(existsSync(target)).toBe(false);
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'write', rule: 'plan-mode', result: 'blocked',
    }));

    setMode('plan');
    proposeTool('background_agent', { goal: 'Nested', task: 'Try spawning nested agent' });
    const nestedAttempt = await executeToolCall('agent', { goal: 'Explore', task: 'Inspect module' }, {
      cwd,
      permissions: config.permissions,
      planPolicy: () => currentPlanPolicy(config),
      ruleContext: { project: cwd },
    });
    expect(nestedAttempt.status).toBe('executed');
    expect(readAuditEvents(cwd)).toContainEqual(expect.objectContaining({
      tool: 'background_agent', rule: 'plan-mode', result: 'blocked',
    }));
  });

  it('keeps planEffect requiring approval for agent and background_agent during implementation', () => {
    expect(planEffect('agent', { goal: 'Edit code', task: 'Modify files' }, cwd, undefined, undefined, config)?.action)
      .toBeDefined();
    expect(planEffect('background_agent', { goal: 'Edit code', task: 'Modify files' }, cwd, undefined, undefined, config)?.action)
      .toBeDefined();
  });
});
