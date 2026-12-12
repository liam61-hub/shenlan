import { describe, expect, it } from 'vitest';
import type { AppState, ModelOption } from '../context.js';
import { reducer, extractGoalFromMessages, messagesToHistory, stripGoalBlock } from '../app.js';
import { setMode } from '../mode.js';
import type { McpServerStatus, SkillEntry } from '@shenlan/core';
import type { ConfigRow } from '../commands/config.js';

function baseState(overrides: Partial<AppState> = {}): AppState {
  return {
    history: [],
    messages: [],
    phase: 'idle',
    streamingTail: '',
    streamPosition: 'start',
    toolStatuses: [],
    bgTasks: [],
    toolOutputs: new Map(),
    todos: [],
    plan: [],
    confirmPrompt: null,
    mcpPanel: null,
    skillsPanel: null,
    modelPanel: null,
    keysPanel: null,
    securityPanel: null,
    configPanel: null,
    onboarding: null,
    goal: null,
    slashSuggestions: null,
    inputHistory: [],
    inputValue: '',
    error: null,
    notice: null,
    model: 'deepseek-v4-flash',
    sessionId: 'test',
    submitSeq: 0,
    activeTurn: null,
    turnStopping: false,
    queue: [],
    queuePaused: false,
    compactRequest: null,
    exitRequested: false,
    staticEpoch: 0,
    ...overrides,
  };
}

describe('ADD_SYSTEM_MSG presentation kind', () => {
  it('stores an explicit kind on the UI history item without adding provider messages', () => {
    const next = reducer(baseState(), {
      type: 'ADD_SYSTEM_MSG',
      content: 'Permission was not found',
      systemKind: 'warning',
    });

    expect(next.history).toHaveLength(1);
    expect(next.history[0]).toMatchObject({
      role: 'system',
      content: 'Permission was not found',
      systemKind: 'warning',
    });
    expect(next.messages).toEqual([]);
  });

  it('defaults untyped local messages to info', () => {
    const next = reducer(baseState(), {
      type: 'ADD_SYSTEM_MSG',
      content: 'Session report',
    });

    expect(next.history[0]?.systemKind).toBe('info');
  });
});

describe('reducer 后台任务 UI 状态（BG_TASK_START / BG_TASK_DONE）', () => {
  it('BG_TASK_START 追加运行中后台任务', () => {
    const s = reducer(baseState(), { type: 'BG_TASK_START', id: 'bg-1', goal: '研究定价' });
    expect(s.bgTasks).toEqual([{ id: 'bg-1', goal: '研究定价', startTime: expect.any(Number) }]);
  });

  it('BG_TASK_DONE 移除任务并设成功瞬态通知', () => {
    let s = reducer(baseState(), { type: 'BG_TASK_START', id: 'bg-1', goal: 'g' });
    s = reducer(s, { type: 'BG_TASK_DONE', id: 'bg-1', goal: 'g', success: true, summary: '结论' });
    expect(s.bgTasks).toHaveLength(0);
    expect(s.notice).toBe('✓ bg: g done');
  });

  it('BG_TASK_DONE 失败通知含失败标记与摘要首行', () => {
    let s = reducer(baseState(), { type: 'BG_TASK_START', id: 'bg-2', goal: 'g2' });
    s = reducer(s, {
      type: 'BG_TASK_DONE', id: 'bg-2', goal: 'g2', success: false,
      summary: '第一行原因\n第二行',
    });
    expect(s.bgTasks).toHaveLength(0);
    expect(s.notice).toBe('✗ bg: g2 failed: 第一行原因');
  });

  it('CLEAR_SESSION 清空 bgTasks', () => {
    let s = reducer(baseState(), { type: 'BG_TASK_START', id: 'bg-1', goal: 'g' });
    s = reducer(s, { type: 'CLEAR_SESSION', language: 'en' });
    expect(s.bgTasks).toHaveLength(0);
  });
});

describe('reducer TOOL_GROUP_RESULT（重复工具调用分组合并）', () => {
  it('追加一个累计耗时的工具步骤和保留各次结果的摘要', () => {
    const state = reducer(baseState(), {
      type: 'TOOL_GROUP_RESULT',
      id: 'group-1',
      name: 'read',
      detail: 'docs/NEXT.md',
      outcome: 'done',
      durationMs: 300,
      runs: 3,
      content: '1. read NEXT.md: lines 1-80 of 181 · 2. read NEXT.md: lines 80-181 of 181',
    });

    expect(state.history).toHaveLength(2);
    expect(state.history[0]?.toolStep).toMatchObject({
      name: 'read', detail: 'docs/NEXT.md', durationMs: 300, runs: 3,
    });
    expect(state.history[1]?.content).toContain('lines 1-80 of 181');
    expect(state.history[1]?.content).toContain('lines 80-181 of 181');
  });
});

describe('reducer THINKING_START（新一轮 LLM 请求的 working 提示）', () => {
  it('冻结遗留 tail 并进入 thinking，spinner 可显示', () => {
    const state = baseState({
      phase: 'tools',
      streamingTail: '我先看看这个项目的当前状态',
    });
    const next = reducer(state, { type: 'THINKING_START' });

    expect(next.phase).toBe('thinking');
    expect(next.streamingTail).toBe('');
    expect(
      next.history.some(
        h => h.role === 'assistant' && h.content === '我先看看这个项目的当前状态',
      ),
    ).toBe(true);
  });

  it('无遗留 tail 时仅切换 phase，不产生新历史项', () => {
    const state = baseState({ phase: 'tools', streamingTail: '' });
    const next = reducer(state, { type: 'THINKING_START' });

    expect(next.phase).toBe('thinking');
    expect(next.history).toHaveLength(0);
  });
});

describe('reducer TOOL_DONE（工具步骤固化）', () => {
  it('先固化一次工具步骤，再追加结果摘要', () => {
    const started = reducer(baseState(), {
      type: 'TOOL_START', id: 'call-1', name: 'read', detail: 'src/a.ts',
    });
    const withElapsed = {
      ...started,
      toolStatuses: started.toolStatuses.map(status => ({
        ...status,
        startTime: Date.now() - 250,
      })),
    };
    const done = reducer(withElapsed, {
      type: 'TOOL_DONE', id: 'call-1', name: 'read', detail: 'src/a.ts',
    });

    expect(done.history).toHaveLength(1);
    expect(done.history[0]).toMatchObject({
      key: 'tool-step-call-1',
      role: 'tool-step',
      toolStep: {
        id: 'call-1',
        name: 'read',
        detail: 'src/a.ts',
        outcome: 'done',
      },
    });
    expect(done.history[0]?.toolStep?.durationMs).toBeGreaterThanOrEqual(200);

    const duplicate = reducer(done, {
      type: 'TOOL_DONE', id: 'call-1', name: 'read', detail: 'src/a.ts',
    });
    expect(duplicate).toBe(done);

    const withResult = reducer(done, {
      type: 'TOOL_RESULT',
      id: 'call-1',
      name: 'read',
      detail: 'src/a.ts',
      content: 'read a.ts: 12 lines',
      isError: false,
    });
    expect(withResult.history.map(item => item.role)).toEqual(['tool-step', 'tool']);
  });

  it('未知或已结束的调用不重复固化，TOOL_ERROR 保留错误终态', () => {
    const untouched = reducer(baseState(), {
      type: 'TOOL_DONE', id: 'missing', name: 'read', detail: 'x',
    });
    expect(untouched.history).toEqual([]);

    const started = reducer(baseState(), {
      type: 'TOOL_START', id: 'call-2', name: 'shell', detail: 'exit 1',
    });
    const failed = reducer(started, {
      type: 'TOOL_ERROR', id: 'call-2', name: 'shell', error: 'code 1',
    });
    expect(failed.history[0]?.toolStep).toMatchObject({
      id: 'call-2',
      name: 'shell',
      detail: 'exit 1',
      outcome: 'error',
    });
    expect(failed.toolStatuses[0]).toMatchObject({ state: 'error', detail: 'code 1' });
  });

  it('允许工具运行状态结束但不写入单独历史步骤', () => {
    const started = reducer(baseState(), {
      type: 'TOOL_START', id: 'shell-1', name: 'shell', detail: 'git status',
    });
    const done = reducer(started, {
      type: 'TOOL_DONE', id: 'shell-1', name: 'shell', detail: 'git status', recordHistory: false,
    });

    expect(done.history).toEqual([]);
    expect(done.toolStatuses[0]).toMatchObject({ id: 'shell-1', state: 'done' });
  });
});

