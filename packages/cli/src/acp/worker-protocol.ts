import type { RequestPermissionRequest, SessionConfigOption, SessionUpdate, StopReason } from '@agentclientprotocol/sdk';
import type { Lang } from '@shenlan/core';

export type PermissionChoice = 'allow' | 'deny' | 'abort';

export type WorkerCommand =
  | { type: 'open'; sessionId?: string }
  | { type: 'prompt'; text: string }
  | { type: 'set-config'; configId: string; value: string }
  | { type: 'permission'; choice: PermissionChoice }
  | { type: 'cancel' };

export type WorkerResult =
  | { type: 'opened'; sessionId: string; history: SessionUpdate[]; configOptions: SessionConfigOption[] }
  | { type: 'config-updated'; configOptions: SessionConfigOption[] }
  | { type: 'completed'; stopReason: StopReason };

export type WorkerFailure = 'busy' | 'not-found' | 'invalid' | 'failed';

export type WorkerEvent =
  | WorkerResult
  | { type: 'error'; reason: WorkerFailure }
  | { type: 'update'; update: SessionUpdate }
  | { type: 'permission'; toolCall: RequestPermissionRequest['toolCall']; language: Lang };
