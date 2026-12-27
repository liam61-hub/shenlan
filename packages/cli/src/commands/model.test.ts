/**
 * /model 命令与有效模型查询测试
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import chalk from 'chalk';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRawConfig, globalConfigPath, loadConfig, MODEL_CATALOG } from '@shenlan/core';
import type { ShenlanConfig } from '@shenlan/core';
import {
  modelCommand,
  getModel,
  buildModelOptions,
  initialModelSelection,
  filterLiveModels,
  isExcludedLiveModel,
  refreshLiveModels,
  getCachedLiveModels,
  clearLiveModelCache,
} from './model.js';
import {
  getEffectiveModel,
  enableAuto,
  setPolicy,
  resetSessionSticky,
  routeModelSticky,
  lockModel,
  initRoutingFromConfig,
  getPolicy,
  getLockedModel,
} from '../router.js';

// vitest 非 TTY：chalk.level=0 无色，输出可精确匹配
chalk.level = 0;

describe('getEffectiveModel — 实际生效模型（会话粘性优先，与 repl 调用一致）', () => {
  beforeEach(() => {
    enableAuto();
    setPolicy('auto');
    resetSessionSticky();
  });

  it('无粘性时返回默认模型', () => {
    expect(getEffectiveModel()).toBe('deepseek-v4-flash');
  });

  it('会话粘性路由结果优先', async () => {
    await routeModelSticky('权益卡逻辑介绍一下');
    expect(getEffectiveModel()).toBe('deepseek-v4-pro');
  });

  it('手动锁定模型后返回锁定值', () => {
    lockModel('deepseek-v4-pro');
    expect(getEffectiveModel()).toBe('deepseek-v4-pro');
  });
});

describe('modelCommand 无参输出', () => {
  beforeEach(() => {
    enableAuto();
    setPolicy('auto');
    resetSessionSticky();
  });

  it('auto 态：model: <生效模型> (auto · 策略)', () => {
    expect(modelCommand('')).toBe('model: deepseek-v4-flash (auto · auto)');
  });

  it('quality-first 策略展示对应策略', () => {
    setPolicy('quality-first');
    expect(modelCommand('')).toBe('model: deepseek-v4-flash (auto · quality-first)');
  });

  it('锁定态：model: <name> (locked)', () => {
    lockModel('deepseek-v4-pro');
    expect(modelCommand('')).toBe('model: deepseek-v4-pro (locked)');
  });

  it('带参会话粘性时展示实际路由模型', async () => {
    await routeModelSticky('帮我分析一下这个项目的架构');
    expect(modelCommand('')).toBe('model: deepseek-v4-pro (auto · auto)');
  });
});

describe('/model 持久化与启动恢复', () => {
  let tmp: string;
  const realConfigDir = process.env.SHENLAN_CONFIG_DIR;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'shenlan-model-'));
    process.env.SHENLAN_CONFIG_DIR = tmp;
    enableAuto();
    setPolicy('auto');
    resetSessionSticky();
  });

  afterEach(() => {
    if (realConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
    else process.env.SHENLAN_CONFIG_DIR = realConfigDir;
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('/model <name> 锁定并落盘 routing.manual', () => {
    modelCommand('qwen-plus');
    expect(readRawConfig(globalConfigPath())?.routing).toEqual({
      policy: 'manual',
      lockedModel: 'qwen-plus',
    });
  });

  it('/model auto 写回自动策略并清空锁定（lockedModel: null）', () => {
    modelCommand('qwen-plus');
    modelCommand('auto');
    expect(readRawConfig(globalConfigPath())?.routing).toEqual({
      policy: 'auto',
      lockedModel: null,
    });
  });

  it('/model cost-first 兼容别名映射为 auto，quality-first 保持对应策略', () => {
    modelCommand('quality-first');
    expect(readRawConfig(globalConfigPath())?.routing).toEqual({
      policy: 'quality-first',
      lockedModel: null,
    });
    modelCommand('cost-first');
    expect(readRawConfig(globalConfigPath())?.routing).toEqual({
      policy: 'auto',
      lockedModel: null,
    });
  });

  it('initRoutingFromConfig 重启恢复手动锁定', () => {
    modelCommand('qwen-plus');
    // 模拟重启：内存态全部重置后从配置恢复
    enableAuto();
    setPolicy('auto');
    resetSessionSticky();
    // 用临时 cwd 隔离：避免仓库 .shenlan/config.json 的 project 配置干扰
    const config = loadConfig(join(tmp, 'proj'));
    initRoutingFromConfig(config);
    expect(getPolicy()).toBe('manual');
    expect(getLockedModel()).toBe('qwen-plus');
    expect(getModel()).toBe('qwen-plus');
  });

  it('initRoutingFromConfig 无 routing 时让配置 model.model 生效（顺带修复既有割裂）', () => {
    writeFileSync(join(tmp, 'config.json'), JSON.stringify({
      model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-pro', maxTokens: 8192 },
      permissions: { mode: 'auto', allow: ['read'], deny: [] },
      skills: [],
      mcpServers: [],
    }));
    const config = loadConfig(join(tmp, 'proj'));
    initRoutingFromConfig(config);
    expect(getPolicy()).toBe('auto');
    expect(getLockedModel()).toBeNull();
    expect(getModel()).toBe('deepseek-v4-pro');
  });
});

describe('buildModelOptions — /model 面板选项构建', () => {
  let tmp: string;
  const realConfigDir = process.env.SHENLAN_CONFIG_DIR;
  // 本机/CI 环境可能预置 provider key 环境变量，干扰 available（hasProviderKey）
  // 判定——用例内一律隔离
  const realDeepseekKey = process.env.DEEPSEEK_API_KEY;
  const realQwenKey = process.env.QWEN_API_KEY;
  const realBailianKey = process.env.BAILIAN_API_KEY;
  const realOpenaiKey = process.env.OPENAI_API_KEY;
  const realGptKey = process.env.GPT_API_KEY;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'shenlan-model-panel-'));
    process.env.SHENLAN_CONFIG_DIR = tmp;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.QWEN_API_KEY;
    delete process.env.BAILIAN_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GPT_API_KEY;
    enableAuto();
    setPolicy('auto');
    resetSessionSticky();
  });

  afterEach(() => {
    if (realConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
    else process.env.SHENLAN_CONFIG_DIR = realConfigDir;
    if (realDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = realDeepseekKey;
    if (realQwenKey === undefined) delete process.env.QWEN_API_KEY;
    else process.env.QWEN_API_KEY = realQwenKey;
    if (realBailianKey === undefined) delete process.env.BAILIAN_API_KEY;
    else process.env.BAILIAN_API_KEY = realBailianKey;
    if (realOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = realOpenaiKey;
    if (realGptKey === undefined) delete process.env.GPT_API_KEY;
    else process.env.GPT_API_KEY = realGptKey;
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const qwenConfig: ShenlanConfig = {
    model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
    providerKeys: { qwen: 'sk-qwen' },
    permissions: { mode: 'auto', allow: ['read'], deny: [] },
    skills: [],
    mcpServers: [],
  };

  it('置顶 Default（自动路由）项，自动路由态下为 current', () => {
    const opts = buildModelOptions(qwenConfig);
    expect(opts[0]).toMatchObject({
      kind: 'auto',
      model: 'Default',
      available: true,
      current: true,
    });
    expect(opts[0].tag).toContain('automatic');
  });

  it('只列出已配置 key 的 provider 模型，仍按目录顺序排列', () => {
    const opts = buildModelOptions(qwenConfig);
    const models = opts.filter(o => o.kind === 'model');
    expect(models[0]!.model).toBe('qwen-turbo');
    expect(models.every(model => model.provider === 'qwen' && model.available)).toBe(true);
    const qwen = models.find(m => m.model === 'qwen3.8-max')!;
    expect(qwen.available).toBe(true);
    expect(qwen.provider).toBe('qwen');
  });

  it('没有任何 provider key 时只保留 Default', () => {
    const opts = buildModelOptions({ ...qwenConfig, providerKeys: {} });
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({ kind: 'auto', model: 'Default', available: true });
  });

  it('OpenAI key 显示七款内置模型，缺 key 时隐藏 OpenAI 目录与缓存发现项', () => {
    const openaiIds = [
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
      'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
    ];
    const withoutKey = buildModelOptions({
      ...qwenConfig,
      providerModels: { openai: ['gpt-6.2-sol', 'custom-openai', 'custom-openai'] },
    });
    expect(withoutKey.filter(model => model.provider === 'openai')).toHaveLength(0);

    const withKey = buildModelOptions({
      ...qwenConfig,
      providerKeys: { qwen: 'sk-qwen', openai: 'sk-openai' },
      providerModels: { openai: ['gpt-6.2-sol', 'custom-openai', 'custom-openai'] },
    });
    expect(withKey.filter(model => model.provider === 'openai').map(model => model.model))
      .toEqual([...openaiIds, 'custom-openai']);
  });

  it('手动锁定后 ✔ 只在锁定行，Default 项不再 current', () => {
    lockModel('qwen3.8-max');
    resetSessionSticky();
    const opts = buildModelOptions(qwenConfig);
    expect(opts[0]!.current).toBe(false);
    const qwen = opts.find(m => m.kind === 'model' && m.model === 'qwen3.8-max')!;
    expect(qwen.current).toBe(true);
  });

  it('model 面板不展示价格数据', () => {
    const opts = buildModelOptions({ ...qwenConfig, providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' } });
    const flash = opts.find(m => m.model === 'deepseek-v4-flash')!;
    expect(flash.priceText).toBe('');
    const qwenMax = opts.find(m => m.model === 'qwen3.8-max')!;
    expect(qwenMax.priceText).toBe('');
    expect(flash.tag.length).toBeGreaterThan(0);
  });

  it('无 provider key 的手动锁定模型不进入面板', () => {
    lockModel('custom-model');
    resetSessionSticky();
    const opts = buildModelOptions(qwenConfig);
    expect(opts.some(m => m.model === 'custom-model')).toBe(false);
  });

  it('手动锁定目录外模型时，只有 provider key 存在才显示当前项', () => {
    lockModel('custom-model');
    resetSessionSticky();
    const opts = buildModelOptions({ ...qwenConfig, providerKeys: { qwen: 'sk-qwen', custom: 'sk-custom' } });
    const custom = opts.find(m => m.model === 'custom-model')!;
    expect(custom).toMatchObject({
      kind: 'model',
      available: true,
      current: true,
    });
  });

  it('initialModelSelection：当前项优先，其次首个可用项，兜底 0', () => {
    const base = {
      provider: 'x', group: 'x', contextWindow: 1, tag: '', priceText: '',
    };
    const noCurrent = [
      { kind: 'model' as const, model: 'a', available: false, current: false, ...base },
      { kind: 'model' as const, model: 'b', available: true, current: false, ...base },
    ];
    expect(initialModelSelection(noCurrent)).toBe(1);
    const withCurrent = noCurrent.map(m => m.model === 'b' ? { ...m, current: true } : m);
    expect(initialModelSelection(withCurrent)).toBe(1);
    const allUnavailable = noCurrent.map(m => ({ ...m, available: false }));
    expect(initialModelSelection(allUnavailable)).toBe(0);
  });

  it('分组标签：纯粹模型原厂优先，百炼等聚合平台往后排（auto → DeepSeek → OpenAI → Bailian）', () => {
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { deepseek: 'sk-ds', bailian: 'sk-bailian', qwen: 'sk-qwen', openai: 'sk-openai' },
    });
    expect(opts[0]!.group).toBe('Automatic routing');
    const ds = opts.find(m => m.model === 'deepseek-v4-pro')!;
    expect(ds.group).toBe('DeepSeek (official API)');
    const bailian = opts.find(m => m.model === 'deepseek-v4-pro-0813')!;
    expect(bailian.group).toBe('Bailian DashScope');
    const qwen = opts.find(m => m.model === 'qwen3.8-max')!;
    expect(qwen.group).toBe('Bailian DashScope');
    const openai = opts.find(m => m.model === 'gpt-6.2-astra')!;
    expect(openai.group).toBe('OpenAI (official API)');
    // 同组连续：相邻两项 group 变化次数 = 组数 - 1（auto / DeepSeek official / OpenAI / Bailian）
    const groupChanges = opts.slice(1).filter((o, i) => o.group !== opts[i]!.group).length;
    expect(groupChanges).toBe(3);
    // 组顺序：auto → DeepSeek official → OpenAI official → Bailian DashScope
    const firstIdx = (g: string) => opts.findIndex(o => o.group === g);
    expect(firstIdx('Automatic routing')).toBeLessThan(firstIdx('DeepSeek (official API)')!);
    expect(firstIdx('DeepSeek (official API)')!).toBeLessThan(firstIdx('OpenAI (official API)')!);
    expect(firstIdx('OpenAI (official API)')!).toBeLessThan(firstIdx('Bailian DashScope')!);
  });

  it('configured zh-CN localizes generated labels while preserving model IDs', () => {
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' },
      language: 'zh-CN',
    });
    expect(opts[0]!.group).toBe('自动路由');
    expect(opts[0]!.tag).toContain('自动路由');
    expect(opts.find((option) => option.model === 'deepseek-v4-flash')!.model).toBe('deepseek-v4-flash');
  });

  it('锁定自定义模型归入 provider 首字母大写组', () => {
    lockModel('custom-model');
    resetSessionSticky();
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { qwen: 'sk-qwen', custom: 'sk-custom' },
    });
    const custom = opts.find(m => m.model === 'custom-model')!;
    expect(custom.group).toBe('Custom');
  });

  it('动态发现的目录外模型进入厂商分组但只标记为手动使用', () => {
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { ...qwenConfig.providerKeys, zhipu: 'sk-zhipu' },
      providerModels: { zhipu: ['glm-new-runtime'] },
    });
    const dynamic = opts.find((m) => m.model === 'glm-new-runtime')!;
    expect(dynamic).toMatchObject({
      provider: 'zhipu',
      group: 'Zhipu',
      available: true,
      contextWindow: 0,
      tag: 'discovered · manual only',
    });
  });

  it('缓存发现模型按 provider key 过滤，并去掉目录模型和重复 ID', () => {
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { qwen: 'sk-qwen', zhipu: 'sk-zhipu' },
      providerModels: { zhipu: ['glm-new-runtime', 'glm-new-runtime', 'glm-second'] },
    });
    expect(opts.filter(option => option.provider === 'zhipu').map(option => option.model))
      .toEqual(['glm-new-runtime', 'glm-second']);
  });

  it('联网成功（方案 C）：以接口实际返回的可用模型为准，目录仅补全能力元信息并排除 chat/非对话模型', () => {
    const cfg: ShenlanConfig = {
      ...qwenConfig,
      providerKeys: { deepseek: 'sk-ds', openai: 'sk-openai' },
    };
    const opts = buildModelOptions(cfg, 'en', {
      deepseek: ['deepseek-chat', 'deepseek-v4-flash', 'deepseek-reasoner-next'],
      openai: ['gpt-6.2-sol', 'gpt-5-chat-latest', 'chatgpt-4o-latest', 'text-embedding-3-large', 'gpt-image-1', 'gpt-6.3-codex'],
    });
    const ds = opts.filter(o => o.provider === 'deepseek');
    expect(ds.map(o => o.model)).toEqual(['deepseek-v4-flash', 'deepseek-reasoner-next']);
    // 目录模型保留上下文窗口与 effort 元信息，未返回的其他目录模型（如 deepseek-v4-pro）不再显示
    expect(ds[0]!.contextWindow).toBe(1_000_000);
    expect(ds[0]!.effortLevels).toEqual(['none', 'low', 'high', 'max']);
    expect(ds[1]!.tag).toBe('discovered · manual only');

    const oa = opts.filter(o => o.provider === 'openai');
    expect(oa.map(o => o.model)).toEqual(['gpt-6.2-sol', 'gpt-6.3-codex']);
    expect(oa[0]!.contextWindow).toBe(1_050_000);
  });

  it('联网列表过滤后为空时，回退到内置目录与缓存模型而不清空可选列表', () => {
    const opts = buildModelOptions(
      { ...qwenConfig, providerKeys: { deepseek: 'sk-ds' } },
      'en',
      { deepseek: ['deepseek-chat', 'text-embedding-3-small'] },
    );
    expect(opts.filter(o => o.provider === 'deepseek').map(o => o.model))
      .toEqual(['deepseek-v4-flash', 'deepseek-v4-pro']);
  });

  it('providerModelAllow 白名单：联网列表按名单裁剪，未返回的名单模型也补上', () => {
    const opts = buildModelOptions(
      {
        ...qwenConfig,
        providerKeys: { qwen: 'sk-qwen', bailian: 'sk-bl' },
        providerBaseUrls: { bailian: 'https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode' },
        providerModelAllow: { bailian: ['qwen3.8-max', 'qwen-plus', 'MiniMax/MiniMax-M4'] },
      },
      'en',
      {
        bailian: ['qwen3.8-max', 'qwen-plus', 'glm-5.4', 'MiniMax/MiniMax-M4'],
        qwen: ['qwen-turbo', 'qwen-max'],
      },
    );
    const bailian = opts.filter(o => o.provider === 'bailian').map(o => o.model);
    expect(bailian).toEqual(['qwen3.8-max', 'qwen-plus', 'MiniMax/MiniMax-M4']);
    // 名单只影响 bailian，qwen 组照旧全量显示
    expect(opts.filter(o => o.provider === 'qwen').map(o => o.model)).toEqual(['qwen-turbo', 'qwen-max']);
  });

  it('providerModelAllow 支持逗号分隔字符串，且离线回退列表同样被裁剪', () => {
    const opts = buildModelOptions({
      ...qwenConfig,
      providerKeys: { qwen: 'sk-qwen' },
      providerModels: { qwen: ['qwen-turbo', 'qwen3.8-max', 'qwen-deep-research'] },
      providerModelAllow: { qwen: 'qwen3.8-max, qwen-deep-research, not-yet-seen' },
    });
    expect(opts.filter(o => o.provider === 'qwen').map(o => o.model))
      .toEqual(['qwen3.8-max', 'qwen-deep-research', 'not-yet-seen']);
  });

  it('手动锁定模型不在联网列表时，增量项落在自己的分组内（不产生第二个同名组标题）', () => {
    setPolicy('manual');
    lockModel('deepseek-v4-flash');
    try {
      const opts = buildModelOptions(
        {
          ...qwenConfig,
          providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' },
          providerModels: { deepseek: ['deepseek-flash', 'deepseek-v4-pro'] },
        },
        'en',
        { deepseek: ['deepseek-flash', 'deepseek-v4-pro'], qwen: ['qwen-plus'] },
      );
      const models = opts.filter(o => o.kind === 'model');
      // 每个分组只出现一段（React 组标题 key 按 label 生成，重复即告警）
      const runs = models.map(m => m.group).filter((g, i, arr) => i === 0 || g !== arr[i - 1]);
      expect(new Set(runs).size).toBe(runs.length);
      // 锁定项紧跟在 deepseek 组内，而不是追加到列表末尾
      const dsIdx = opts
        .map((o, i) => ({ o, i }))
        .filter(x => x.o.kind === 'model' && x.o.provider === 'deepseek')
        .map(x => x.i);
      expect(dsIdx.length).toBeGreaterThan(1);
      expect(dsIdx[dsIdx.length - 1]! - dsIdx[0]!).toBe(dsIdx.length - 1);
      expect(opts.find(o => o.model === 'deepseek-v4-flash')?.current).toBe(true);
    } finally {
      enableAuto();
      setPolicy('auto');
    }
  });

  it('纯原厂与百炼同时提供同名模型时，纯原厂排在前面并优先保留纯原厂项', () => {
    const opts = buildModelOptions(
      {
        ...qwenConfig,
        providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen', anthropic: 'sk-ant', custom: 'sk-custom' },
      },
      'en',
      {
        deepseek: ['deepseek-v4-pro'],
        anthropic: ['claude-sonnet-4-6'],
        qwen: ['deepseek-v4-pro', 'qwen3.8-max'],
        custom: ['my-gateway-model'],
      },
    );
    const groups = opts.filter(o => o.kind === 'model').map(o => o.group);
    expect(groups).toEqual([
      'DeepSeek (official API)',
      'Anthropic (Claude)',
      'Bailian DashScope',
      'Custom',
    ]);
    const pro = opts.find(o => o.model === 'deepseek-v4-pro')!;
    expect(pro.provider).toBe('deepseek');
  });
});

describe('联网模型过滤与实时刷新（refreshLiveModels）', () => {
  let tmp: string;
  const realConfigDir = process.env.SHENLAN_CONFIG_DIR;
  const envKeys = [
    'DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'BAILIAN_API_KEY', 'OPENAI_API_KEY',
    'GPT_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
    'DOUBAO_API_KEY', 'ZHIPU_API_KEY', 'KIMI_API_KEY', 'SHENLAN_API_KEY',
  ];
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'shenlan-live-models-'));
    process.env.SHENLAN_CONFIG_DIR = tmp;
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    clearLiveModelCache();
  });

  afterEach(() => {
    clearLiveModelCache();
    if (realConfigDir === undefined) delete process.env.SHENLAN_CONFIG_DIR;
    else process.env.SHENLAN_CONFIG_DIR = realConfigDir;
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('filterLiveModels 排除 chat 模型与非对话辅助模型，且不误杀任何内置目录模型', () => {
    for (const entry of MODEL_CATALOG) {
      expect(isExcludedLiveModel(entry.model)).toBe(false);
    }
    expect(filterLiveModels([
      'deepseek-chat',
      'deepseek-v4-flash',
      'gpt-5-chat-latest',
      'chatgpt-4o-latest',
      'qwen-plus-chat',
      'glm-4-chat',
      'text-embedding-3-large',
      'whisper-1',
      'tts-1-hd',
      'dall-e-3',
      'gpt-image-1',
      'gpt-4o-realtime-preview',
      'omni-moderation-latest',
      'bge-reranker-large',
      'claude-sonnet-4-6',
      'gemini-2.5-pro',
      'deepseek-v4-flash',
    ])).toEqual(['deepseek-v4-flash', 'claude-sonnet-4-6', 'gemini-2.5-pro']);
  });

  it('refreshLiveModels 并行探测已配置 key 的提供商、落盘过滤后的缓存，并在 TTL 内复用', async () => {
    const cfg: ShenlanConfig = {
      model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
      providerKeys: { deepseek: 'sk-ds', openai: 'sk-openai' },
      permissions: { mode: 'auto', allow: ['read'], deny: [] },
      skills: [],
      mcpServers: [],
    };
    const probe = vi.fn(async (def: { id: string }) => {
      if (def.id === 'deepseek') {
        return { ok: true, status: 200, models: ['deepseek-chat', 'deepseek-v4-flash', 'deepseek-v4-next'] };
      }
      return { ok: false, error: 'network offline' };
    });

    const t0 = 1_000_000;
    const first = await refreshLiveModels(cfg, { probe, now: t0 });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(first.fromCache).toBe(false);
    expect(first.succeeded).toEqual(['deepseek']);
    expect(first.failed).toEqual([{ provider: 'openai', reason: 'network offline' }]);
    expect(first.liveModels).toEqual({ deepseek: ['deepseek-v4-flash', 'deepseek-v4-next'] });
    expect(cfg.providerModels?.deepseek).toEqual(['deepseek-v4-flash', 'deepseek-v4-next']);
    expect(readRawConfig(globalConfigPath())?.providerModels).toEqual({
      deepseek: ['deepseek-v4-flash', 'deepseek-v4-next'],
    });

    // TTL 内再次查询：成功的 deepseek 复用缓存，失败的 openai 仍会尝试重试
    const cachedSnap = getCachedLiveModels(cfg, t0 + 10_000);
    expect(cachedSnap.liveModels).toEqual({ deepseek: ['deepseek-v4-flash', 'deepseek-v4-next'] });
    expect(cachedSnap.needsRefresh).toBe(true);

    // 仅配置 deepseek 时，TTL 内不再发网络请求；force: true 才重新拉取
    const dsOnly: ShenlanConfig = { ...cfg, providerKeys: { deepseek: 'sk-ds' } };
    probe.mockClear();
    const second = await refreshLiveModels(dsOnly, { probe, now: t0 + 10_000 });
    expect(second.fromCache).toBe(true);
    expect(probe).not.toHaveBeenCalled();

    const forced = await refreshLiveModels(dsOnly, { probe, force: true, now: t0 + 10_000 });
    expect(forced.fromCache).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
