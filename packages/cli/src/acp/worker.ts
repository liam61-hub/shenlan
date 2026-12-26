import type { SessionUpdate, ToolKind } from '@agentclientprotocol/sdk';
import { mkdirSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  abortAllBackgroundTasks, connectMcpServers, createSession, disconnectAll, loadConfig,
  loadDotEnvFiles, loadSession, maskSensitive, messageTextOf, registerAllTools,
  setAgentActionRestriction, setAgentConfig, setAgentPermissions, setAgentPlanPolicy,
  setAgentRuleContext, setSafetyConfig, setSessionDir, setTranscribeRunner, stopAllBackgroundShellTasks, syncSessionMessages,
  upgradeLegacySystemPrompt, whisperTranscribeRunner, writeSessionMeta,
  type Session, type ShenlanConfig,
} from '@shenlan/core';
import { permissionContext } from '../commands/permissions.js';
import { currentPlanPolicy, getApprovedPlan, planActionInScope, setMode } from '../mode.js';
import { interactivePermissions, runAgentLoop, type AgentCallbacks } from '../repl.js';
import { getEffectiveModel, initRoutingFromConfig } from '../router.js';
import { gitRoot } from '../security.js';
import { applyAcpConfigOption, buildAcpConfigOptions } from './options.js';
import { acpSessionDirectory, claimSession } from './session-claim.js';
import type { PermissionChoice, WorkerCommand, WorkerEvent } from './worker-protocol.js';

const sessionDirectory = acpSessionDirectory();
const cwd = realpathSync.native(process.cwd());
let config: ShenlanConfig;
let session: Session;
let projectPath: string;
let releaseClaim: (() => void) | undefined;
let turn: AbortController | undefined;
let resolvePermission: ((choice: PermissionChoice) => void) | undefined;
let active: Promise<void> | undefined;

function send(event: WorkerEvent): void {
  if (process.connected) process.send?.(event, () => {});
}

async function open(sessionId?: string): Promise<void> {
  mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
  setSessionDir(sessionDirectory);
  const stored = sessionId === undefined ? createSession(undefined, cwd) : loadSession(sessionId);
  if (!stored || stored.projectPath !== cwd) {
    send({ type: 'error', reason: 'not-found' });
    return;
  }
  const release = claimSession(sessionDirectory, stored.id);
  if (!release) {
    send({ type: 'error', reason: 'busy' });
    return;
  }
  releaseClaim = release;
  // Read again under the claim in case the previous owner checkpointed while closing.
  const resumed = sessionId === undefined ? stored : loadSession(sessionId);
  if (!resumed || resumed.projectPath !== cwd) {
    send({ type: 'error', reason: 'not-found' });
    return;
  }
  session = resumed;
  projectPath = gitRoot(cwd) || cwd;
  loadDotEnvFiles(cwd);
  config = loadConfig();
  initRoutingFromConfig(config);
  setMode(config.permissions.mode);
  setAgentPermissions(interactivePermissions);
  setAgentPlanPolicy(currentPlanPolicy);
  setAgentRuleContext(() => permissionContext(projectPath));
  setAgentActionRestriction(agentConfig => {
    const approved = getApprovedPlan();
    if (!approved) return;
    return (name, args, directory, shell, destructive) =>
      planActionInScope(approved, name, args, directory, shell, destructive, agentConfig);
  });
  await registerAllTools();
  setAgentConfig(config, getEffectiveModel());
  setSafetyConfig(config);
  setTranscribeRunner(whisperTranscribeRunner);
  if (config.mcpServers?.length) await connectMcpServers(config.mcpServers);

  if (sessionId === undefined) {
    writeSessionMeta(session);
    syncSessionMessages(session.id, session.messages);
  }
  const history: SessionUpdate[] = [];
  for (const message of session.messages) {
    if (message.role === 'system' && typeof message.content === 'string') {
      message.content = upgradeLegacySystemPrompt(message.content);
    }
    if (message.role === 'user' || message.role === 'assistant') {
      const text = messageTextOf(message);
      if (text) history.push({
        sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
        content: { type: 'text', text },
      });
    }
  }
  send({ type: 'opened', sessionId: session.id, history, configOptions: buildAcpConfigOptions(config) });
}

function setConfig(configId: string, value: string): void {
  if (turn) {
    send({ type: 'error', reason: 'busy' });
    return;
  }
  const configOptions = applyAcpConfigOption(config, configId, value);
  if (!configOptions) {
    send({ type: 'error', reason: 'invalid' });
    return;
  }
  send({ type: 'config-updated', configOptions });
}

