import type { BackgroundShellOutcome, BackgroundShellTask, DownloadProgress, Message } from '@shenlan/core';

export type ShellTaskEvent = BackgroundShellOutcome | {
  id: string;
  status: 'running';
  progress?: DownloadProgress;
  attention?: true;
};
export const SHELL_TASK_MESSAGE_NAME = 'shenlan_shell_task';

export function isShellTaskMessage(message: Message): boolean {
  return message.role === 'user' && message.name === SHELL_TASK_MESSAGE_NAME;
}

const STATUS_CHECK_DELAYS_MS = [120_000, 360_000];
const DOWNLOAD_SAMPLE_INTERVAL_MS = 30_000;
const DOWNLOAD_STOP_AUTHORIZATION_RETENTION_MS = 10 * 60 * 1000;

interface ActiveTask {
  cleanup: () => void;
  refreshProgress?: () => Promise<DownloadProgress>;
  progress?: DownloadProgress;
  attentionActive: boolean;
  manualStopGranted: boolean;
  stopGrantGeneration: number;
  hasDownloadMonitor: boolean;
  resolvedChoiceIds: Set<string>;
}

export type DownloadChoice = 'continue' | 'manual';
export type DownloadStopDecision = 'allow' | 'deny' | undefined;

export function createShellTaskMonitor(onChange: (event: ShellTaskEvent) => void) {
  const active = new Map<string, ActiveTask>();
  const pending = new Map<string, ShellTaskEvent>();
  const knownDownloads = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  const watched = new WeakSet<BackgroundShellTask>();
  let owner = {};

  const setPending = (event: ShellTaskEvent) => {
    pending.set(event.id, event);
    onChange(event);
  };

  return {
    watch(task: BackgroundShellTask): void {
      if (watched.has(task) || active.has(task.id) || pending.has(task.id)) return;
      watched.add(task);
      const state: ActiveTask = {
        cleanup: () => {},
        attentionActive: false,
        manualStopGranted: false,
        stopGrantGeneration: 0,
        hasDownloadMonitor: !!task.download,
        resolvedChoiceIds: new Set(),
      };
      const timers = STATUS_CHECK_DELAYS_MS.map(delay => setTimeout(() => {
        if (state.attentionActive || pending.has(task.id)) return;
        setPending({ id: task.id, status: 'running', ...(state.progress && { progress: state.progress }) });
      }, delay).unref());
      let downloadTimer: ReturnType<typeof setInterval> | undefined;
      state.cleanup = () => {
        timers.forEach(clearTimeout);
        if (downloadTimer) clearInterval(downloadTimer);
      };
      active.set(task.id, state);

      const download = task.download;
      if (download) {
        const oldRetention = knownDownloads.get(task.id);
        if (oldRetention) clearTimeout(oldRetention);
        knownDownloads.set(task.id, undefined);
        const clearAttention = () => {
          state.attentionActive = false;
          state.manualStopGranted = false;
          state.stopGrantGeneration++;
          const pendingEvent = pending.get(task.id);
          if (pendingEvent && 'attention' in pendingEvent && pendingEvent.attention) pending.delete(task.id);
        };
        let refreshInFlight: Promise<DownloadProgress> | undefined;
        const refreshProgress = (): Promise<DownloadProgress> => {
          if (refreshInFlight) return refreshInFlight;
          const refresh = (async () => {
            let progress: DownloadProgress;
            try {
              progress = await download.readProgress();
            } catch {
              progress = { state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null };
            }
            if (active.get(task.id) !== state) return progress;
            state.progress = progress;
            const attention = progress.state === 'slow' || progress.state === 'stalled';
            if (attention && !state.attentionActive) {
              state.attentionActive = true;
              state.manualStopGranted = false;
              setPending({ id: task.id, status: 'running', progress, attention: true });
            } else if (!attention && state.attentionActive) {
              clearAttention();
            } else if (attention) {
              const pendingEvent = pending.get(task.id);
              if (pendingEvent && 'attention' in pendingEvent && pendingEvent.attention) {
                // Replace unread attention with the latest measurement.
                pending.set(task.id, { id: task.id, status: 'running', progress, attention: true });
              }
            }
            return progress;
          })();
          let trackedRefresh!: Promise<DownloadProgress>;
          trackedRefresh = refresh.finally(() => {
            if (refreshInFlight === trackedRefresh) refreshInFlight = undefined;
          });
          refreshInFlight = trackedRefresh;
          return trackedRefresh;
        };
        state.refreshProgress = refreshProgress;
        const sample = () => { void refreshProgress(); };
        void sample();
        downloadTimer = setInterval(() => { void sample(); }, DOWNLOAD_SAMPLE_INTERVAL_MS).unref();
      }

      void task.completion.then(outcome => {
        if (active.get(task.id) !== state) return;
        active.delete(task.id);
        state.cleanup();
        state.attentionActive = false;
        state.manualStopGranted = false;
        state.stopGrantGeneration++;
        if (state.hasDownloadMonitor) {
          const oldRetention = knownDownloads.get(task.id);
          if (oldRetention) clearTimeout(oldRetention);
          knownDownloads.set(task.id, setTimeout(
            () => knownDownloads.delete(task.id), DOWNLOAD_STOP_AUTHORIZATION_RETENTION_MS,
          ).unref());
        }
        pending.delete(task.id);
        setPending(outcome);
      });
    },
    owner: () => owner,
    hasPending: () => pending.size > 0,
    drain(): ShellTaskEvent[] {
      const events = [...pending.values()];
      pending.clear();
      return events;
    },
    resolveDownloadChoice(taskId: string, choice: DownloadChoice, choiceId: string): boolean {
      const state = active.get(taskId);
      if (!state?.hasDownloadMonitor || !state.attentionActive
        || (state.progress?.state !== 'slow' && state.progress?.state !== 'stalled')
        || state.resolvedChoiceIds.has(choiceId)) return false;
      state.resolvedChoiceIds.add(choiceId);
      state.stopGrantGeneration++;
      state.manualStopGranted = choice === 'manual';
      return true;
    },
    async authorizeDownloadStop(taskId: string, selectedTaskId?: string): Promise<DownloadStopDecision> {
      if (!knownDownloads.has(taskId)) return undefined;
      const state = active.get(taskId);
      if (!state?.refreshProgress || !state.attentionActive) return 'deny';
      const grantGeneration = state.stopGrantGeneration;
      const progress = await state.refreshProgress();
      if (active.get(taskId) !== state || state.stopGrantGeneration !== grantGeneration
        || !state.attentionActive || !state.manualStopGranted
        || (progress.state !== 'slow' && progress.state !== 'stalled')) return 'deny';
      if (taskId !== selectedTaskId || !state.manualStopGranted) return 'deny';
      state.manualStopGranted = false;
      state.stopGrantGeneration++;
      return 'allow';
    },
    clear(): void {
      for (const state of active.values()) {
        state.cleanup();
        state.manualStopGranted = false;
        state.stopGrantGeneration++;
      }
      active.clear();
      pending.clear();
      for (const timer of knownDownloads.values()) clearTimeout(timer);
      knownDownloads.clear();
      owner = {};
    },
  };
}
