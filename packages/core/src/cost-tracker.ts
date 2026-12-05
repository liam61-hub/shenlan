/** API-reported session token and call counts for /cost. */

export interface ModelUsage {
  model: string;
  promptTokens: number;
  completionTokens: number;
  calls: number;
}

export interface SessionCost {
  promptTokens: number;
  completionTokens: number;
  calls: number;
  byModel: ModelUsage[];
}

const emptySession = (): SessionCost => ({
  promptTokens: 0,
  completionTokens: 0,
  calls: 0,
  byModel: [],
});

let sessionUsage = emptySession();

/** Record one completed API request and its token usage when the provider reports it. */
export function recordUsage(model: string, promptTokens = 0, completionTokens = 0): void {
  let item = sessionUsage.byModel.find((usage) => usage.model === model);
  if (!item) {
    item = { model, promptTokens: 0, completionTokens: 0, calls: 0 };
    sessionUsage.byModel.push(item);
  }
  item.promptTokens += promptTokens;
  item.completionTokens += completionTokens;
  item.calls += 1;
  sessionUsage.promptTokens += promptTokens;
  sessionUsage.completionTokens += completionTokens;
  sessionUsage.calls += 1;
}

export function getSessionCost(): SessionCost {
  return {
    ...sessionUsage,
    byModel: sessionUsage.byModel.map((item) => ({ ...item })),
  };
}

export function resetSessionCost(): void {
  sessionUsage = emptySession();
}
