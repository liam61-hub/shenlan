import type { TaskRelevance } from './task-relevance.js';

type Classify = (input: string, signal: AbortSignal) => Promise<TaskRelevance>;
type Launch = (input: string) => boolean;

interface Submission {
  input: string;
  classify: Classify;
  launch: Launch;
  fallback: (input: string) => void;
}

/** Classify in submission order and hand off ready inputs only at model boundaries. */
export function createLiveInputQueue(onChange: () => void) {
  let pending: Submission[] = [];
  let ready: string[] = [];
  let controller: AbortController | null = null;

  async function classifyPending(batch: AbortController) {
    while (!batch.signal.aborted && pending.length) {
      const submission = pending[0]!;
      const { input, classify, launch, fallback } = submission;
      let verdict: TaskRelevance = 'uncertain';
      try {
        verdict = await classify(input, batch.signal);
      } catch {
        // A classifier failure stays with the main agent.
      }
      if (batch.signal.aborted) return;
      pending.shift();
      if (verdict === 'unrelated') {
        let started = false;
        try {
          started = launch(input);
        } catch {
          // The original request is still available for the ordinary queue.
        }
        if (!started) fallback(input);
      } else {
        ready.push(input);
      }
      onChange();
    }
    if (controller === batch) controller = null;
  }

  function clear() {
    const hadWork = pending.length > 0 || ready.length > 0;
    controller?.abort();
    controller = null;
    pending = [];
    ready = [];
    if (hadWork) onChange();
  }

  function preview(): readonly string[] {
    return [...ready, ...pending.map(submission => submission.input)];
  }

  return {
    submit(input: string, classify: Classify, launch: Launch, fallback: Submission['fallback']) {
      pending.push({ input, classify, launch, fallback });
      onChange();
      if (!controller) {
        controller = new AbortController();
        void classifyPending(controller);
      }
    },
    hasWork: () => pending.length > 0 || ready.length > 0,
    size: () => pending.length + ready.length,
    hasReady: () => ready.length > 0,
    preview,
    drain() {
      const inputs = ready.splice(0);
      if (inputs.length) onChange();
      return inputs;
    },
    clear,
    stop() {
      const inputs = preview();
      clear();
      return inputs;
    },
  };
}
