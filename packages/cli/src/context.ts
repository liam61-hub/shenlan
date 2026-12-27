/**
 * AppContext — 全局状态类型 + Context
 */
import { createContext } from 'react';
import type { ShenlanConfig, Message, TodoItem, PlanItem, McpServerStatus, SkillEntry, Lang, AgentTaskSnapshot, ReasoningEffort, ToolOutputMode } from '@shenlan/core';
import type { TranscriptPosition } from './transcript-markdown.js';
import type { PlanHandoffScope, RunMode } from './mode.js';
import type { FileChange } from './file-change.js';
import type { BashCard, ExplorationSummary, LiveExplorationState, MilestoneCard } from './execution-output.js';
import type { KeyProviderEntry } from './keys.js';
import type { HookStatus } from './security.js';
import type { ConfigRow } from './commands/config.js';
import { MCP_UI, langOf } from './i18n.js';
import type { TurnOutcome } from './repl.js';

// ===== History item (frozen into <Static>, 写入终端原生回滚区) =====
export type HistoryRole = 'user' | 'assistant' | 'tool' | 'tool-step' | 'system';
export type SystemMessageKind = 'info' | 'success' | 'warning' | 'error';

export interface ToolStepHistory {
  id: string;
  name: string;
  detail: string;
  outcome: 'done' | 'error';
  durationMs: number;
  runs?: number;
}

export interface HistoryItem {
  key: string;
  role: HistoryRole;
  content: string;
  /** Local system-message presentation metadata; never copied to provider messages. */
  systemKind?: SystemMessageKind;
  /** 消息创建时间戳（毫秒），用于轮次分隔线 */
  ts?: number;
  /** 工具结果行：是否为错误（红色渲染，行首 ✖） */
  toolError?: boolean;
  /** 文件变更卡片（write/edit 成功路径；纯 UI 产物，不写入会话 JSONL） */
  fileChange?: FileChange;
  /** 里程碑阶段行（task_progress；纯 UI 产物，不写入会话 JSONL） */
  milestone?: MilestoneCard;
  /** 关键/有状态/失败命令的紧凑 Bash(...) 卡片（纯 UI 产物，不写入会话 JSONL） */
  bashCard?: BashCard;
  /** 折叠后的探索批次单行摘要（纯 UI 产物，不写入会话 JSONL） */
  exploration?: ExplorationSummary;
  /** 已完成工具步骤（仅 role='tool-step'，写入终端回滚区，不进入会话 JSONL） */
  toolStep?: ToolStepHistory;
  toolStatuses?: ToolStatusSnapshot[];
  /** This fragment follows a block of the same streamed assistant message. */
  assistantPosition?: TranscriptPosition;
}

export interface ToolStatusSnapshot {
  name: string;
  detail: string;
  state: 'done' | 'error';
}

// ===== Tool status (dynamic region, 有界帧内) =====
export interface ToolStatus {
  grouped?: boolean;
  id: string;
  name: string;
  detail: string;
  state: 'running' | 'done' | 'error';
  startTime: number;
  endTime?: number;
}

// ===== 后台任务（background_agent，动态区行，与工具状态共用 ≤4 行预算） =====
export interface BgTaskStatus {
  id: string;
  goal: string;
  startTime: number;
}

// ===== Confirm prompt =====
/** 确认弹窗类型：文件编辑 / 命令执行 / 计划实施 */
import type { QuestionPromptState } from './question-prompt.js';
export type ConfirmKind = 'edit' | 'create' | 'external' | 'destructive' | 'command' | 'plan' | 'plan-mcp' | 'delete' | 'high-risk' | 'question';

