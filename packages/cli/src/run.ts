/**
 * headless 单任务运行 — shenlan run "任务描述" [--readonly]
 *
 * 复用 core agent loop，非交互运行，结构化输出 + exit code
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILTIN_SKILLS_DIR = join(__dirname, '..', 'builtin-skills');
import type { ShenlanConfig, Message, TokenUsage } from '@shenlan/core';
import {
  chatStream,
  buildSystemPrompt,
  DEFAULT_MEMORY_TOKEN_BUDGET,
  DEFAULT_SKILL_INDEX_TOKEN_BUDGET,
  getAvailableTools,
  executeToolCall,
  estimateTotalTokens,
  compressMessagesV2,
  buildSkillScanDirs,
  resolveApiKey,
  resolveModelProvider,
  resolveBaseUrl,
  resolveModelConfig,
  recordUsage,
  formatApiError,
  unregisterGoalComplete,
  IMAGE_MIMES,
  toolResultToMessages,
  messageTextOf,
  resolveMaxOutputTokens,
} from '@shenlan/core';
import { routeModel, getModelContextWindow, isVisionModel, pickVisionModel } from './router.js';
import { attachInputImages, imageReferences, imageTaskError } from './image-input.js';
import { computeToolSig, RepeatTracker, LOOP_REPEAT_THRESHOLD } from './loop-detect.js';
import { gitRoot } from './security.js';

function outputBudgetFor(config: ShenlanConfig, model: string): number {
  return resolveMaxOutputTokens(model, {
    configured: config.model.maxTokens || 8192,
    capOverride: config.model.maxOutputTokens,
    thinkingFloor: config.context?.thinkingOutputFloor,
  });
}

const MAX_PLAN_FILE_BYTES = 256 * 1024;

export interface ParsedRunArgs {
  readonly: boolean;
  planFile?: string;
  task: string;
  error?: 'missing_plan_path' | 'missing_task';
}

/** 解析 `shenlan run [--readonly] [--plan <file>] [prompt...]` 参数 */
export function parseRunArgs(rawArgs: readonly string[]): ParsedRunArgs {
  let readonly = false;
  let planFile: string | undefined;
  const promptParts: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === '--') {
      promptParts.push(...rawArgs.slice(i + 1));
      break;
    }
    if (arg === '--readonly') {
      readonly = true;
      continue;
    }
    if (arg === '--plan') {
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        return { readonly, task: '', error: 'missing_plan_path' };
      }
      planFile = next;
      i++;
      continue;
    }
    if (arg.startsWith('--plan=')) {
      const value = arg.slice('--plan='.length).trim();
      if (!value) {
        return { readonly, task: '', error: 'missing_plan_path' };
      }
      planFile = value;
      continue;
    }
    promptParts.push(arg);
  }

  const task = promptParts.join(' ').trim();
  if (!task && !planFile) {
    return { readonly, task: '', error: 'missing_task' };
  }
  return { readonly, planFile, task };
}

