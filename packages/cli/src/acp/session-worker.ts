import { fork, type ChildProcess } from 'node:child_process';
import type { WorkerCommand, WorkerEvent, WorkerFailure, WorkerResult } from './worker-protocol.js';

type ProgressEvent = Extract<WorkerEvent, { type: 'update' | 'permission' }>;

export class SessionWorkerError extends Error {
  constructor(readonly reason: WorkerFailure) {
    super('ACP session worker could not complete the request');
  }
}

export class SessionWorker {
  private readonly child: ChildProcess;
  readonly closed: Promise<void>;
  private pending?: {
    resolve: (result: WorkerResult) => void;
    reject: (error: SessionWorkerError) => void;
    progress: (event: ProgressEvent) => void;
  };

  constructor(cwd: string) {
    this.child = fork(new URL('./worker.js', import.meta.url), [], {
      cwd, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.closed = new Promise(resolve => {
      const finish = () => { this.fail('failed'); resolve(); };
      this.child.once('exit', finish);
      this.child.on('error', finish);
    });
    this.child.on('message', (event: WorkerEvent) => {
      const pending = this.pending;
      if (!pending) return;
      switch (event.type) {
        case 'error': this.fail(event.reason); return;
        case 'update': case 'permission': pending.progress(event); return;
        case 'opened': case 'config-updated': case 'completed':
          this.pending = undefined;
          pending.resolve(event);
      }
    });
  }

  request(command: WorkerCommand, progress: (event: ProgressEvent) => void = () => {}): Promise<WorkerResult> {
    if (this.pending) return Promise.reject(new SessionWorkerError('busy'));
    if (!this.child.connected) return Promise.reject(new SessionWorkerError('failed'));
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, progress };
      this.pending = pending;
      this.child.send(command, (error) => {
        if (error && this.pending === pending) this.fail('failed');
      });
    });
  }

  send(command: WorkerCommand): void {
    if (this.child.connected) this.child.send(command, () => {});
  }

  async close(): Promise<void> {
    if (this.child.connected) this.child.disconnect();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 5000).unref();
    try { await this.closed; } finally { clearTimeout(timer); }
  }

  private fail(reason: WorkerFailure): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(new SessionWorkerError(reason));
  }
}