describe('messagesToHistory（恢复 Shell 摘要）', () => {
  it('verbose 模式只合并会话记录中相邻的同命令 Shell 结果', () => {
    const history = messagesToHistory([
      { role: 'assistant', content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'shell', arguments: '{"command":"git status"}' } }] },
      { role: 'tool', tool_call_id: 's1', content: ' M a\n' },
      { role: 'assistant', content: null, tool_calls: [{ id: 's2', type: 'function', function: { name: 'shell', arguments: '{"command":"git status"}' } }] },
      { role: 'tool', tool_call_id: 's2', content: ' M a\n M b\n' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'r1', content: 'read a.ts: 2 lines' },
      { role: 'assistant', content: null, tool_calls: [{ id: 's3', type: 'function', function: { name: 'shell', arguments: '{"command":"git status"}' } }] },
      { role: 'tool', tool_call_id: 's3', content: ' M c\n' },
    ], { toolOutput: 'verbose' });

    expect(history.map(item => item.content)).toEqual([
      'shell git status: +  M b',
      'read a.ts: 2 lines',
      'shell git status: M c',
    ]);
  });

  it('compact 模式折叠连续探索操作并保留里程碑与关键命令卡片', () => {
    const history = messagesToHistory([
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'task_progress', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'Progress recorded: stage started — Audit router' },
      { role: 'assistant', content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'shell', arguments: '{"command":"git status"}' } }] },
      { role: 'tool', tool_call_id: 's1', content: ' M a\n' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read', arguments: '{"file_path":"src/router.ts"}' } }] },
      { role: 'tool', tool_call_id: 'r1', content: 'read router.ts: 20 lines' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'todo1', type: 'function', function: { name: 'todo_write', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'todo1', content: 'Todos updated' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'test1', type: 'function', function: { name: 'shell', arguments: '{"command":"npm test"}' } }] },
      { role: 'tool', tool_call_id: 'test1', content: 'Test Files  12 passed (12)' },
    ], { toolOutput: 'compact', language: 'en' });

    expect(history).toHaveLength(3);
    expect(history[0]?.milestone).toMatchObject({ kind: 'stage', status: 'started', title: 'Audit router' });
    expect(history[1]?.exploration).toMatchObject({ reads: 1, searches: 0, commands: 1 });
    expect(history[1]?.content).toBe('Explored 1 file, 1 command');
    expect(history[2]?.bashCard).toMatchObject({ command: 'npm test', outcome: 'done' });
    expect(history[2]?.content).toContain('12 passed');
  });
});

describe('reducer SET_INPUT（输入框多行值）', () => {
  it('更新 inputValue（含换行）', () => {
    const next = reducer(baseState(), {
      type: 'SET_INPUT',
      value: 'const a = 1;\nconst b = 2;',
    });

    expect(next.inputValue).toBe('const a = 1;\nconst b = 2;');
    expect(next.slashSuggestions).toBeNull();
  });

  it('覆盖旧输入值', () => {
    const next = reducer(
      baseState({ inputValue: 'old' }),
      { type: 'SET_INPUT', value: 'new' },
    );

    expect(next.inputValue).toBe('new');
  });
});

describe('reducer MODEL_PANEL（/model 面板）', () => {
  const models: ModelOption[] = [
    { kind: 'auto', model: 'Default', provider: 'auto', group: '自动路由', contextWindow: 0, available: true, current: true, tag: '自动路由', priceText: '' },
    { kind: 'model', model: 'a', provider: 'x', group: 'X', contextWindow: 128_000, available: false, current: false, tag: '快速', priceText: '' },
    { kind: 'model', model: 'b', provider: 'x', group: 'X', contextWindow: 128_000, available: true, current: false, tag: '均衡', priceText: '' },
  ];

  it('MODEL_PANEL_OPEN 打开面板并关闭其他面板，初始选中当前项', () => {
    const next = reducer(baseState({ skillsPanel: { skills: [], selected: 0 } }), {
      type: 'MODEL_PANEL_OPEN',
      models,
    });
    expect(next.modelPanel).toEqual({ models, selected: 0, effortDraft: {} });
    expect(next.skillsPanel).toBeNull();
  });

  it('MODEL_PANEL_OPEN 无当前项时初始选中首个可用项', () => {
    const noCurrent: ModelOption[] = [
      { kind: 'model', model: 'a', provider: 'x', group: 'X', contextWindow: 128_000, available: false, current: false, tag: '快速', priceText: '' },
      { kind: 'model', model: 'b', provider: 'x', group: 'X', contextWindow: 128_000, available: true, current: false, tag: '均衡', priceText: '' },
    ];
    const next = reducer(baseState(), { type: 'MODEL_PANEL_OPEN', models: noCurrent });
    expect(next.modelPanel?.selected).toBe(1);
  });

  it('MODEL_PANEL_SELECT 越界钳制', () => {
    const state = baseState({ modelPanel: { models, selected: 0, effortDraft: {} } });
    expect(reducer(state, { type: 'MODEL_PANEL_SELECT', index: 99 }).modelPanel?.selected).toBe(2);
    expect(reducer(state, { type: 'MODEL_PANEL_SELECT', index: -5 }).modelPanel?.selected).toBe(0);
  });

  it('MODEL_PANEL_CLOSE 关闭面板', () => {
    const state = baseState({ modelPanel: { models, selected: 1, effortDraft: {} } });
    expect(reducer(state, { type: 'MODEL_PANEL_CLOSE' }).modelPanel).toBeNull();
  });

  it('stores effort by model identity and ignores models without declared levels', () => {
    const adjustable = { ...models[2]!, effortLevels: ['low', 'high'] as const } as ModelOption;
    const panelModels = [models[0]!, { ...models[1]!, model: 'unsupported' }, adjustable];
    const state = baseState({ modelPanel: { models: panelModels, selected: 0, effortDraft: { b: 'default' } } });
    expect(reducer(state, { type: 'MODEL_PANEL_EFFORT', model: 'b', effort: 'high' }).modelPanel?.effortDraft).toEqual({ b: 'high' });
    expect(reducer(state, { type: 'MODEL_PANEL_EFFORT', model: 'unsupported', effort: 'high' })).toBe(state);
  });

  it('MODEL_PANEL_REFRESH_START / DONE 原地更新模型列表并保留高亮焦点与 effort 草稿', () => {
    const adjustable = { ...models[2]!, effortLevels: ['low', 'high'] as const } as ModelOption;
    const initial = baseState({
      modelPanel: { models: [models[0]!, models[1]!, adjustable], selected: 2, effortDraft: { b: 'high' } },
    });
    const refreshing = reducer(initial, { type: 'MODEL_PANEL_REFRESH_START' });
    expect(refreshing.modelPanel?.refreshing).toBe(true);

    const updatedModels: ModelOption[] = [
      models[0]!,
      { kind: 'model', model: 'live-new', provider: 'x', group: 'X', contextWindow: 0, available: true, current: false, tag: 'discovered', priceText: '' },
      adjustable,
    ];
    const done = reducer(refreshing, {
      type: 'MODEL_PANEL_REFRESH_DONE',
      models: updatedModels,
      notice: 'Live models updated (2 available)',
    });
    expect(done.modelPanel?.refreshing).toBe(false);
    expect(done.modelPanel?.selected).toBe(2);
    expect(done.modelPanel?.effortDraft).toEqual({ b: 'high' });
    expect(done.modelPanel?.refreshNotice).toBe('Live models updated (2 available)');

    // 面板已关闭时忽略过期异步刷新结果
    const closed = reducer(baseState(), { type: 'MODEL_PANEL_REFRESH_DONE', models: updatedModels });
    expect(closed.modelPanel).toBeNull();
  });
});