function toolKind(name: string): ToolKind {
  switch (name) {
    case 'read': return 'read';
    case 'write': case 'edit': return 'edit';
    case 'glob': case 'search': case 'web_search': return 'search';
    case 'shell': return 'execute';
    case 'web_fetch': return 'fetch';
    default: return 'other';
  }
}

async function prompt(text: string): Promise<void> {
  const controller = new AbortController();
  const turnId = randomUUID();
  const toolId = (id: string) => `${turnId}:${id}`;
  turn = controller;
  session.messages.push({ role: 'user', content: text, submittedAt: Date.now() });
  const update = (value: SessionUpdate) => send({ type: 'update', update: value });
  const openTools = new Map<string, string>();
  const settled = new Set<string>();
  const settle = (id: string, status: 'completed' | 'failed') => {
    if (settled.has(id)) return;
    settled.add(id);
    update({ sessionUpdate: 'tool_call_update', toolCallId: toolId(id), status });
    openTools.delete(id);
  };
  const callbacks: AgentCallbacks = {
    onToken: token => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: token } }),
    onToolStart(id, name, detail) {
      openTools.set(id, name);
      update({ sessionUpdate: 'tool_call', toolCallId: toolId(id), title: maskSensitive([name, detail].filter(Boolean).join(' ')), kind: toolKind(name), status: 'pending' });
    },
    onToolDone: id => settle(id, 'completed'),
    onToolError: id => settle(id, 'failed'),
    async onConfirm(info) {
      if (controller.signal.aborted) return 'abort';
      if (info.kind === 'high-risk' || info.kind === 'question') return 'deny';
      const activeId = [...openTools].reverse().find(([, name]) => name === info.toolName)?.[0];
      const id = activeId ?? randomUUID();
      const title = maskSensitive(info.command || info.description || info.toolName);
      const kind = info.kind === 'plan' ? 'switch_mode' : toolKind(info.toolName);
      const locations = [...new Set([...info.paths, info.downloadProgressPath].filter((path): path is string => Boolean(path)))].map(path => ({ path }));
      const details = [
        ...(info.planDetails ?? []),
        ...(info.shellScope ? [`Working directory: ${info.shellScope.cwd}`] : []),
        ...(info.downloadProgressPath ? [`Monitor download: ${info.downloadProgressPath}`] : []),
      ].join('\n');
      if (!activeId) update({ sessionUpdate: 'tool_call', toolCallId: toolId(id), title, kind, status: 'pending' });
      const choice = await new Promise<PermissionChoice>(resolve => {
        resolvePermission = resolve;
        send({ type: 'permission', language: info.language, toolCall: {
          toolCallId: toolId(id), title, kind, locations,
          ...(details && { content: [{ type: 'content', content: { type: 'text', text: maskSensitive(details) } }] }),
        } });
      });
      resolvePermission = undefined;
      if (!activeId) settle(id, choice === 'allow' ? 'completed' : 'failed');
      else if (choice === 'allow') update({ sessionUpdate: 'tool_call_update', toolCallId: toolId(id), status: 'in_progress' });
      return choice;
    },
    onComplete() {},
    onError() {},
  };
  try {
    const outcome = await runAgentLoop(text, config, session.messages, callbacks, controller.signal,
      undefined, projectPath, false, session.id);
    for (const id of openTools.keys()) settle(id, 'failed');
    syncSessionMessages(session.id, session.messages);
    if (outcome === 'failed') send({ type: 'error', reason: 'failed' });
    else send({ type: 'completed', stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' });
  } finally {
    turn = undefined;
  }
}

function cancel(): void {
  turn?.abort();
  resolvePermission?.('abort');
}

async function stop(): Promise<void> {
  cancel();
  abortAllBackgroundTasks();
  await active?.catch(() => {});
  await stopAllBackgroundShellTasks();
  disconnectAll();
  process.exit(0);
}

process.on('exit', () => releaseClaim?.());
process.once('disconnect', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
process.on('message', (message: WorkerCommand) => {
  switch (message.type) {
    case 'cancel': cancel(); return;
    case 'permission': resolvePermission?.(message.choice); return;
    case 'open': active = open(message.sessionId); break;
    case 'prompt': active = prompt(message.text); break;
    case 'set-config': setConfig(message.configId, message.value); return;
  }
  void active.catch(() => send({ type: 'error', reason: 'failed' }));
});