export interface ConfirmPrompt {
  kind: ConfirmKind;
  language?: 'en' | 'zh-CN';
  /** 弹窗标题（Codex CLI 样式，如 “Would you like to make the following edits?”） */
  title: string;
  /** 操作详情行（edit=文件路径列表，command=命令原文，plan=计划描述） */
  detail: string[];
  /** 选项 2 的补充说明（如命令前缀） */
  allowNote?: string;
  toolName: string;
  description: string;
  options: ConfirmOption[];
  selected: number;          // 当前选中项下标
  /** “No, and tell me what to do differently” 选中后的反馈输入模式 */
  feedbackMode: boolean;
  /** 反馈输入框当前文本 */
  feedbackText: string;
  planHandoff?: { scope: PlanHandoffScope; revision: number };
  /** 反馈输入模式的自定义提示；缺省用默认文案 */
  feedbackLabel?: string;
  /** 弹窗底部快捷键说明；缺省按 kind 默认 */
  footerHint?: string;
  shellScope?: { cwd: string; file: string; argv: readonly string[] };
  scopeSelection?: { kind: 'exact' | 'prefix'; argumentCount: number; offset: number; scope?: 'session' | 'project' | 'user' };
  detailOffset?: number;
  /** Dedicated pre-submit task isolation prompt; never resolves the agent confirmation promise. */
  taskIsolation?: boolean;
  /** Interactive multi-question state for `ask_user_question`. */
  questionState?: QuestionPromptState;
}

// ===== 管理面板（/mcp、/skills，动态区模态面板，输入框隐藏） =====
/** /mcp 详情视图菜单操作类型 */
export type McpMenuOp = 'tools' | 'connect' | 'disable' | 'enable';

/** 详情视图菜单（按 server 状态生成，对齐 Claude Code /mcp 样式；文案随语言切换） */
export function mcpMenuFor(server: McpServerStatus, lang: Lang = 'en'): Array<{ label: string; op: McpMenuOp }> {
  const ui = MCP_UI[langOf(lang)];
  const menu: Array<{ label: string; op: McpMenuOp }> = [{ label: ui.menuViewTools, op: 'tools' }];
  if (!server.enabled) {
    menu.push({ label: ui.menuEnable, op: 'enable' });
  } else {
    menu.push({ label: server.connected ? ui.menuReconnect : ui.menuConnect, op: 'connect' });
    menu.push({ label: ui.menuDisable, op: 'disable' });
  }
  return menu;
}

export interface McpPanelState {
  /** 状态快照（每次操作后刷新） */
  servers: McpServerStatus[];
  /** 当前选中 server 下标 */
  selected: number;
  /** 异步操作进行中 */
  busy: boolean;
  /** 最近一次操作结果提示 */
  notice?: string;
  /** 详情视图：当前查看的 server（null = 列表视图） */
  detail: McpServerStatus | null;
  /** 详情菜单选中项下标 */
  detailMenu: number;
  /** 工具列表视图（View tools 后） */
  toolsView: boolean;
}

export interface SkillsPanelState {
  skills: SkillEntry[];
  selected: number;
}

/** /config 交互面板状态（←/→ 切换布尔/枚举，Enter 行内编辑，对齐 Claude Code CLI 配置交互） */
export interface ConfigPanelState {
  rows: ConfigRow[];
  selected: number;
  /** 行内编辑模式（Enter 进入，预填当前值；Enter 保存 / Esc 取消） */
  editing: boolean;
  editText: string;
  /** 写入作用域（g/p 切换；默认 project，与 /config set 一致） */
  scope: 'project' | 'global';
  /** 最近一次操作结果提示（保存成功/校验错误/未设置） */
  notice?: string;
}

/** 模型选择面板条目（/model 交互选择，对齐 Codex CLI 样式） */
export interface ModelOption {
  /** auto = 置顶的 Default（自动路由）项；model = 具体模型 */
  kind: 'auto' | 'model';
  /** 面板分组标题（如 自动路由 / DeepSeek（官方 API）/ 百炼 DashScope / Qwen） */
  group: string;
  /** 模型 ID（kind='model'）或 'Default'（kind='auto'） */
  model: string;
  /** provider 名（'auto' / 'deepseek' / 'qwen' ...） */
  provider: string;
  /** 上下文窗口（展示用；auto 项为 0） */
  contextWindow: number;
  /** 有可用 key（auto 项恒 true） */
  available: boolean;
  /** 当前生效：手动锁定态下为锁定模型行，自动路由态下为 Default 行 */
  current: boolean;
  /** 简短定位标签（自动路由 / 快速 / 均衡 / 推理 / 最强） */
  tag: string;
  /** '¥x/¥y per Mtok' 或 ''（无价格数据时省略） */
  priceText: string;
  effortLevels?: ReasoningEffort[];
  effort?: ReasoningEffort;
}

