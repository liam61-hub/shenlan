/**
 * LLM Provider — normalized chat interface over Responses and native APIs
 *
 * 支持流式（SSE）和非流式两种模式
 * 流式调用会积累完整的 assistant 消息（文本+tool_calls）并在 onComplete 中返回
 */
import type { ModelConfig, ShenlanConfig } from './config.js';
import { chatNative, chatStreamNative } from './provider-native.js';
import { chatResponses, chatStreamResponses } from './provider-responses.js';

/** 消息角色 */
export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** 多模态内容块（OpenAI 格式：文本块 / 图片块，url 允许 data URI） */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** 工具调用 */
export interface ToolCall {
  id: string;
  type: 'function';
  /** Opaque Gemini response metadata, replayed only through the Gemini adapter. */
  geminiThoughtSignature?: string;
  function: {
    name: string;
    arguments: string;
  };
}

/** Opaque provider output items needed to replay a Responses API tool/reasoning turn. */
export type ResponsesItem = Record<string, unknown>;

/** 对话消息 */
export interface Message {
  role: Role;
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /** Local timestamp for a submitted user turn. */
  submittedAt?: number;
  /** Opaque Responses API items; persisted for replay, never rendered or debug-logged. */
  responsesItems?: ResponsesItem[];
}

/**
 * 提取消息的纯文本形态（展示/摘要/降级用）：
 * string 原样；null → ''；ContentPart[] → 各 text 块拼接，图片以 [图片: url前80字符] 占位。
 */
export function messageTextOf(msg: Pick<Message, 'content'>): string {
  if (msg.content === null) return '';
  if (typeof msg.content === 'string') return msg.content;
  return msg.content.map((part) => {
    if (part.type === 'text') return part.text;
    const url = part.image_url.url;
    return `[图片: ${url.length > 80 ? url.slice(0, 80) + '…' : url}]`;
  }).join('');
}

/** 工具定义（传给 LLM 的格式） */
export interface FunctionDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 非流式 API 响应 */
export interface ChatResponse {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
      responsesItems?: ResponsesItem[];
    };
    finish_reason: 'stop' | 'tool_calls' | 'length';
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/** Token 用量 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** 结束原因（stop / tool_calls / length）——诊断空回复/截断用 */
  finishReason?: string;
  /** 思考流字符数（reasoning_content / reasoning）——诊断“思考吃光 max_tokens”用 */
  reasoningChars?: number;
}

/** Terminal SSE metadata is available even when the provider omits token usage. */
interface StreamCompletion {
  finishReason?: string;
  endedEarly?: boolean;
}

/** 流式回调 */
export interface StreamCallbacks {
  /** 每个文本 token */
  onToken: (token: string) => void;
  /** 收到工具调用片段时 */
  onToolCall?: (toolCall: ToolCall) => void;
  /** 流结束，返回完整的 assistant 消息 + 用量 */
  onComplete: (message: Message, usage?: TokenUsage, completion?: StreamCompletion) => void;
  /** 错误 */
  onError: (error: Error) => void;
}

/**
 * 最大长度参数字段名按模型家族映射：
 * OpenAI o 系列（o1/o3/o4）要求 max_completion_tokens（传 max_tokens 会 400）；
 * 其余（含 gpt-5.x，max_tokens deprecated 但可用）保持 max_tokens。
 */
export function maxTokensFieldFor(model: string): 'max_completion_tokens' | 'max_tokens' {
  return /^o[1-9](\b|-)/i.test(model) ? 'max_completion_tokens' : 'max_tokens';
}

/**
 * 发送非流式请求
 */
export async function chat(
  config: ModelConfig,
  messages: Message[],
  tools?: FunctionDef[],
  externalSignal?: AbortSignal,
): Promise<ChatResponse> {
  if (config.protocol === 'anthropic' || config.protocol === 'gemini') {
    return chatNative(config, messages, tools, externalSignal);
  }
  return chatResponses(config, messages, tools, externalSignal);
}

/**
 * 发送流式请求（SSE）
 *
 * 积累完整的 assistant 消息（文本内容 + tool_calls），
 * 在 onComplete 中返回完整的 Message 对象。
 */
export async function chatStream(
  config: ModelConfig,
  messages: Message[],
  tools: FunctionDef[] | undefined,
  callbacks: StreamCallbacks,
  externalSignal?: AbortSignal,
): Promise<void> {
  if (config.protocol === 'anthropic' || config.protocol === 'gemini') {
    return chatStreamNative(config, messages, tools, callbacks, externalSignal);
  }
  return chatStreamResponses(config, messages, tools, callbacks, externalSignal);
}