describe('reducer 斜杠命令联想', () => {
  it('按已输入字母过滤命令，带空格（进入参数）后隐藏', () => {
    const next = reducer(baseState(), { type: 'SET_INPUT', value: '/m' });
    expect(next.slashSuggestions?.matches).toContain('/model');
    expect(next.slashSuggestions?.matches).toContain('/mcp');
    expect(next.slashSuggestions?.matches).toContain('/memory');

    const exact = reducer(next, { type: 'SET_INPUT', value: '/mcp' });
    expect(exact.slashSuggestions?.matches).toEqual(['/mcp']);

    expect(reducer(exact, { type: 'SET_INPUT', value: '/mcp add demo' }).slashSuggestions).toBeNull();
    // 输入参数前的空格即隐藏联想
    expect(reducer(exact, { type: 'SET_INPUT', value: '/mcp ' }).slashSuggestions).toBeNull();
    expect(reducer(exact, { type: 'SET_INPUT', value: '普通输入' }).slashSuggestions).toBeNull();
    // 绝对路径不是命令
    expect(reducer(exact, { type: 'SET_INPUT', value: '/Users/edy/x' }).slashSuggestions).toBeNull();
  });

  it('SLASH_SELECT 选择并收敛越界下标', () => {
    const withSlash = reducer(baseState(), { type: 'SET_INPUT', value: '/m' });
    const next = reducer(withSlash, { type: 'SLASH_SELECT', index: 2 });
    expect(next.slashSuggestions?.selected).toBe(2);
    const clamped = reducer(next, { type: 'SLASH_SELECT', index: 99 });
    const count = clamped.slashSuggestions!.matches.length;
    expect(clamped.slashSuggestions?.selected).toBe(count - 1);
  });

  it('SET_SLASH 手动设置/清除，SUBMIT_INPUT 清空', () => {
    const set = reducer(baseState(), {
      type: 'SET_SLASH',
      slashSuggestions: { matches: ['/mcp'], selected: 0 },
    });
    expect(set.slashSuggestions?.matches).toEqual(['/mcp']);
    expect(reducer(set, { type: 'SET_SLASH', slashSuggestions: null }).slashSuggestions).toBeNull();

    const submitted = reducer(set, { type: 'SUBMIT_INPUT', input: '/mcp' });
    expect(submitted.slashSuggestions).toBeNull();
  });
});

describe('reducer TOOL_RESULT（文件变更卡片数据）', () => {
  it('携带 fileChange 时存入历史项', () => {
    const next = reducer(baseState(), {
      type: 'TOOL_RESULT',
      id: 'c1',
      name: 'write',
      detail: 'a.txt',
      content: 'write a.txt: done',
      isError: false,
      fileChange: { path: 'a.txt', kind: 'add', lines: [{ text: 'x', kind: 'add', oldLine: null, newLine: 1 }], truncated: false },
    });

    expect(next.history).toHaveLength(1);
    expect(next.history[0].role).toBe('tool');
    expect(next.history[0].fileChange).toEqual({
      path: 'a.txt',
      kind: 'add',
      lines: [{ text: 'x', kind: 'add', oldLine: null, newLine: 1 }],
      truncated: false,
    });
  });

  it('无 fileChange 时历史项不残留该字段（渲染路径与现状一致）', () => {
    const next = reducer(baseState(), {
      type: 'TOOL_RESULT',
      id: 'c1',
      name: 'read',
      detail: 'a.txt',
      content: 'read a.txt: 1 lines',
      isError: false,
    });

    expect(next.history).toHaveLength(1);
    expect(next.history[0].fileChange).toBeUndefined();
  });

  it('错误结果不带 fileChange（即使工具是 write）', () => {
    const next = reducer(baseState(), {
      type: 'TOOL_RESULT',
      id: 'c1',
      name: 'write',
      detail: 'a.txt',
      content: '✖ Failed to write file: EACCES',
      isError: true,
      fileChange: undefined,
    });

    expect(next.history[0].toolError).toBe(true);
    expect(next.history[0].fileChange).toBeUndefined();
  });
});

describe('reducer TODOS / PLAN（todo_write / update_plan 状态同步）', () => {
  it('TODOS 设置待办清单', () => {
    const next = reducer(baseState(), {
      type: 'TODOS',
      todos: [
        { content: 'a', status: 'in_progress' },
        { content: 'b', status: 'pending' },
      ],
    });

    expect(next.todos).toEqual([
      { content: 'a', status: 'in_progress' },
      { content: 'b', status: 'pending' },
    ]);
  });

  it('TODOS 整体覆盖旧清单', () => {
    const next = reducer(
      baseState({
        todos: [
          { content: 'old', status: 'pending' },
          { content: 'gone', status: 'completed' },
        ],
      }),
      { type: 'TODOS', todos: [{ content: 'new', status: 'completed' }] },
    );

    expect(next.todos).toEqual([{ content: 'new', status: 'completed' }]);
  });

  it('TODOS 空数组清空清单', () => {
    const next = reducer(
      baseState({ todos: [{ content: 'a', status: 'pending' }] }),
      { type: 'TODOS', todos: [] },
    );

    expect(next.todos).toEqual([]);
  });

  it('PLAN 设置/覆盖/清空计划', () => {
    const set = reducer(baseState(), {
      type: 'PLAN',
      plan: [
        { step: '1', status: 'in_progress' },
        { step: '2', status: 'pending' },
      ],
    });
    expect(set.plan).toEqual([
      { step: '1', status: 'in_progress' },
      { step: '2', status: 'pending' },
    ]);

    const overwrite = reducer(set, {
      type: 'PLAN',
      plan: [{ step: '1', status: 'completed' }],
    });
    expect(overwrite.plan).toEqual([{ step: '1', status: 'completed' }]);

    const cleared = reducer(overwrite, { type: 'PLAN', plan: [] });
    expect(cleared.plan).toEqual([]);
  });

  it('CLEAR_CONTEXT 同时清空 todos 与 plan', () => {
    const next = reducer(
      baseState({
        todos: [{ content: 'a', status: 'pending' }],
        plan: [{ step: 'b', status: 'in_progress' }],
        history: [{ key: 'u1', role: 'user', content: 'x' }],
      }),
      { type: 'CLEAR_CONTEXT' },
    );

    expect(next.todos).toEqual([]);
    expect(next.plan).toEqual([]);
  });

  it('CLEAR_SESSION 清空全部会话状态 + staticEpoch+1 + 设置确认提示（/clear 单动作）', () => {
    const next = reducer(
      baseState({
        staticEpoch: 1,
        history: [{ key: 'u1', role: 'user', content: 'x' }],
        messages: [{ role: 'user', content: 'x' }],
        inputHistory: ['旧输入'],
        todos: [{ content: 'a', status: 'pending' }],
        plan: [{ step: 'b', status: 'in_progress' }],
        toolStatuses: [{ id: 't1', name: 'shell', detail: '', state: 'running', startTime: 1 }],
        mcpPanel: { servers: [], selected: 0, busy: false, detail: null, detailMenu: 0, toolsView: false },
        slashSuggestions: { matches: ['/m'], selected: 0 },
        notice: '旧提示',
      }),
      { type: 'CLEAR_SESSION', language: 'en' },
    );

    expect(next.messages).toEqual([]);
    expect(next.history).toEqual([]);
    expect(next.inputHistory).toEqual([]);
    expect(next.todos).toEqual([]);
    expect(next.plan).toEqual([]);
    expect(next.toolStatuses).toEqual([]);
    expect(next.mcpPanel).toBeNull();
    expect(next.slashSuggestions).toBeNull();
    expect(next.staticEpoch).toBe(2);
    expect(next.notice).toBe('Context cleared — new session, ready for input');
  });

  it('CLEAR_SESSION uses the selected language for its confirmation notice', () => {
    const next = reducer(baseState(), { type: 'CLEAR_SESSION', language: 'zh-CN' });
    expect(next.notice).toBe('上下文已清空 — 新会话已就绪，可继续输入');
  });

  it('STATIC_RESET 递增 staticEpoch（/clear 后 Static 重挂载）', () => {
    const next = reducer(baseState({ staticEpoch: 2 }), { type: 'STATIC_RESET' });
    expect(next.staticEpoch).toBe(3);
  });
});

function mkServer(name: string): McpServerStatus {
  return {
    name,
    transport: 'stdio',
    scope: 'project',
    configFile: `/proj/.shenlan/config.json`,
    enabled: true,
    connected: true,
    toolCount: 1,
    tools: ['tool'],
    capabilities: ['tools'],
  };
}

function mkSkill(name: string): SkillEntry {
  return { name, description: `${name} desc`, path: `/skills/${name}/SKILL.md`, dir: `/skills/${name}`, source: 'builtin' };
}