export interface ModelPanelState {
  models: ModelOption[];
  selected: number;
  effortDraft: Record<string, ReasoningEffort | 'default'>;
  refreshing?: boolean;
  refreshNotice?: string;
}

/** /keys 密钥面板状态 */
export interface KeysPanelState {
  providers: KeyProviderEntry[];
  /** 当前选中 provider 下标 */
  selected: number;
  /** 输入模式（Enter 进入，粘贴支持，Enter 保存，Esc 取消） */
  inputMode: boolean;
  /** 输入模式目标：key（默认）= 编辑 API Key；endpoint = 编辑 providerBaseUrls.<id> */
  editTarget?: 'key' | 'endpoint';
  /** 输入框当前文本 */
  inputText: string;
  /** 保存作用域：默认全局 */
  scope: 'global' | 'project';
  /** 异步操作（保存/连通性测试）进行中 */
  busy: boolean;
  /** 最近一次操作提示（黄色） */
  notice?: string;
  /** 自定义 provider 三步录入步骤（0=baseUrl 1=API Key 2=模型名/序号；null=非自定义录入） */
  customStep: 0 | 1 | 2 | null;
  /** 三步录入第一步暂存的 baseUrl（允许空 = 自动推导） */
  customBaseUrl: string;
  /** 三步录入第二步暂存的 API Key */
  customApiKey: string;
  /** 三步录入第 2 步后探测厂商 /v1/models 得到的模型清单（第 3 步可按序号选择） */
  customModels: string[];
}

/** /security 面板状态 */
export interface SecurityPanelState {
  hook: HookStatus;
  /** 已跟踪的敏感文件列表 */
  trackedSensitive: string[];
  /** 面板操作菜单选中下标（0=安装/重装 1=卸载 2=重扫 …） */
  selected: number;
  busy: boolean;
  notice?: string;
}

/** /security 面板菜单项数：钩子状态决定可用操作（reducer 钳制用，与组件菜单一致） */
export function securityMenuLength(panel: SecurityPanelState): number {
  if (!panel.hook.gitRepo) return 1; // 非仓库：仅重扫
  if (panel.hook.hookExists && !panel.hook.ours) return 2; // 已有他人钩子：查看 + 重扫
  return 3; // 安装/重装 + 卸载 + 重扫
}

/** /goal 长任务模式状态 */
export interface GoalState {
  text: string;
  status: 'active' | 'paused' | 'completed';
}

/** 首次引导流程状态（对齐 Codex/Claude Code 首次运行：欢迎 → 配 key → 快速上手） */
export interface OnboardingState {
  step: 'welcome' | 'keys' | 'tips';
  /** 密钥配置步骤的 provider 列表（ONBOARDING_START 时装入 keysPanel） */
  providers: KeyProviderEntry[];
  /** 配置完成后展示的成功信息（tips 页顶部） */
  saved?: { provider: string; masked: string };
}

/** 斜杠命令联想（输入 `/` 开头且未输入参数时显示） */
export interface SlashSuggestions {
  matches: string[];
  /** 当前高亮下标（Tab 循环） */
  selected: number;
}

export interface ConfirmOption {
  label: string;
  key: string;
  value: string;
}

// ===== Diff hunk =====
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

// ===== App state =====
export type AppPhase = 'idle' | 'thinking' | 'streaming' | 'tools' | 'confirming' | 'diff';

export interface AppState {
  // conversation
  history: HistoryItem[];
  messages: Message[];

  // streaming
  phase: AppPhase;
  /** Markdown still open to reflow in the live preview. */
  streamingTail: string;
  streamPosition: TranscriptPosition;

  // tools
  toolStatuses: ToolStatus[];
  /** 运行中后台任务（background_agent 派发；完成即移除 + notice 瞬态通知） */
  bgTasks: BgTaskStatus[];
  agentTasks?: AgentTaskSnapshot[];
  toolOutputs: Map<string, string>;
  /** 执行过程输出详略模式（compact 默认 / verbose 逐条；会话内可经 /verbose 切换） */
  toolOutputMode?: ToolOutputMode;
  /** compact 模式下动态区原地刷新的探索批次状态 */
  liveExploration?: LiveExplorationState | null;
  /** 最近一次显式里程碑事件（动态区在无 todos 时兜底展示当前阶段） */
  currentMilestone?: MilestoneCard | null;