/** 读取已保存的计划文件并组装为 headless 执行任务提示词 */
export function loadPlanTaskPrompt(
  planFile: string,
  extraPrompt = '',
  cwd = process.cwd(),
): { ok: true; prompt: string; resolvedPath: string } | { ok: false; error: string } {
  const resolvedPath = resolve(cwd, planFile);
  if (!existsSync(resolvedPath)) {
    return { ok: false, error: `Plan file not found: ${planFile}` };
  }
  let st;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    return { ok: false, error: `Cannot read plan file ${planFile}: ${(err as Error).message}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `Plan path is not a file: ${planFile}` };
  }
  if (st.size > MAX_PLAN_FILE_BYTES) {
    return { ok: false, error: `Plan file exceeds ${MAX_PLAN_FILE_BYTES} bytes: ${planFile}` };
  }
  const content = readFileSync(resolvedPath, 'utf-8').trim();
  if (!content) {
    return { ok: false, error: `Plan file is empty: ${planFile}` };
  }
  const header = `Execute the following saved plan from ${planFile} step by step, verifying each step before finishing:`;
  const extra = extraPrompt.trim() ? `\n\nAdditional instructions:\n${extraPrompt.trim()}` : '';
  return {
    ok: true,
    resolvedPath,
    prompt: `${header}\n\n--- plan: ${planFile} ---\n${content}\n--- end plan ---${extra}`,
  };
}

/** headless 运行结果 */
export interface RunResult {
  status: 'completed' | 'failed' | 'limit_stopped';
  summary: string;
  steps: number;
  usage: { promptTokens: number; completionTokens: number; calls: number };
  output?: string;
  error?: string;
}

function failedImageTask(error: string): RunResult {
  return { status: 'failed', summary: error, steps: 0, usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, error };
}

/** 执行一次 LLM 调用并返回完整 assistant 消息 */
function callLLM(
  config: ShenlanConfig,
  messages: Message[],
  tools: ReturnType<typeof getAvailableTools>,
  model: string,
): Promise<{
  assistantMsg: Message | null;
  usage?: TokenUsage;
  error?: Error;
}> {
  return new Promise((resolve) => {
    const provider = resolveModelProvider(config, model);
    const resolved = resolveModelConfig(config, model);
    const credential = resolved.connectionId ? resolved.apiKey : resolveApiKey(config, provider);
    const modelConfig = {
      ...resolved,
      baseUrl: resolved.connectionId ? resolved.baseUrl : resolveBaseUrl(config, model),
      apiKey: credential,
      // 思考模型的推理与正文共享输出预算：抬到思考下限，避免正文被饿成空（长任务必踩）
      maxTokens: outputBudgetFor(config, model),
    };
    chatStream(
      modelConfig,
      messages,
      tools.length > 0 ? tools : undefined,
      {
        onToken() { /* headless: 不渲染 */ },
        onComplete(assistantMsg, usage) {
          resolve({ assistantMsg, usage });
        },
        onError(error) {
          resolve({ assistantMsg: null, error });
        },
      },
    ).catch((err) => resolve({ assistantMsg: null, error: err as Error }));
  });
}

/** 执行工具调用（超时保护、只读过滤；model 用于视觉模型下展开工具携带的图片） */
async function executeTools(
  toolCalls: NonNullable<Message['tool_calls']>,
  readonly: boolean,
  model: string,
  config: ShenlanConfig,
): Promise<Message[]> {
  const results: Message[] = [];
  const project = gitRoot(process.cwd()) || process.cwd();

  for (const tc of toolCalls) {
    const toolName = tc.function.name;

    try {
      const args: unknown = JSON.parse(tc.function.arguments || '{}');
      const result = await executeToolCall(toolName, args, {
        permissions: config.permissions,
        cwd: process.cwd(),
        ruleContext: { project },
        auditEnabled: config.actionSafety?.auditEnabled,
        memoryAutoSave: config.memory?.autoSave ?? true,
        additionalDecision: readonly
          ? (name) => ['read', 'search'].includes(name) ? 'allow' : 'deny'
          : undefined,
      });

      // 视觉模型 + 工具携带图片 → 追加 image_url 内容块（toolResultToMessages 展开）
      results.push(...toolResultToMessages({
        toolName,
        toolCallId: tc.id,
        content: result.content,
        images: result.images,
        modelVision: isVisionModel(model, config),
      }));
    } catch (err) {
      results.push({
        role: 'tool',
        content: `${(err as Error).message}`,
        tool_call_id: tc.id,
        name: toolName,
      });
    }
  }

  return results;
}

/**
 * 执行 headless 单任务
 */
export async function runTask(
  task: string,
  config: ShenlanConfig,
  options: { readonly?: boolean } = {},
): Promise<RunResult> {
  const imageRefs = imageReferences(task);
  const routedModel = imageRefs.length > 0 ? pickVisionModel(config) : routeModel(task, config);
  if (!routedModel) return failedImageTask(imageTaskError(config.language));
  const messages: Message[] = [];

  // @file 引用注入（图片跳过：走视觉直传，防止二进制乱码进上下文）
  let enriched = task;
  const refs = task.match(/@([^\s]+\.[a-zA-Z0-9]{1,6})(\s|$)/g);
  if (refs) {
    for (const ref of refs) {
      const filePath = ref.slice(1).trim();
      if (IMAGE_MIMES[extname(filePath).toLowerCase()]) continue;
      try {
        const resolved = join(process.cwd(), filePath);
        if (existsSync(resolved) && statSync(resolved).isFile()) {
          const content = readFileSync(resolved, 'utf-8');
          const preview = content.slice(0, 4000);
          const truncated = preview.length < content.length ? '\n...(truncated)' : '';
          enriched += `\n\n--- @${filePath} ---\n${preview}${truncated}\n--- end @${filePath} ---`;
        }
      } catch { /* skip */ }
    }
  }

  const projectPath = gitRoot(process.cwd()) || process.cwd();
  const systemPrompt = buildSystemPrompt(process.cwd(), {
    builtinSkillDirs: [BUILTIN_SKILLS_DIR],
    skillDirs: buildSkillScanDirs(process.cwd(), config, [BUILTIN_SKILLS_DIR]),
    memoryAutoSave: config.memory?.autoSave ?? true,
    maxMemoryTokens: config.context?.maxMemoryTokens ?? DEFAULT_MEMORY_TOKEN_BUDGET,
    maxSkillIndexTokens: config.context?.maxSkillIndexTokens ?? DEFAULT_SKILL_INDEX_TOKEN_BUDGET,
    projectPath,
    task,
  });
  messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: enriched });
  if (imageRefs.length > 0 && !attachInputImages(messages, enriched, routedModel, process.cwd(), imageRefs)) {
    return failedImageTask(imageTaskError(config.language, true));
  }

  const tools = getAvailableTools(config);
  // goal_complete 仅属于交互式 /goal 模式，headless run 不注册
  unregisterGoalComplete();
  let totalPrompt = 0;
  let totalCompletion = 0;
  let usageCalls = 0;
  const usage = () => ({ promptTokens: totalPrompt, completionTokens: totalCompletion, calls: usageCalls });
  let lastContent = '';
  const repeatTracker = new RepeatTracker();
  let noProgressRounds = 0;

  // 压缩阈值：min(配置, 90% × 模型窗口)，默认 200k
  const compactLimit = Math.min(
    config.context?.autoCompactTokenLimit ?? 200_000,
    Math.floor(getModelContextWindow(routedModel) * 0.9),
  );
  const maxSteps = config.agent?.maxSteps ?? 80;

  for (let round = 0; round < maxSteps; round++) {
    // 上下文压缩
    const curTokens = estimateTotalTokens(messages);
    if (curTokens > compactLimit) {
      const result = await compressMessagesV2(messages, {
        maxTokens: compactLimit,
        keepRecentTurns: config.context?.keepRecentTurns ?? 20,
      });
      if (result.method !== 'none') {
        messages.length = 0;
        messages.push(...result.messages);
      }
    }

    const { assistantMsg, usage: tokenUsage, error } = await callLLM(config, messages, tools, routedModel);

    if (!error) {
      recordUsage(routedModel, tokenUsage?.promptTokens ?? 0, tokenUsage?.completionTokens ?? 0);
      usageCalls++;
    }

    if (error) {
      return {
        status: 'failed',
        summary: lastContent.slice(0, 200) || '(no output)',
        steps: round + 1,
        usage: usage(),
        error: formatApiError(error),
      };
    }

    if (!assistantMsg) {
      return {
        status: 'failed',
        summary: '(empty response)',
        steps: round + 1,
        usage: usage(),
        error: 'No assistant message returned',
      };
    }

    if (tokenUsage) {
      totalPrompt += tokenUsage.promptTokens;
      totalCompletion += tokenUsage.completionTokens;
    }

    messages.push(assistantMsg);

    if (assistantMsg.content) {
      lastContent = messageTextOf(assistantMsg);
    }

    // 无工具调用 → 任务完成
    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      return {
        status: 'completed',
        summary: lastContent.slice(0, 200),
        steps: round + 1,
        output: lastContent,
        usage: usage(),
      };
    }

    // 循环检测：同一签名连续出现 ≥5 次 → 判失败
    for (const tc of assistantMsg.tool_calls) {
      const sig = computeToolSig(tc.function.name, tc.function.arguments);
      const count = repeatTracker.track(sig, round);
      if (count >= LOOP_REPEAT_THRESHOLD) {
        return {
          status: 'failed',
          summary: `Loop detected: "${tc.function.name}" called ${count}x with same args`,
          steps: round + 1,
          usage: usage(),
          error: `Tool loop: ${tc.function.name} x${count}`,
        };
      }
    }

    // 执行工具
    const toolResults = await executeTools(assistantMsg.tool_calls, !!options.readonly, routedModel, config);
    messages.push(...toolResults);
  }

  // 达到最大轮次
  return {
    status: 'limit_stopped',
    summary: `${lastContent.slice(0, 200) || '(no output)'} — reached max steps (${maxSteps})`,
    steps: maxSteps,
    usage: usage(),
  };
}