describe('reducer 管理面板（/mcp、/skills）', () => {
  it('MCP_PANEL_OPEN 打开面板并初始化选中项', () => {
    const next = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a'), mkServer('b')] });
    expect(next.mcpPanel?.servers).toHaveLength(2);
    expect(next.mcpPanel?.selected).toBe(0);
    expect(next.skillsPanel).toBeNull();
  });

  it('MCP_PANEL_SELECT 循环选择', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a'), mkServer('b')] });
    const next = reducer(opened, { type: 'MCP_PANEL_SELECT', index: 1 });
    expect(next.mcpPanel?.selected).toBe(1);
    const clamped = reducer(next, { type: 'MCP_PANEL_SELECT', index: 5 });
    expect(clamped.mcpPanel?.selected).toBe(1);
  });

  it('MCP_PANEL_UPDATE 保留同名选中项并更新快照', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a'), mkServer('b')] });
    const moved = reducer(opened, { type: 'MCP_PANEL_SELECT', index: 1 });
    const next = reducer(moved, {
      type: 'MCP_PANEL_UPDATE',
      servers: [mkServer('b'), mkServer('c')],
      busy: false,
      notice: '✓ done',
    });
    expect(next.mcpPanel?.selected).toBe(0); // b 仍在，索引收敛
    expect(next.mcpPanel?.servers.map(s => s.name)).toEqual(['b', 'c']);
    expect(next.mcpPanel?.notice).toBe('✓ done');
  });

  it('MCP_PANEL_CLOSE 关闭面板', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a')] });
    expect(reducer(opened, { type: 'MCP_PANEL_CLOSE' }).mcpPanel).toBeNull();
  });

  it('MCP_PANEL_OPEN_DETAIL 进入详情，BACK 逐级返回', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a')] });
    const detail = reducer(opened, { type: 'MCP_PANEL_OPEN_DETAIL', server: mkServer('a') });
    expect(detail.mcpPanel?.detail?.name).toBe('a');
    expect(detail.mcpPanel?.detailMenu).toBe(0);
    expect(detail.mcpPanel?.toolsView).toBe(false);

    const tools = reducer(detail, { type: 'MCP_PANEL_VIEW_TOOLS' });
    expect(tools.mcpPanel?.toolsView).toBe(true);
    const backToDetail = reducer(tools, { type: 'MCP_PANEL_BACK' });
    expect(backToDetail.mcpPanel?.toolsView).toBe(false);
    expect(backToDetail.mcpPanel?.detail?.name).toBe('a');
    const backToList = reducer(backToDetail, { type: 'MCP_PANEL_BACK' });
    expect(backToList.mcpPanel?.detail).toBeNull();
    const closed = reducer(backToList, { type: 'MCP_PANEL_BACK' });
    expect(closed.mcpPanel).toBeNull();
  });

  it('MCP_PANEL_MENU_SELECT 在详情菜单内选择', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a')] });
    const detail = reducer(opened, { type: 'MCP_PANEL_OPEN_DETAIL', server: mkServer('a') });
    // 已连接 server 菜单：View tools / Reconnect / Disable（3 项）
    const next = reducer(detail, { type: 'MCP_PANEL_MENU_SELECT', index: 1 });
    expect(next.mcpPanel?.detailMenu).toBe(1);
    const clamped = reducer(next, { type: 'MCP_PANEL_MENU_SELECT', index: 9 });
    expect(clamped.mcpPanel?.detailMenu).toBe(2);
  });

  it('MCP_PANEL_UPDATE 同步详情最新状态，server 删除后退回列表', () => {
    const opened = reducer(baseState(), { type: 'MCP_PANEL_OPEN', servers: [mkServer('a'), mkServer('b')] });
    const detail = reducer(opened, { type: 'MCP_PANEL_OPEN_DETAIL', server: mkServer('a') });
    const updated = reducer(detail, {
      type: 'MCP_PANEL_UPDATE',
      servers: [{ ...mkServer('a'), enabled: false, connected: false }, mkServer('b')],
      busy: false,
      notice: '○ disabled',
    });
    expect(updated.mcpPanel?.detail?.enabled).toBe(false);

    const removed = reducer(updated, {
      type: 'MCP_PANEL_UPDATE',
      servers: [mkServer('b')],
      busy: false,
      notice: '✕ removed',
    });
    expect(removed.mcpPanel?.detail).toBeNull();
    expect(removed.mcpPanel?.servers.map(s => s.name)).toEqual(['b']);
  });

  it('SKILLS_PANEL_OPEN/SELECT/CLOSE', () => {
    const opened = reducer(baseState(), { type: 'SKILLS_PANEL_OPEN', skills: [mkSkill('x'), mkSkill('y')] });
    expect(opened.skillsPanel?.skills).toHaveLength(2);
    expect(opened.mcpPanel).toBeNull();
    const moved = reducer(opened, { type: 'SKILLS_PANEL_SELECT', index: 1 });
    expect(moved.skillsPanel?.selected).toBe(1);
    expect(reducer(moved, { type: 'SKILLS_PANEL_CLOSE' }).skillsPanel).toBeNull();
  });
});