  // session 级工具状态（todo_write / update_plan，动态区最小 UI）
  todos: TodoItem[];
  plan: PlanItem[];
  taskListSource?: 'todos' | 'plan';

  // confirm
  confirmPrompt: ConfirmPrompt | null;

  // panels
  mcpPanel: McpPanelState | null;
  skillsPanel: SkillsPanelState | null;
  modelPanel: ModelPanelState | null;
  keysPanel: KeysPanelState | null;
  securityPanel: SecurityPanelState | null;
  /** /config 交互配置面板（模态） */
  configPanel: ConfigPanelState | null;
  /** Index of the first task visible in the Agents panel. */
  agentsPanel?: number | null;
  /** Selected running agent index in the footer list underneath InputBox. */
  footerAgentIndex?: number | null;
  /** 首次引导流程（模态，welcome → keys → tips；Esc 可跳过） */
  onboarding: OnboardingState | null;

  // goal 长任务
  goal: GoalState | null;

  // slash 联想
  slashSuggestions: SlashSuggestions | null;

  // input
  inputHistory: string[];
  inputValue: string;

  // misc
  error: string | null;
  /** 输入框上方的瞬时提示（如 /clear 的“Context cleared”），下次提交清除 */
  notice: string | null;
  /** 实际生效模型（sticky 路由优先，/model 切换或每轮路由后同步；底部状态行/顶部头部显示用） */
  model: string;
  sessionId: string;
  submitSeq: number;
  activeTurn: number | null;
  continuingTurn?: boolean;
  continuationPaused?: boolean;
  turnStopping: boolean;
  sendNowPending?: boolean;
  queue: string[];
  queuePaused: boolean;
  compactRequest: CompactRequest | null;
  exitRequested: boolean;
  /** /clear 手动清屏后 +1：驱动 <Static> 重挂载，从 index 0 重绘（旧 index 不回退导致新消息被跳过） */
  staticEpoch: number;
  /** A bounded task relevance request is running before a user message is appended. */
  taskIsolationChecking?: boolean;
}

export interface CompactRequest {
  focus?: string;
}

export function isManagementPanelOpen(state: AppState): boolean {
  return Boolean(state.mcpPanel || state.skillsPanel || state.modelPanel || state.keysPanel
    || state.securityPanel || state.configPanel || state.onboarding || state.agentsPanel != null);
}

type TurnEvent =
  | { type: 'TASK_ISOLATION_CHECKING' }
  | { type: 'TASK_ISOLATION_PROMPT'; prompt: ConfirmPrompt }
  | { type: 'TASK_ISOLATION_DISMISS'; notice?: string }
  | { type: 'TASK_ISOLATION_SWITCH'; sessionId: string; notice: string }
  | { type: 'ADD_SYSTEM_MSG'; content: string; systemKind?: SystemMessageKind }
  | { type: 'THINKING_START' }
  | { type: 'LIVE_INPUT_DELIVERED'; input: string; submittedAt: number }
  | { type: 'TOKEN'; token: string }
  | { type: 'TOOL_START'; id: string; name: string; detail: string; grouped?: boolean }
  | { type: 'TOOL_DONE'; id: string; name: string; detail: string; recordHistory?: boolean }
  | { type: 'TOOL_RESULT'; id: string; name: string; detail: string; content: string; isError: boolean; fileChange?: FileChange }
  | { type: 'TOOL_GROUP_RESULT'; id: string; name: string; detail: string; outcome: 'done' | 'error'; durationMs: number; runs: number; content: string }
  | { type: 'EXPLORATION_LIVE'; exploration: LiveExplorationState | null }
  | { type: 'EXPLORATION_FLUSH'; id: string; summary: ExplorationSummary; language?: Lang }
  | { type: 'MILESTONE_RECORD'; id: string; milestone: MilestoneCard }
  | { type: 'BASH_CARD_RESULT'; id: string; card: BashCard }
  | { type: 'TODOS'; todos: TodoItem[] }
  | { type: 'PLAN'; plan: PlanItem[] }
  | { type: 'CONFIRM_PROMPT'; prompt: ConfirmPrompt }
  | { type: 'GOAL_COMPLETE' }
  | { type: 'PLAN_CONTEXT_CLEARED' }
  | { type: 'SET_MODEL'; model: string };

