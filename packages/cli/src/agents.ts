/**
 * 子 Agent 并行编排 — /agents 命令
 *
 * 拆解任务 → 并发执行子任务 → 合并结果
 */
import type { Lang, ShenlanConfig } from '@shenlan/core';
import { createSubTaskReporter, runSubTask, trackAgentTask } from '@shenlan/core';
import type { SubTaskProgress } from '@shenlan/core';
import { getEffectiveModel } from './router.js';
import { REPL_UI, langOf } from './i18n.js';

interface SubTask {
  id: number;
  goal: string;
  input: string;
}

/** 确定性拆解器：按段落或编号拆分子任务 */
function decomposeTask(task: string): SubTask[] {
  // 按编号列表拆解: 1. xxx 2. xxx
  const numbered = task.match(/\d+[\.\)、]\s*.+/g);
  if (numbered && numbered.length >= 2) {
    return numbered.map((t, i) => ({
      id: i + 1,
      goal: t.replace(/^\d+[\.\)、]\s*/, '').slice(0, 100),
      input: t.trim(),
    }));
  }

  // 按空行拆解
  const paragraphs = task.split(/\n{2,}/).filter(Boolean);
  if (paragraphs.length >= 2) {
    return paragraphs.map((p, i) => ({
      id: i + 1,
      goal: p.slice(0, 100),
      input: p.trim(),
    }));
  }

  // 单一任务
  return [{ id: 1, goal: task.slice(0, 100), input: task }];
}

const DEFAULT_SUBAGENT_CONCURRENCY = 2;

/** 有限并发池：保持返回顺序与输入一致 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const max = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]!, current);
    }
  }

  const workerCount = Math.min(max, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/** 执行子 Agent 并行编排 */
export async function runAgents(
  task: string,
  config: ShenlanConfig,
  onProgress?: (message: string) => void,
): Promise<string> {
  const ui = REPL_UI[langOf(config.language)].agents;
  const subtasks = decomposeTask(task);
  if (subtasks.length <= 1) {
    return ui.cannotDecompose;
  }

  // 子 agent 跟随实际生效模型（sticky 路由优先），保证 qwen 环境下不打到 deepseek 端点
  const model = getEffectiveModel();
  const startTime = Date.now();

  // 并发执行（按 agent.maxConcurrency 限流，默认 2，避免瞬间打爆模型并发上限）
  const concurrency = config.agent?.maxConcurrency ?? DEFAULT_SUBAGENT_CONCURRENCY;
  onProgress?.(ui.splitStarting(subtasks.length));
  const results = await mapWithConcurrency(subtasks, concurrency, (s) => trackAgentTask(s.goal, s.input, (signal, taskId) => {
    const reporter = createSubTaskReporter(taskId);
    return runSubTask(
      s.input,
      s.goal,
      config,
      model,
      20,
      signal,
      (progress: SubTaskProgress) => {
        reporter.onProgress(progress);
        if (!signal.aborted) onProgress?.(ui.taskProgress(s.id, subtasks.length, s.goal, progressText(progress, langOf(config.language))));
      },
      undefined,
      undefined,
      undefined,
      undefined,
      reporter.onUsage,
    );
  }));

  const durationMs = Date.now() - startTime;
  const successCount = results.filter(r => r.success).length;

  let output = ui.completedSummary(successCount, results.length, durationMs);

  for (const r of results) {
    const icon = r.success ? '✓' : '✗';
    output += `- ${icon} **${r.goal}**\n  ${r.summary.slice(0, 200)}\n`;
  }

  return output;
}

function progressText(progress: SubTaskProgress, language: Lang): string {
  const ui = REPL_UI[language].agents;
  switch (progress.kind) {
    case 'started': return ui.statusStarted;
    case 'round': return ui.statusRound(progress.title);
    case 'tool': return ui.statusTool(progress.title);
    case 'stage': return progress.title;
  }
}