describe('reducer KEYS_PANEL（/keys 密钥面板）', () => {
  const providers = [
    { id: 'deepseek', name: 'DeepSeek', masked: '****abcd', configured: true, envSet: false, envVar: 'DEEPSEEK_API_KEY' },
    { id: 'qwen', name: 'qwen', masked: '(未配置)', configured: false, envSet: false, envVar: 'QWEN_API_KEY' },
  ];

  it('KEYS_PANEL_OPEN 打开面板并关闭其他面板，默认全局作用域', () => {
    const next = reducer(baseState({ modelPanel: { models: [], selected: 0, effortDraft: {} } }), {
      type: 'KEYS_PANEL_OPEN',
      providers,
    });
    expect(next.keysPanel).toMatchObject({
      providers,
      selected: 0,
      inputMode: false,
      scope: 'global',
      busy: false,
    });
    expect(next.modelPanel).toBeNull();
  });

  it('KEYS_PANEL_SELECT 输入模式下忽略选择，越界钳制', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    expect(reducer(opened, { type: 'KEYS_PANEL_SELECT', index: 1 }).keysPanel?.selected).toBe(1);
    expect(reducer(opened, { type: 'KEYS_PANEL_SELECT', index: 99 }).keysPanel?.selected).toBe(1);
    const moved = reducer(opened, { type: 'KEYS_PANEL_SELECT', index: 1 });
    const inputMode = reducer(moved, { type: 'KEYS_PANEL_INPUT_MODE', inputMode: true });
    expect(reducer(inputMode, { type: 'KEYS_PANEL_SELECT', index: 0 }).keysPanel?.selected).toBe(1);
  });

  it('KEYS_PANEL_INPUT_MODE / INPUT 输入文本', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    const mode = reducer(opened, { type: 'KEYS_PANEL_INPUT_MODE', inputMode: true });
    expect(mode.keysPanel?.inputMode).toBe(true);
    const typed = reducer(mode, { type: 'KEYS_PANEL_INPUT', text: 'sk-abc' });
    expect(typed.keysPanel?.inputText).toBe('sk-abc');
    // 非输入模式下 INPUT 忽略
    expect(reducer(opened, { type: 'KEYS_PANEL_INPUT', text: 'x' }).keysPanel?.inputText).toBe('');
  });

  it('KEYS_PANEL_SAVED 更新掩码与配置态并退出输入模式', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    const next = reducer(opened, {
      type: 'KEYS_PANEL_SAVED',
      provider: 'qwen',
      masked: '****wxyz',
      notice: 'qwen 已保存（全局，0600）',
    });
    expect(next.keysPanel?.providers[1]).toMatchObject({ masked: '****wxyz', configured: true });
    expect(next.keysPanel?.inputMode).toBe(false);
    expect(next.keysPanel?.notice).toContain('已保存');
  });

  it('KEYS_PANEL_DELETED 恢复未配置态', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    const nextEn = reducer(opened, {
      type: 'KEYS_PANEL_DELETED',
      provider: 'deepseek',
      notice: 'deepseek deleted',
    });
    expect(nextEn.keysPanel?.providers[0]).toMatchObject({ masked: '(not configured)', configured: false });
    const nextZh = reducer(opened, {
      type: 'KEYS_PANEL_DELETED',
      provider: 'deepseek',
      notice: 'deepseek 已删除',
      language: 'zh-CN',
    });
    expect(nextZh.keysPanel?.providers[0]).toMatchObject({ masked: '(未配置)', configured: false });
  });

  it('KEYS_PANEL_SCOPE 切换作用域', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    expect(reducer(opened, { type: 'KEYS_PANEL_SCOPE', scope: 'project' }).keysPanel?.scope).toBe('project');
  });

  it('KEYS_PANEL_CLOSE 关闭面板', () => {
    const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
    expect(reducer(opened, { type: 'KEYS_PANEL_CLOSE' }).keysPanel).toBeNull();
  });

  describe('KEYS_PANEL_CUSTOM_PROBE（第 2 步探测厂商模型清单）', () => {
    /** 打开面板并推进到三步录入的第 3 步（模型名/序号） */
    const atStep2 = () => {
      const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
      const mode = reducer(opened, { type: 'KEYS_PANEL_INPUT_MODE', inputMode: true });
      return reducer(mode, { type: 'KEYS_PANEL_CUSTOM_STEP', step: 2, apiKey: 'sk-gw-1' });
    };

    it('pending 清空清单并提示探测中', () => {
      const nextEn = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', pending: true });
      expect(nextEn.keysPanel?.customModels).toEqual([]);
      expect(nextEn.keysPanel?.notice).toContain('Discovering');
      const nextZh = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', pending: true, language: 'zh-CN' });
      expect(nextZh.keysPanel?.notice).toContain('正在探测');
    });

    it('成功回填清单并按数量提示可按序号选择', () => {
      const nextEn = reducer(atStep2(), {
        type: 'KEYS_PANEL_CUSTOM_PROBE',
        models: ['glm-4-plus', 'glm-4-air'],
      });
      expect(nextEn.keysPanel?.customModels).toEqual(['glm-4-plus', 'glm-4-air']);
      expect(nextEn.keysPanel?.notice).toContain('Found 2 models');
      const nextZh = reducer(atStep2(), {
        type: 'KEYS_PANEL_CUSTOM_PROBE',
        models: ['glm-4-plus', 'glm-4-air'],
        language: 'zh-CN',
      });
      expect(nextZh.keysPanel?.notice).toContain('可按序号选择');
    });

    it('空清单提示手动输入模型名', () => {
      const nextEn = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', models: [] });
      expect(nextEn.keysPanel?.customModels).toEqual([]);
      expect(nextEn.keysPanel?.notice).toContain('enter a model name');
      const nextZh = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', models: [], language: 'zh-CN' });
      expect(nextZh.keysPanel?.notice).toContain('手动输入模型名');
    });

    it('已离开三步录入（customStep=null）时忽略迟到的探测结果', () => {
      const opened = reducer(baseState(), { type: 'KEYS_PANEL_OPEN', providers });
      const next = reducer(opened, {
        type: 'KEYS_PANEL_CUSTOM_PROBE',
        models: ['late-model'],
      });
      expect(next.keysPanel?.customModels).toEqual([]);
      expect(next).toBe(opened);
    });

    it('KEYS_PANEL_CUSTOM_STEP 重入时清空上一轮发现的清单', () => {
      const probed = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', models: ['m-1'] });
      const reopened = reducer(probed, { type: 'KEYS_PANEL_CUSTOM_STEP', step: 1, baseUrl: 'https://gw.example.com' });
      expect(reopened.keysPanel?.customModels).toEqual([]);
    });

    it('KEYS_PANEL_SAVED 保存后清空清单与三步暂存', () => {
      const probed = reducer(atStep2(), { type: 'KEYS_PANEL_CUSTOM_PROBE', models: ['m-1'] });
      const saved = reducer(probed, {
        type: 'KEYS_PANEL_SAVED',
        provider: 'llama',
        masked: '****gw-1',
        notice: 'llama 已保存',
      });
      expect(saved.keysPanel?.customModels).toEqual([]);
      expect(saved.keysPanel?.customStep).toBeNull();
      expect(saved.keysPanel?.customApiKey).toBe('');
    });
  });
});

describe('reducer CONFIG_PANEL（/config 交互面板）', () => {
  const rows: ConfigRow[] = [
    { key: 'agent.maxSteps', kind: 'number', display: '80', raw: '80', source: 'default', description: 'Agent loop max steps', secret: false },
    { key: 'balanceCheck.enabled', kind: 'boolean', display: 'true', raw: 'true', source: 'default', description: 'Check DeepSeek account balance at startup (/user/balance)', secret: false },
    { key: 'permissions.mode', kind: 'enum', display: 'auto', raw: 'auto', source: 'default', description: 'Permission mode', allowedValues: ['auto', 'bypassPermissions'], secret: false },
  ];

  it('CONFIG_PANEL_OPEN 打开面板并关闭其他面板，默认项目作用域', () => {
    const next = reducer(baseState({ modelPanel: { models: [], selected: 0, effortDraft: {} } }), {
      type: 'CONFIG_PANEL_OPEN',
      rows: [...rows],
    });
    expect(next.configPanel).toMatchObject({ rows, selected: 0, editing: false, scope: 'project' });
    expect(next.modelPanel).toBeNull();
  });

  it('CONFIG_PANEL_SELECT 编辑模式下忽略选择，越界钳制', () => {
    const opened = reducer(baseState(), { type: 'CONFIG_PANEL_OPEN', rows: [...rows] });
    expect(reducer(opened, { type: 'CONFIG_PANEL_SELECT', index: 1 }).configPanel?.selected).toBe(1);
    expect(reducer(opened, { type: 'CONFIG_PANEL_SELECT', index: 99 }).configPanel?.selected).toBe(2);
    const moved = reducer(opened, { type: 'CONFIG_PANEL_SELECT', index: 1 });
    const editing = reducer(moved, { type: 'CONFIG_PANEL_EDIT_START', text: '120' });
    expect(reducer(editing, { type: 'CONFIG_PANEL_SELECT', index: 0 }).configPanel?.selected).toBe(1);
  });

  it('CONFIG_PANEL_EDIT_START / EDIT_INPUT / EDIT_CANCEL 编辑文本流转', () => {
    const opened = reducer(baseState(), { type: 'CONFIG_PANEL_OPEN', rows: [...rows] });
    const started = reducer(opened, { type: 'CONFIG_PANEL_EDIT_START', text: '80' });
    expect(started.configPanel).toMatchObject({ editing: true, editText: '80' });
    const typed = reducer(started, { type: 'CONFIG_PANEL_EDIT_INPUT', text: '120' });
    expect(typed.configPanel?.editText).toBe('120');
    const cancelled = reducer(typed, { type: 'CONFIG_PANEL_EDIT_CANCEL' });
    expect(cancelled.configPanel).toMatchObject({ editing: false, editText: '' });
    // 非编辑模式下 EDIT_INPUT 忽略
    expect(reducer(opened, { type: 'CONFIG_PANEL_EDIT_INPUT', text: 'x' }).configPanel?.editText).toBe('');
  });

  it('CONFIG_PANEL_NOTICE / SCOPE / REFRESH', () => {
    const opened = reducer(baseState(), { type: 'CONFIG_PANEL_OPEN', rows: [...rows] });
    expect(reducer(opened, { type: 'CONFIG_PANEL_NOTICE', text: '已写入' }).configPanel?.notice).toBe('已写入');
    expect(reducer(opened, { type: 'CONFIG_PANEL_SCOPE', scope: 'global' }).configPanel?.scope).toBe('global');
    const refreshed = reducer(opened, { type: 'CONFIG_PANEL_REFRESH', rows: [...rows.slice(0, 2)] });
    expect(refreshed.configPanel?.rows).toHaveLength(2);
  });

  it('CONFIG_PANEL_CLOSE 关闭面板', () => {
    const opened = reducer(baseState(), { type: 'CONFIG_PANEL_OPEN', rows: [...rows] });
    expect(reducer(opened, { type: 'CONFIG_PANEL_CLOSE' }).configPanel).toBeNull();
  });
});