// ===== Actions =====
export type AppAction = TurnEvent
  | { type: 'SUBMIT_INPUT'; input: string }
  | { type: 'ACCEPT_LIVE_INPUT'; input: string }
  | { type: 'QUEUE_LIVE_INPUT'; input: string }
  | { type: 'CONTINUE_TURN' }
  | { type: 'AGENT_TASKS_UPDATED'; tasks: AgentTaskSnapshot[] }
  | { type: 'AGENTS_PANEL_OPEN'; index?: number }
  | { type: 'AGENTS_PANEL_CLOSE' }
  | { type: 'AGENTS_PANEL_SCROLL'; direction: -1 | 1 }
  | { type: 'FOOTER_AGENT_SELECT'; index: number | null }
  | { type: 'FOOTER_AGENT_NAVIGATE'; direction: -1 | 1 }
  | { type: 'START_QUEUED' }
  | { type: 'SEND_NOW'; input?: string; liveInputs?: readonly string[] }
  | { type: 'QUEUE_SHOW' | 'QUEUE_RESUME' | 'QUEUE_CLEAR'; language: Lang }
  | { type: 'STOP_TURN'; liveInputs?: readonly string[] }
  | { type: 'TURN_EVENT'; turnId: number; event: TurnEvent }
  | { type: 'TURN_FINISHED'; turnId: number; outcome: TurnOutcome; error?: string }
  | { type: 'COMPACT_START'; focus?: string; language?: Lang }
  | { type: 'COMPACT_FINISHED'; request: CompactRequest; content: string }
  | { type: 'CYCLE_MODE' }
  | { type: 'SET_MODE'; mode: RunMode }
  | { type: 'SET_TOOL_OUTPUT_MODE'; mode: ToolOutputMode }
  | { type: 'EXIT_APP' }
  | { type: 'THINKING_END' }
  | { type: 'BG_TASK_START'; id: string; goal: string }
  | { type: 'BG_TASK_DONE'; id: string; goal: string; success: boolean; summary: string }
  | { type: 'TOOL_ERROR'; id: string; name: string; error: string }
  | { type: 'CONFIRM_RESULT'; result: string }
  | { type: 'CONFIRM_NAVIGATE'; direction: -1 | 1 }
  | { type: 'CONFIRM_SCOPE'; selection: ConfirmPrompt['scopeSelection'] }
  | { type: 'CONFIRM_DETAIL_OFFSET'; offset: number }
  | { type: 'CONFIRM_QUESTION'; questionState: QuestionPromptState }
  | { type: 'CONFIRM_FEEDBACK_MODE' }
  | { type: 'CONFIRM_FEEDBACK_INPUT'; text: string }
  | { type: 'MCP_PANEL_OPEN'; servers: McpServerStatus[] }
  | { type: 'MCP_PANEL_UPDATE'; servers: McpServerStatus[]; busy?: boolean; notice?: string }
  | { type: 'MCP_PANEL_SELECT'; index: number }
  | { type: 'MCP_PANEL_OPEN_DETAIL'; server: McpServerStatus }
  | { type: 'MCP_PANEL_MENU_SELECT'; index: number }
  | { type: 'MCP_PANEL_VIEW_TOOLS' }
  | { type: 'MCP_PANEL_BACK' }
  | { type: 'MCP_PANEL_CLOSE' }
  | { type: 'SKILLS_PANEL_OPEN'; skills: SkillEntry[] }
  | { type: 'SKILLS_PANEL_SELECT'; index: number }
  | { type: 'SKILLS_PANEL_CLOSE' }
  | { type: 'MODEL_PANEL_OPEN'; models: ModelOption[]; refreshing?: boolean; refreshNotice?: string }
  | { type: 'MODEL_PANEL_SELECT'; index: number }
  | { type: 'MODEL_PANEL_EFFORT'; model: string; effort: ReasoningEffort | 'default' }
  | { type: 'MODEL_PANEL_REFRESH_START' }
  | { type: 'MODEL_PANEL_REFRESH_DONE'; models: ModelOption[]; notice?: string }
  | { type: 'MODEL_PANEL_CLOSE' }
  | { type: 'KEYS_PANEL_OPEN'; providers: KeyProviderEntry[] }
  | { type: 'KEYS_PANEL_SELECT'; index: number }
  | { type: 'KEYS_PANEL_INPUT_MODE'; inputMode: boolean; inputText?: string; editTarget?: 'key' | 'endpoint'; notice?: string }
  | { type: 'KEYS_PANEL_INPUT'; text: string }
  | { type: 'KEYS_PANEL_SAVED'; provider: string; masked: string; notice: string }
  | { type: 'KEYS_PANEL_ENDPOINT_SAVED'; provider: string; baseUrl: string; notice: string }
  | { type: 'KEYS_PANEL_DELETED'; provider: string; notice: string; language?: Lang }
  | { type: 'KEYS_PANEL_SCOPE'; scope: 'global' | 'project' }
  | { type: 'KEYS_PANEL_BUSY'; busy: boolean; notice?: string }
  | { type: 'KEYS_PANEL_CUSTOM_STEP'; step: number | null; baseUrl?: string; apiKey?: string }
  | { type: 'KEYS_PANEL_CUSTOM_PROBE'; pending?: boolean; models?: string[]; language?: Lang }
  | { type: 'KEYS_PANEL_REFRESH'; providers: KeyProviderEntry[] }
  | { type: 'KEYS_PANEL_CLOSE' }
  | { type: 'CONFIG_PANEL_OPEN'; rows: ConfigRow[] }
  | { type: 'CONFIG_PANEL_SELECT'; index: number }
  | { type: 'CONFIG_PANEL_EDIT_START'; text: string }
  | { type: 'CONFIG_PANEL_EDIT_INPUT'; text: string }
  | { type: 'CONFIG_PANEL_EDIT_CANCEL' }
  | { type: 'CONFIG_PANEL_NOTICE'; text: string | undefined }
  | { type: 'CONFIG_PANEL_SCOPE'; scope: 'project' | 'global' }
  | { type: 'CONFIG_PANEL_REFRESH'; rows: ConfigRow[] }
  | { type: 'CONFIG_PANEL_CLOSE' }
  | { type: 'SECURITY_PANEL_OPEN'; hook: HookStatus; trackedSensitive: string[] }
  | { type: 'SECURITY_PANEL_SELECT'; index: number }
  | { type: 'SECURITY_PANEL_UPDATE'; hook?: HookStatus; busy?: boolean; notice?: string }
  | { type: 'SECURITY_PANEL_CLOSE' }
  | { type: 'GOAL_SET'; text: string; language?: Lang }
  | { type: 'GOAL_PAUSE' }
  | { type: 'GOAL_RESUME'; language?: Lang }
  | { type: 'GOAL_CLEAR' }
  | { type: 'ONBOARDING_OPEN'; providers: KeyProviderEntry[] }
  | { type: 'ONBOARDING_START' }
  | { type: 'ONBOARDING_BACK' }
  | { type: 'ONBOARDING_SKIP' }
  | { type: 'ONBOARDING_CLOSE' }
  | { type: 'SET_SLASH'; slashSuggestions: SlashSuggestions | null }
  | { type: 'SLASH_SELECT'; index: number }
  | { type: 'CLEAR_CONTEXT' }
  | { type: 'CLEAR_SESSION'; language: Lang }
  | { type: 'STATIC_RESET' }
  | { type: 'SET_INPUT'; value: string }
  | { type: 'SET_NOTICE'; text: string | null }
  | { type: 'DIFF_SHOW'; filePath: string; hunks: DiffHunk[] }
  | { type: 'CLEAR_ERROR' };

// ===== Context =====
export interface AppContextType {
  config: ShenlanConfig;
  projectPath?: string;
  mode: RunMode;
  model: string;
  termWidth: number;
  termHeight: number;
  state: AppState;
  dispatch: React.Dispatch<AppAction>;
  /** Pre-submit hook; accepts the draft callback after the input is committed. */
  submitUserInput?: (input: string, onAccepted?: () => void) => void;
  /** Interrupt the active turn (if any) and immediately send the draft or next queued item. */
  sendNowInput?: (input?: string, onAccepted?: () => void, onAbort?: () => void) => void;
  resolveTaskIsolation?: (choice: 'keep' | 'isolate' | 'cancel') => void;
  cancelTaskIsolation?: () => void;
}

export const AppContext = createContext<AppContextType>(null!);
