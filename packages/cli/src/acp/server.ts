import {
  agent, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentContext, type ContentBlock, type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { deleteSession, setSessionDir } from '@shenlan/core';
import { VERSION } from '../version.js';
import { acpSessionDirectory } from './session-claim.js';
import { SessionWorker, SessionWorkerError } from './session-worker.js';

function workingDirectory(input: string): string {
  if (!isAbsolute(input)) throw RequestError.invalidParams(undefined, 'The working directory must be absolute');
  try {
    const cwd = realpathSync.native(input);
    if (statSync(cwd).isDirectory()) return cwd;
  } catch { /* Report the same error for a missing or inaccessible directory. */ }
  throw RequestError.invalidParams(undefined, 'The working directory is not an accessible directory');
}

function promptText(blocks: ContentBlock[]): string {
  const parts = blocks.map(block => {
    if (block.type !== 'text') throw RequestError.invalidParams(undefined, 'This session accepts text prompts');
    return block.text;
  });
  const text = parts.join('\n').trim();
  if (!text) throw RequestError.invalidParams(undefined, 'Prompt text is required');
  return text;
}

function workerError(error: unknown, sessionId?: string): RequestError {
  if (error instanceof SessionWorkerError) {
    if (error.reason === 'not-found' && sessionId) return RequestError.sessionNotFound(sessionId);
    if (error.reason === 'busy') return RequestError.invalidRequest(undefined, 'The session is already in use');
    if (error.reason === 'invalid') return RequestError.invalidParams(undefined, 'Invalid session configuration option');
  }
  return RequestError.internalError(undefined, 'Shenlan could not complete the session operation');
}

export async function runAcp(): Promise<void> {
  const workers = new Set<SessionWorker>();
  const sessions = new Map<string, SessionWorker>();
  const cancelPrompt = new Map<string, () => void>();
  let initialized = false;
  const open = async (cwd: string, signal: AbortSignal, sessionId?: string) => {
    if (!initialized) throw RequestError.invalidRequest(undefined, 'Initialize ACP first');
    if (signal.aborted) throw RequestError.requestCancelled();
    const worker = new SessionWorker(workingDirectory(cwd));
    workers.add(worker);
    const stop = () => { void worker.close(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await worker.request({ type: 'open', sessionId });
      if (result.type !== 'opened') throw new SessionWorkerError('failed');
      const id = result.sessionId;
      sessions.set(id, worker);
      void worker.closed.then(() => { if (sessions.get(id) === worker) sessions.delete(id); });
      return result;
    } catch (error) {
      await worker.close();
      if (signal.aborted) throw RequestError.requestCancelled();
      throw workerError(error, sessionId);
    } finally {
      signal.removeEventListener('abort', stop);
      void worker.closed.then(() => workers.delete(worker));
    }
  };

  const notify = (client: AgentContext, sessionId: string, update: SessionUpdate) =>
    client.notify('session/update', { sessionId, update });

  const app = agent({ name: 'shenlan' })
    .onRequest('initialize', () => {
      initialized = true;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'shenlan', title: 'Shenlan', version: VERSION },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, delete: {} } },
      };
    })
    .onRequest('session/new', async ({ params, signal }) => {
      const { sessionId, configOptions } = await open(params.cwd, signal);
      return { sessionId, configOptions };
    })
    .onRequest('session/load', async ({ params, client, signal }) => {
      const { sessionId, history, configOptions } = await open(params.cwd, signal, params.sessionId);
      for (const update of history) await notify(client, sessionId, update);
      return { configOptions };
    })
    .onRequest('session/set_config_option', async ({ params }) => {
      if (typeof params.value !== 'string') {
        throw RequestError.invalidParams(undefined, 'Configuration option value must be a string');
      }
      const worker = sessions.get(params.sessionId);
      if (!worker) throw RequestError.sessionNotFound(params.sessionId);
      try {
        const result = await worker.request({ type: 'set-config', configId: params.configId, value: params.value });
        if (result.type !== 'config-updated') throw new SessionWorkerError('failed');
        return { configOptions: result.configOptions };
      } catch (error) {
        throw workerError(error, params.sessionId);
      }
    })
    .onRequest('session/close', async ({ params }) => {
      cancelPrompt.get(params.sessionId)?.();
      await sessions.get(params.sessionId)?.close();
      return {};
    })
    .onRequest('session/delete', async ({ params }) => {
      cancelPrompt.get(params.sessionId)?.();
      await sessions.get(params.sessionId)?.close();
      setSessionDir(acpSessionDirectory());
      deleteSession(params.sessionId);
      return {};
    })
    .onRequest('session/prompt', async ({ params, client, signal }) => {
      const { sessionId } = params;
      const worker = sessions.get(sessionId);
      if (!worker) throw RequestError.sessionNotFound(sessionId);
      if (cancelPrompt.has(sessionId)) throw RequestError.invalidRequest(undefined, 'A prompt is already running');
      const text = promptText(params.prompt);
      if (signal.aborted) return { stopReason: 'cancelled' };
      const turn = new AbortController();
      const stop = () => {
        turn.abort();
        worker.send({ type: 'cancel' });
      };
      cancelPrompt.set(sessionId, stop);
      signal.addEventListener('abort', stop, { once: true });
      let updates = Promise.resolve();
      try {
        const result = await worker.request({ type: 'prompt', text }, event => {
          if (event.type === 'update') {
            updates = updates.then(() => notify(client, sessionId, event.update)).catch(stop);
            return;
          }
          void updates.then(async () => {
            if (turn.signal.aborted) return;
            try {
              const { outcome } = await client.request('session/request_permission', {
                sessionId, toolCall: event.toolCall, options: [
                  { optionId: 'allow', kind: 'allow_once', name: event.language === 'zh-CN' ? '允许一次' : 'Allow once' },
                  { optionId: 'deny', kind: 'reject_once', name: event.language === 'zh-CN' ? '拒绝' : 'Deny' },
                ],
              }, { cancellationSignal: turn.signal, stopWaitingOnCancel: true });
              if (turn.signal.aborted) return;
              if (outcome.outcome === 'cancelled') stop();
              else worker.send({ type: 'permission', choice: outcome.optionId === 'allow' ? 'allow' : 'deny' });
            } catch {
              if (!turn.signal.aborted) worker.send({ type: 'permission', choice: 'deny' });
            }
          });
        });
        await updates;
        if (result.type !== 'completed') throw new SessionWorkerError('failed');
        return { stopReason: result.stopReason };
      } catch (error) {
        if (turn.signal.aborted) return { stopReason: 'cancelled' };
        throw workerError(error, sessionId);
      } finally {
        turn.abort();
        signal.removeEventListener('abort', stop);
        cancelPrompt.delete(sessionId);
      }
    })
    .onNotification('session/cancel', ({ params }) => cancelPrompt.get(params.sessionId)?.());

  // Node and the SDK declare the same WHATWG stream with different TypeScript libraries.
  const input = Readable.toWeb(process.stdin) as unknown as Parameters<typeof ndJsonStream>[1];
  const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), input));
  try { await connection.closed; } finally {
    await Promise.all([...workers].map(worker => worker.close()));
  }
}