describe('reducer SECURITY_PANEL（/security 面板）', () => {
  const hook = { gitRepo: true, hookExists: false, ours: false, path: '/repo/.git/hooks/pre-commit' };

  it('SECURITY_PANEL_OPEN 打开并初始化', () => {
    const next = reducer(baseState(), {
      type: 'SECURITY_PANEL_OPEN',
      hook,
      trackedSensitive: ['.env'],
    });
    expect(next.securityPanel).toMatchObject({ hook, trackedSensitive: ['.env'], selected: 0, busy: false });
  });

  it('SECURITY_PANEL_SELECT 按菜单长度钳制（未安装=3 项）', () => {
    const opened = reducer(baseState(), { type: 'SECURITY_PANEL_OPEN', hook, trackedSensitive: [] });
    expect(reducer(opened, { type: 'SECURITY_PANEL_SELECT', index: 1 }).securityPanel?.selected).toBe(1);
    expect(reducer(opened, { type: 'SECURITY_PANEL_SELECT', index: 99 }).securityPanel?.selected).toBe(2);
  });

  it('SECURITY_PANEL_SELECT 他人钩子菜单只有 2 项', () => {
    const opened = reducer(baseState(), {
      type: 'SECURITY_PANEL_OPEN',
      hook: { ...hook, hookExists: true, ours: false },
      trackedSensitive: [],
    });
    expect(reducer(opened, { type: 'SECURITY_PANEL_SELECT', index: 99 }).securityPanel?.selected).toBe(1);
  });

  it('SECURITY_PANEL_UPDATE 更新状态与提示', () => {
    const opened = reducer(baseState(), { type: 'SECURITY_PANEL_OPEN', hook, trackedSensitive: [] });
    const next = reducer(opened, {
      type: 'SECURITY_PANEL_UPDATE',
      hook: { ...hook, hookExists: true, ours: true },
      busy: false,
      notice: '✓ 钩子已安装',
    });
    expect(next.securityPanel?.hook.hookExists).toBe(true);
    expect(next.securityPanel?.notice).toBe('✓ 钩子已安装');
  });

  it('SECURITY_PANEL_CLOSE 关闭面板', () => {
    const opened = reducer(baseState(), { type: 'SECURITY_PANEL_OPEN', hook, trackedSensitive: [] });
    expect(reducer(opened, { type: 'SECURITY_PANEL_CLOSE' }).securityPanel).toBeNull();
  });
});

describe('reducer GOAL（/goal 状态机）', () => {
  it('GOAL_SET 设置目标并置 active', () => {
    const next = reducer(baseState(), { type: 'GOAL_SET', text: '把全部测试跑绿' });
    expect(next.goal).toEqual({ text: '把全部测试跑绿', status: 'active' });
  });

  it('GOAL_PAUSE / GOAL_RESUME 状态切换，resume 追加继续消息并触发新一轮', () => {
    const set = reducer(baseState(), { type: 'GOAL_SET', text: '写文档' });
    const paused = reducer(set, { type: 'GOAL_PAUSE' });
    expect(paused.goal?.status).toBe('paused');

    const idle = reducer(paused, { type: 'TURN_FINISHED', turnId: paused.activeTurn!, outcome: 'cancelled' });
    const resumed = reducer(idle, { type: 'GOAL_RESUME', language: 'zh-CN' });
    expect(resumed.goal?.status).toBe('active');
    expect(resumed.messages.at(-1)).toEqual({ role: 'user', content: '继续执行目标：写文档', submittedAt: expect.any(Number) });
    expect(resumed.submitSeq).toBe(set.submitSeq + 1);
    expect(resumed.phase).toBe('thinking');

    const idleEn = reducer(resumed, { type: 'TURN_FINISHED', turnId: resumed.activeTurn!, outcome: 'cancelled' });
    const pausedEn = reducer(idleEn, { type: 'GOAL_PAUSE' });
    const resumedEn = reducer(pausedEn, { type: 'GOAL_RESUME', language: 'en' });
    expect(resumedEn.messages.at(-1)).toEqual({ role: 'user', content: 'Continue goal: 写文档', submittedAt: expect.any(Number) });
  });

  it('GOAL_COMPLETE 置 completed', () => {
    const set = reducer(baseState(), { type: 'GOAL_SET', text: 'x' });
    expect(reducer(set, { type: 'GOAL_COMPLETE' }).goal?.status).toBe('completed');
  });

  it('GOAL_CLEAR revokes the goal without detaching the running turn context', () => {
    const withGoal = reducer(baseState(), { type: 'GOAL_SET', text: 'x' });
    const sys = {
      role: 'system' as const,
      content: 'base\n\n<!-- shenlan-goal -->\n## 当前目标（goal mode）\nx\n持续执行直到目标达成；完成时调用 goal_complete(reason) 工具结束。\n<!-- /shenlan-goal -->',
    };
    const messages = [sys];
    const state = reducer({ ...withGoal, messages }, { type: 'GOAL_CLEAR' });
    expect(state.goal).toBeNull();
    expect(state.messages).toBe(messages);
  });

  it('CLEAR_SESSION 清空 goal', () => {
    const set = reducer(baseState(), { type: 'GOAL_SET', text: 'x' });
    expect(reducer(set, { type: 'CLEAR_SESSION', language: 'en' }).goal).toBeNull();
  });
});

describe('extractGoalFromMessages / stripGoalBlock（--resume 恢复）', () => {
  const goalBlock =
    'base\n\n<!-- shenlan-goal -->\n## 当前目标（goal mode）\n把全部测试跑绿\n持续执行直到目标达成；完成时调用 goal_complete(reason) 工具结束。\n<!-- /shenlan-goal -->';

  it('从首条 system 消息提取目标文本并置 active', () => {
    const goal = extractGoalFromMessages([{ role: 'system', content: goalBlock }]);
    expect(goal).toEqual({ text: '把全部测试跑绿', status: 'active' });
  });

  it('无标记返回 null，非 system 消息忽略', () => {
    expect(extractGoalFromMessages([{ role: 'user', content: 'hi' }])).toBeNull();
    expect(extractGoalFromMessages([{ role: 'system', content: 'plain' }])).toBeNull();
  });

  it('stripGoalBlock 只移除标记段', () => {
    expect(stripGoalBlock(goalBlock)).toBe('base');
  });
});

describe('reducer ONBOARDING（首次引导：欢迎 → 配 key → 快速上手）', () => {
  const providers = [
    { id: 'deepseek', name: 'DeepSeek', masked: '(未配置)', configured: false, envSet: false, envVar: 'DEEPSEEK_API_KEY' },
    { id: 'qwen', name: 'qwen', masked: '(未配置)', configured: false, envSet: false, envVar: 'QWEN_API_KEY' },
  ];

  it('ONBOARDING_OPEN 打开欢迎步并关闭其他面板', () => {
    const next = reducer(baseState({ modelPanel: { models: [], selected: 0, effortDraft: {} } }), {
      type: 'ONBOARDING_OPEN',
      providers,
    });
    expect(next.onboarding).toEqual({ step: 'welcome', providers });
    expect(next.keysPanel).toBeNull();
    expect(next.modelPanel).toBeNull();
  });

  it('ONBOARDING_START 进入 keys 步并初始化 keysPanel（默认全局）', () => {
    const opened = reducer(baseState(), { type: 'ONBOARDING_OPEN', providers });
    const next = reducer(opened, { type: 'ONBOARDING_START' });
    expect(next.onboarding?.step).toBe('keys');
    expect(next.keysPanel).toMatchObject({
      providers,
      selected: 0,
      inputMode: false,
      scope: 'global',
    });
  });

  it('keys 步保存 key → 进入 tips 并记录成功信息', () => {
    const opened = reducer(baseState(), { type: 'ONBOARDING_OPEN', providers });
    const started = reducer(opened, { type: 'ONBOARDING_START' });
    const next = reducer(started, {
      type: 'KEYS_PANEL_SAVED',
      provider: 'deepseek',
      masked: '****abcd',
      notice: 'saved',
    });
    expect(next.onboarding?.step).toBe('tips');
    expect(next.onboarding?.saved).toEqual({ provider: 'deepseek', masked: '****abcd' });
    expect(next.keysPanel).toBeNull();
  });

  it('ONBOARDING_BACK 从 keys 步返回欢迎页并清 keysPanel', () => {
    const opened = reducer(baseState(), { type: 'ONBOARDING_OPEN', providers });
    const started = reducer(opened, { type: 'ONBOARDING_START' });
    const back = reducer(started, { type: 'ONBOARDING_BACK' });
    expect(back.onboarding?.step).toBe('welcome');
    expect(back.keysPanel).toBeNull();
  });

  it('ONBOARDING_SKIP / ONBOARDING_CLOSE 关闭引导', () => {
    const opened = reducer(baseState(), { type: 'ONBOARDING_OPEN', providers });
    expect(reducer(opened, { type: 'ONBOARDING_SKIP' }).onboarding).toBeNull();
    const started = reducer(opened, { type: 'ONBOARDING_START' });
    expect(reducer(started, { type: 'ONBOARDING_CLOSE' }).onboarding).toBeNull();
    expect(reducer(started, { type: 'ONBOARDING_CLOSE' }).keysPanel).toBeNull();
  });

  it('CLEAR_SESSION 清空引导状态', () => {
    const opened = reducer(baseState(), { type: 'ONBOARDING_OPEN', providers });
    expect(reducer(opened, { type: 'CLEAR_SESSION', language: 'en' }).onboarding).toBeNull();
  });
});

describe('reducer 任务结束清理 todo/plan（上次任务列表残留修复）', () => {
  it('COMPLETE 清理 todos 与 plan（非 plan 模式）', () => {
    setMode('auto');
    const next = reducer(baseState({
      todos: [{ content: 'a', status: 'pending' }],
      plan: [{ step: 'b', status: 'in_progress' }],
      activeTurn: 1,
    }), { type: 'TURN_FINISHED', turnId: 1, outcome: 'completed' });
    expect(next.todos).toEqual([]);
    expect(next.plan).toEqual([]);
  });

  it('ERROR 同样清理 todos 与 plan（非 plan 模式）', () => {
    setMode('auto');
    const next = reducer(baseState({
      todos: [{ content: 'a', status: 'pending' }],
      plan: [{ step: 'b', status: 'in_progress' }],
      activeTurn: 1,
    }), { type: 'TURN_FINISHED', turnId: 1, outcome: 'failed', error: 'boom' });
    expect(next.todos).toEqual([]);
    expect(next.plan).toEqual([]);
  });

  it('plan 模式保留 todos 与 plan（跨轮产物）', () => {
    setMode('plan');
    try {
      const next = reducer(baseState({
        todos: [{ content: 'a', status: 'pending' }],
        plan: [{ step: 'b', status: 'in_progress' }],
        activeTurn: 1,
      }), { type: 'TURN_FINISHED', turnId: 1, outcome: 'completed' });
      expect(next.todos).toHaveLength(1);
      expect(next.plan).toHaveLength(1);
    } finally {
      setMode('auto');
    }
  });
});

describe('reducer SET_NOTICE（/clear 确认提示：紧贴输入框，提交清除）', () => {
  it('SET_NOTICE 设置提示，CLEAR_CONTEXT 清空', () => {
    const set = reducer(baseState(), { type: 'SET_NOTICE', text: 'Context cleared — new session, ready for input' });
    expect(set.notice).toBe('Context cleared — new session, ready for input');
    const cleared = reducer(set, { type: 'CLEAR_CONTEXT' });
    expect(cleared.notice).toBeNull();
  });

  it('SUBMIT_INPUT 清除提示（进入新一轮对话）', () => {
    const next = reducer(baseState({ notice: 'Context cleared — new session, ready for input' }), {
      type: 'SUBMIT_INPUT',
      input: '新问题',
    });
    expect(next.notice).toBeNull();
  });
});

describe('reducer SET_MODEL（实际生效模型与状态行显示同步）', () => {
  it('SET_MODEL 更新 model 字段，CLEAR_CONTEXT 不影响', () => {
    const next = reducer(baseState(), { type: 'SET_MODEL', model: 'deepseek-v4-pro' });
    expect(next.model).toBe('deepseek-v4-pro');
    const cleared = reducer(next, { type: 'CLEAR_CONTEXT' });
    expect(cleared.model).toBe('deepseek-v4-pro');
  });
});

it('commits the final assistant line before tool history', () => {
  let state = reducer(baseState({ phase: 'streaming' }), { type: 'TOKEN', token: 'Text before the tool' });
  state = reducer(state, { type: 'TOOL_START', id: 'read-1', name: 'read', detail: 'README.md' });
  state = reducer(state, { type: 'TOOL_DONE', id: 'read-1', name: 'read', detail: 'README.md' });
  expect(state.streamingTail).toBe('');
  expect(state.history.map(item => item.role)).toEqual(['assistant', 'tool-step']);
  expect(state.history[0]?.content).toBe('Text before the tool');
});

describe('live grouped tool rows', () => {
  it('replaces the completed read target until one final group enters scrollback', () => {
    let state = baseState();
    for (const [index, detail] of ['proxy_resilience.rs', 'integration.rs', 'body_limit.rs', 'metrics.rs'].entries()) {
      const id = String(index);
      state = reducer(state, { type: 'TOOL_START', id, name: 'read', detail, grouped: true });
      expect(state.toolStatuses).toHaveLength(1);
      expect(state.toolStatuses[0]).toMatchObject({ detail, state: 'running' });
      state = reducer(state, { type: 'TOOL_DONE', id, name: 'read', detail, recordHistory: false });
      expect(state.history).toHaveLength(0);
      expect(state.toolStatuses[0]).toMatchObject({ detail, state: 'done', grouped: true });
    }
    state = reducer(state, {
      type: 'TOOL_GROUP_RESULT', id: 'reads', name: 'read', detail: 'metrics.rs',
      outcome: 'done', durationMs: 400, runs: 4, content: 'read metrics.rs: lines 1-30 of 205',
    });
    expect(state.toolStatuses).toHaveLength(0);
    expect(state.history).toHaveLength(2);
    expect(state.history[0]?.toolStep).toMatchObject({ name: 'read', detail: 'metrics.rs', runs: 4 });
    expect(state.history[1]?.content).toContain('metrics.rs');
  });
});

describe('restored shell lifecycle evidence', () => {
  it('retains commit hashes and each repeated test outcome', () => {
    const messages: import('@shenlan/core').Message[] = [];
    for (const [id, command, content] of [
      ['commit', 'git commit -m fix', 'Scan passed\n[main f3714bc] test: cover try_files'],
      ['test1', 'cargo test', 'Compiling\ntest result: FAILED. 4 passed; 1 failed'],
      ['test2', 'cargo test', 'Compiling\ntest result: ok. 5 passed; 0 failed'],
    ]) {
      messages.push({ role: 'assistant', content: null, tool_calls: [
        { id, type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command }) } },
      ] }, { role: 'tool', tool_call_id: id, content });
    }
    const history = messagesToHistory(messages);
    const text = history.map(item => item.content).join('\n');
    expect(text).toContain('[main f3714bc]');
    expect(text).toContain('cargo test failed');
    expect(text).toContain('test result: ok. 5 passed; 0 failed');
    expect(history.some(item => item.toolError)).toBe(true);
  });
});

describe('interactive message queue', () => {
  const submit = (state: AppState, input: string) => reducer(state, { type: 'SUBMIT_INPUT', input });
  const drain = (state: AppState) => reducer(state, { type: 'START_QUEUED' });
  const finish = (state: AppState, outcome: 'completed' | 'failed' | 'cancelled') =>
    reducer(state, { type: 'TURN_FINISHED', turnId: state.activeTurn!, outcome });
  const userMessages = (state: AppState) => state.messages.filter(m => m.role === 'user').map(m => m.content);

  it('starts each submitted message once in order, including submissions before the next render', () => {
    let state = ['one', 'two', 'three'].reduce(submit, baseState({ inputValue: 'one' }));
    expect(userMessages(state)).toEqual(['one']);
    expect(state.history.map(item => item.content)).toEqual(['one']);
    expect(state.inputValue).toBe('');
    expect(state.submitSeq).toBe(1);
    expect(state.queue).toEqual(['two', 'three']);
    expect(drain(state)).toBe(state);

    state.messages.push({ role: 'assistant', content: 'complete answer' });
    state = submit(finish(state, 'completed'), 'four');
    expect(state.queue).toEqual(['two', 'three', 'four']);
    state = reducer(state, { type: 'SET_INPUT', value: 'draft\nsecond line' });
    for (const [index, input] of ['two', 'three', 'four'].entries()) {
      state = drain(state);
      expect(userMessages(state).at(-1)).toBe(input);
      expect(state.submitSeq).toBe(index + 2);
      expect(state.inputValue).toBe('draft\nsecond line');
      expect(drain(state)).toBe(state);
      state = finish(state, 'completed');
    }
    expect(userMessages(state)).toEqual(['one', 'two', 'three', 'four']);
    expect(state.messages[1]?.content).toBe('complete answer');
    expect(state.queue).toEqual([]);
  });

  it.each(['failed', 'cancelled'] as const)('pauses after %s and lets a recovery message run ahead', (outcome) => {
    const initial = baseState({ goal: { text: 'goal', status: 'active' } });
    const paused = finish(submit(submit(initial, 'one'), 'later'), outcome);
    expect(paused.goal?.status).toBe('paused');
    expect(paused.queuePaused).toBe(true);
    expect(drain(paused)).toBe(paused);
    const recovery = submit(paused, 'recovery');
    expect(userMessages(recovery)).toEqual(['one', 'recovery']);
    expect(recovery.queue).toEqual(['later']);
    expect(reducer(recovery, { type: 'QUEUE_RESUME', language: 'en' }).queuePaused).toBe(true);

    const idle = finish(recovery, 'completed');
    expect(drain(idle)).toBe(idle);
    const resumed = drain(reducer(idle, { type: 'QUEUE_RESUME', language: 'en' }));
    expect(userMessages(resumed)).toEqual(['one', 'recovery', 'later']);
  });

  it('keeps its turn active when a permission prompt closes and waits for management panels', () => {
    let state = submit(submit(baseState(), 'one'), 'two');
    state = reducer(state, { type: 'CONFIRM_RESULT', result: 'allow' });
    expect(state.phase).toBe('idle');
    expect(state.activeTurn).toBe(1);
    expect(drain(state)).toBe(state);
    state = reducer(state, { type: 'SKILLS_PANEL_OPEN', skills: [] });
    state = finish(state, 'completed');
    expect(drain(state)).toBe(state);
    state = reducer(state, { type: 'SKILLS_PANEL_CLOSE' });
    expect(userMessages(drain(state))).toEqual(['one', 'two']);
  });

  it('blocks dispatch during compression and rejects a completion from before clear', () => {
    const compacting = reducer(baseState(), { type: 'COMPACT_START', focus: 'focus' });
    const queued = submit(compacting, 'after compression');
    expect(queued.queue).toEqual(['after compression']);
    expect(userMessages(queued)).toEqual([]);
    expect(drain(queued)).toBe(queued);
    const compacted = reducer(queued, { type: 'COMPACT_FINISHED', request: compacting.compactRequest!, content: 'Compacted' });
    expect(userMessages(drain(compacted))).toEqual(['after compression']);

    const oldTurn = submit(submit(baseState(), 'old'), 'old queue');
    const cleared = reducer(oldTurn, { type: 'CLEAR_SESSION', language: 'en' });
    expect(cleared.queue).toEqual([]);
    expect(cleared.messages).toEqual([]);
    const fresh = submit(cleared, 'new');
    expect(reducer(fresh, { type: 'TURN_FINISHED', turnId: oldTurn.activeTurn!, outcome: 'failed' })).toBe(fresh);
    expect(reducer(fresh, { type: 'TURN_EVENT', turnId: oldTurn.activeTurn!, event: { type: 'TOKEN', token: 'old' } })).toBe(fresh);
  });

  it('lists and clears waiting messages without changing the running turn', () => {
    const state = submit(submit(submit(baseState(), 'running'), 'first waiting'), 'second waiting');
    const listed = reducer(state, { type: 'QUEUE_SHOW', language: 'en' });
    expect(listed.history.at(-1)?.content).toContain('1. first waiting\n  2. second waiting');
    const cleared = reducer(listed, { type: 'QUEUE_CLEAR', language: 'en' });
    expect(cleared.queue).toEqual([]);
    expect(cleared.activeTurn).toBe(state.activeTurn);
    expect(userMessages(cleared)).toEqual(['running']);
  });

  it('clears unsent work during plan handoff without finishing the implementation turn', () => {
    const state = submit(submit(baseState(), 'plan request'), 'queued');
    const handoff = reducer(state, { type: 'TURN_EVENT', turnId: state.activeTurn!, event: { type: 'PLAN_CONTEXT_CLEARED' } });
    expect(handoff.queue).toEqual([]);
    expect(handoff.history).toEqual([]);
    expect(handoff.activeTurn).toBe(state.activeTurn);
  });

  it('keeps explicit goal commands from overtaking an active or ready queued turn', () => {
    const active = submit(submit(baseState({ goal: { text: 'old', status: 'paused' } }), 'one'), 'two');
    const ready = finish(active, 'completed');
    for (const state of [active, ready]) {
      expect(reducer(state, { type: 'GOAL_RESUME' }).goal?.status).toBe('paused');
      expect(reducer(state, { type: 'GOAL_SET', text: 'new' }).goal?.text).toBe('old');
    }
    expect(reducer(active, { type: 'GOAL_SET', text: 'new', language: 'en' }).history.at(-1)?.content).toContain('Wait for the active task');
    expect(reducer(active, { type: 'GOAL_SET', text: 'new', language: 'zh-CN' }).history.at(-1)?.content).toContain('当前任务或队列运行中');
    expect(reducer(active, { type: 'COMPACT_START', language: 'en' }).history.at(-1)?.content).toContain('Agent is running');
    expect(reducer(active, { type: 'COMPACT_START', language: 'zh-CN' }).history.at(-1)?.content).toContain('Agent 运行中');
  });

  it('immediately sends a draft or queued item on SEND_NOW while idle and paused', () => {
    const paused = finish(submit(submit(baseState(), 'first'), 'queued'), 'cancelled');
    expect(paused.queuePaused).toBe(true);
    expect(paused.activeTurn).toBeNull();

    // Draft takes priority and keeps the earlier paused queue paused.
    const urgent = reducer(paused, { type: 'SEND_NOW', input: 'urgent draft' });
    expect(userMessages(urgent)).toEqual(['first', 'urgent draft']);
    expect(urgent.queue).toEqual(['queued']);
    expect(urgent.queuePaused).toBe(true);
    expect(urgent.activeTurn).toBe(2);

    // Empty input on idle paused queue acts like resume-and-send immediately.
    const urgentDone = finish(urgent, 'completed');
    expect(urgentDone.queuePaused).toBe(true);
    const resumed = reducer(urgentDone, { type: 'SEND_NOW' });
    expect(userMessages(resumed)).toEqual(['first', 'urgent draft', 'queued']);
    expect(resumed.queue).toEqual([]);
    expect(resumed.queuePaused).toBe(false);
    expect(resumed.activeTurn).toBe(3);
  });

  it('interrupts an active turn on SEND_NOW and starts the next item after cancellation settles', () => {
    const active = submit(submit(baseState({ goal: { text: 'goal', status: 'active' } }), 'running'), 'waiting');
    const interrupting = reducer(active, { type: 'SEND_NOW', input: 'urgent', liveInputs: ['live'] });
    expect(interrupting.turnStopping).toBe(true);
    expect(interrupting.sendNowPending).toBe(true);
    expect(interrupting.queue).toEqual(['urgent', 'waiting', 'live']);
    expect(interrupting.inputValue).toBe('');

    const finished = reducer(interrupting, {
      type: 'TURN_FINISHED',
      turnId: active.activeTurn!,
      outcome: 'cancelled',
      error: 'Interrupted',
    });
    expect(finished.activeTurn).toBeNull();
    expect(finished.queuePaused).toBe(false);
    expect(finished.sendNowPending).toBe(false);
    expect(finished.error).toBeNull();
    expect(finished.goal?.status).toBe('active');

    const started = drain(finished);
    expect(userMessages(started)).toEqual(['running', 'urgent']);
    expect(started.queue).toEqual(['waiting', 'live']);
  });

  it('lets an explicit STOP_TURN cancel a pending SEND_NOW before TURN_FINISHED arrives', () => {
    const active = submit(submit(baseState(), 'running'), 'waiting');
    const interrupting = reducer(active, { type: 'SEND_NOW' });
    const stopped = reducer(interrupting, { type: 'STOP_TURN' });
    expect(stopped.sendNowPending).toBe(false);

    const finished = reducer(stopped, {
      type: 'TURN_FINISHED',
      turnId: active.activeTurn!,
      outcome: 'cancelled',
      error: 'Interrupted',
    });
    expect(finished.queuePaused).toBe(true);
    expect(finished.error).toBe('Interrupted');
    expect(drain(finished)).toBe(finished);
  });
});
