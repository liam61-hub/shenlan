import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ShenlanConfig } from '@shenlan/core';
import { resetPrices, getActiveModel } from '@shenlan/core';
import {
  routeModel,
  routeModelAsync,
  routeModelSticky,
  findFailoverTarget,
  resetSessionSticky,
  enableAuto,
  setPolicy,
  getModelContextWindow,
  lockModel,
  initRoutingFromConfig,
  getEffectiveModel,
  getLockedModel,
  consumeRouteDegradedNotice,
} from '../router.js';

/** 路由测试需要干净的环境变量（防止宿主 shell 的 key 影响可用集判断） */
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ['DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'BAILIAN_API_KEY', 'SHENLAN_API_KEY', 'OPENAI_API_KEY', 'GPT_API_KEY']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterAll(() => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const baseConfig: ShenlanConfig = {
  model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
  permissions: { mode: 'auto', allow: [], deny: [] },
  skills: [],
  mcpServers: [],
};

let tmpDir: string;
beforeEach(() => {
  // 重置到基准状态（含 configuredDefaultModel，防止跨用例污染）
  initRoutingFromConfig(baseConfig);
  resetSessionSticky();
  resetPrices();
  // 价格文件重定向到临时目录：内置价与路由测试隔离，避免真实 prices.json 干扰
  tmpDir = mkdtempSync(join(tmpdir(), 'shenlan-router-'));
  process.env.SHENLAN_CONFIG_DIR = tmpDir;
});
afterEach(() => {
  delete process.env.SHENLAN_CONFIG_DIR;
  resetPrices();
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});
const qwenOnlyConfig: ShenlanConfig = {
  ...baseConfig,
  providerKeys: { qwen: 'sk-qwen' },
};
const dualKeyConfig: ShenlanConfig = {
  ...baseConfig,
  providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' },
};

describe('routeModel — 中文项目类任务路由', () => {
  it('“权益卡逻辑介绍一下” → deepseek-v4-pro', () => {
    expect(routeModel('权益卡逻辑介绍一下')).toBe('deepseek-v4-pro');
  });

  it('“帮我分析一下这个项目的架构” → deepseek-v4-pro', () => {
    expect(routeModel('帮我分析一下这个项目的架构')).toBe('deepseek-v4-pro');
  });

  it('“介绍一下权益卡的设计方案” → deepseek-v4-pro', () => {
    expect(routeModel('介绍一下权益卡的设计方案')).toBe('deepseek-v4-pro');
  });

  it('普通闲聊 → deepseek-v4-flash', () => {
    expect(routeModel('今天天气怎么样')).toBe('deepseek-v4-flash');
    expect(routeModel('你好')).toBe('deepseek-v4-flash');
  });

  it('英文编码任务 → deepseek-v4-pro', () => {
    expect(routeModel('fix the bug in src/app.ts')).toBe('deepseek-v4-pro');
  });

  it('quality-first 策略 → 一律 pro', () => {
    setPolicy('quality-first');
    expect(routeModel('今天天气怎么样')).toBe('deepseek-v4-pro');
  });
});

describe('routeModel — 跨 provider 自动路由', () => {
  it('qwen-only：普通任务 → 按目录顺序选择 qwen-turbo', () => {
    expect(routeModel('今天天气怎么样', qwenOnlyConfig)).toBe('qwen-turbo');
    expect(routeModel('你好', qwenOnlyConfig)).toBe('qwen-turbo');
  });

  // Same-tier auto selection uses catalog order; text models precede the vision model.
  it('qwen-only：编码任务 → qwen-max（tier 最高、同档按目录顺序）', () => {
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).toBe('qwen-max');
    expect(routeModel('fix the bug in src/app.ts', qwenOnlyConfig)).toBe('qwen-max');
  });

  it('qwen-only：长上下文/推理 → qwen-max', () => {
    expect(routeModel('帮我推导一下这个算法的复杂度', qwenOnlyConfig)).toBe('qwen-max');
  });

  it('目录能力档位路由按稳定顺序选择，不使用价格元数据', () => {
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).not.toBe('qwen3.7-max');
    writeFileSync(join(tmpDir, 'prices.json'), JSON.stringify({
      manual: { 'qwen-max': { inputPrice: 50, outputPrice: 50 } },
    }), 'utf-8');
    resetPrices();
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).toBe('qwen-max');
  });

  it('同能力档优先文本模型，纯文本任务不路由到视觉模型', () => {
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).not.toBe('qwen-vl-max');
  });

  it('providerModelAllow 白名单：自动路由不选未授权模型', () => {
    const restricted = {
      ...qwenOnlyConfig,
      providerModelAllow: { qwen: 'qwen-plus' },
    };
    expect(routeModel('今天天气怎么样', restricted)).toBe('qwen-plus');
    expect(routeModel('帮我实现一个排序函数', restricted)).toBe('qwen-plus');
  });

  it('双 key：普通任务按目录顺序选择默认模型', () => {
    expect(routeModel('今天天气怎么样', dualKeyConfig)).toBe('deepseek-v4-flash');
  });

  it('手动调整价格不改变自动路由', () => {
    writeFileSync(join(tmpDir, 'prices.json'), JSON.stringify({
      manual: {
        'qwen-turbo': { inputPrice: 100, outputPrice: 100 },
        'qwen-plus': { inputPrice: 100, outputPrice: 100 },
        'qwen-max': { inputPrice: 100, outputPrice: 100 },
        'qwen3.7-flash': { inputPrice: 100, outputPrice: 100 },
        'qwen3.7-plus': { inputPrice: 100, outputPrice: 100 },
        'qwen3.7-max': { inputPrice: 100, outputPrice: 100 },
        'qwen3.8-max': { inputPrice: 100, outputPrice: 100 },
        'qwen3.8-2.4t-a95b': { inputPrice: 100, outputPrice: 100 },
        'qwen-vl-max': { inputPrice: 100, outputPrice: 100 },
      },
    }), 'utf-8');
    resetPrices();
    expect(routeModel('今天天气怎么样', dualKeyConfig)).toBe('deepseek-v4-flash');
  });

  it('双 key：编码任务选 tier 最高 → qwen-max', () => {
    expect(routeModel('帮我重构这个模块', dualKeyConfig)).toBe('qwen-max');
  });

  it('deepseek-only：保持既有行为（flash / pro）', () => {
    const dsOnly = { ...baseConfig, providerKeys: { deepseek: 'sk-ds' } };
    expect(routeModel('今天天气怎么样', dsOnly)).toBe('deepseek-v4-flash');
    expect(routeModel('帮我实现一个排序函数', dsOnly)).toBe('deepseek-v4-pro');
  });

  it('quality-first：双 key 下选 tier 最高 → qwen-max', () => {
    setPolicy('quality-first');
    expect(routeModel('今天天气怎么样', dualKeyConfig)).toBe('qwen-max');
    expect(routeModel('今天天气怎么样', qwenOnlyConfig)).toBe('qwen-max');
  });

  it('manual 锁定：无视可用集，返回锁定模型', () => {
    lockModel('deepseek-v4-flash');
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).toBe('deepseek-v4-flash');
  });

  it('manual 锁定 qwen3.8-max 返回锁定值', () => {
    lockModel('qwen3.8-max');
    expect(routeModel('帮我实现一个排序函数', qwenOnlyConfig)).toBe('qwen3.8-max');
  });
});

describe('routeModel — 仅配置 model.apiKey（无 providerKeys）时尊重配置的默认模型', () => {
  it('qwen 默认模型 + model.apiKey：普通/编码/推理任务都用配置模型，不再回退 deepseek', () => {
    const cfg = {
      ...baseConfig,
      model: { ...baseConfig.model, apiKey: 'sk-qwen', model: 'qwen3.8-max' },
    };
    expect(routeModel('今天天气怎么样', cfg)).toBe('qwen3.8-max');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('qwen3.8-max');
    expect(routeModel('帮我推导一下这个算法的复杂度', cfg)).toBe('qwen3.8-max');
  });

  it('deepseek 默认模型 + model.apiKey：同样尊重配置模型，不自动升 pro', () => {
    const cfg = {
      ...baseConfig,
      model: { ...baseConfig.model, apiKey: 'sk-ds', model: 'deepseek-v4-pro' },
    };
    expect(routeModel('今天天气怎么样', cfg)).toBe('deepseek-v4-pro');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('deepseek-v4-pro');
  });

  it('model.apiKey 为空时保持既有 deepseek 回退（无 key 场景不引入行为变化）', () => {
    const cfg = { ...baseConfig, model: { ...baseConfig.model, model: 'qwen3.8-max' } };
    expect(routeModel('今天天气怎么样', cfg)).toBe('deepseek-v4-flash');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('deepseek-v4-pro');
  });

  it('quality-first + model.apiKey：使用配置模型', () => {
    setPolicy('quality-first');
    const cfg = {
      ...baseConfig,
      model: { ...baseConfig.model, apiKey: 'sk-qwen', model: 'qwen3.8-max' },
    };
    expect(routeModel('今天天气怎么样', cfg)).toBe('qwen3.8-max');
  });
});

describe('routeModel — openai 纳入目录后的自动路由', () => {
  it('仅 openai key：普通任务选 Sol，复杂编码任务选最高档 Astra', () => {
    const cfg = { ...baseConfig, providerKeys: { openai: 'sk-openai' } };
    expect(routeModel('今天天气怎么样', cfg)).toBe('gpt-6.2-sol');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('gpt-6.2-astra');
  });

  it('OPENAI_API_KEY 环境变量 → 自动路由生效', () => {
    process.env.OPENAI_API_KEY = 'sk-openai';
    try {
      expect(routeModel('今天天气怎么样', baseConfig)).toBe('gpt-6.2-sol');
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it('目录内模型但无可用 key → 保持 deepseek 回退', () => {
    const cfg = { ...baseConfig, model: { ...baseConfig.model, model: 'gpt-5.4' } };
    expect(routeModel('今天天气怎么样', cfg)).toBe('deepseek-v4-flash');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('deepseek-v4-pro');
  });

  it('双 key（qwen + openai）：普通任务跨厂择优 → qwen-turbo（0.90 最便宜）', () => {
    const cfg = {
      ...baseConfig,
      providerKeys: { qwen: 'sk-qwen', openai: 'sk-openai' },
    };
    expect(routeModel('今天天气怎么样', cfg)).toBe('qwen-turbo');
    expect(routeModel('帮我实现一个排序函数', cfg)).toBe('qwen-max');
  });

  it('routeModelAsync 图片输入 → 视觉模型 gpt-6.2-astra（modalities 含 image）', async () => {
    const cfg = { ...baseConfig, providerKeys: { openai: 'sk-openai' } };
    expect(await routeModelAsync('看下这张图 @./test.png', cfg)).toBe('gpt-6.2-astra');
  });
});

describe('configuredDefaultModel — auto 基线跟随配置模型（/model auto 不回落硬编码 deepseek）', () => {
  it('initRoutingFromConfig 后 enableAuto/setPolicy 基线保持配置模型', () => {
    const cfg = { ...baseConfig, model: { ...baseConfig.model, model: 'qwen3.8-max' } };
    initRoutingFromConfig(cfg);
    expect(getEffectiveModel()).toBe('qwen3.8-max');
    enableAuto();
    expect(getEffectiveModel()).toBe('qwen3.8-max');
    setPolicy('quality-first');
    expect(getEffectiveModel()).toBe('qwen3.8-max');
    // 手动锁定仍优先，且不污染基线
    lockModel('deepseek-v4-pro');
    expect(getEffectiveModel()).toBe('deepseek-v4-pro');
  });

  it('an active verified connection overrides a stale manual route and pins its configured model', async () => {
    const config: ShenlanConfig = {
      ...baseConfig,
      modelConnections: [{
        id: 'claude-work', name: 'Work Claude', protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com', apiKey: 'fixture-key',
        model: 'claude-sonnet-latest', maxTokens: 8192, supportsTools: true, verified: true,
      }],
      activeModelConnectionId: 'claude-work',
      routing: { policy: 'manual', lockedModel: 'deepseek-v4-pro' },
    };
    initRoutingFromConfig(config);

    expect(getEffectiveModel()).toBe('claude-sonnet-latest');
    expect(routeModel('Implement a change', config)).toBe('claude-sonnet-latest');
    expect(await routeModelAsync('Implement a change', config)).toBe('claude-sonnet-latest');
  });
});

describe('routeModelSticky — 会话级模型粘性', () => {
  it('会话内沿用首个路由结果（pro 后追问不再切 flash）', async () => {
    expect(await routeModelSticky('权益卡逻辑介绍一下')).toBe('deepseek-v4-pro');
    expect(await routeModelSticky('那你看看这里怎么改')).toBe('deepseek-v4-pro');
  });

  it('重置粘性后重新路由', async () => {
    await routeModelSticky('权益卡逻辑介绍一下');
    resetSessionSticky();
    expect(await routeModelSticky('今天天气怎么样')).toBe('deepseek-v4-flash');
  });
});

describe('routeModelSticky — 中途发图单向升级视觉模型', () => {
  it('sticky 为文本模型 + 图片输入 + 仅 qwen key → 升级到已确认的高能力视觉模型', async () => {
    // 首轮无 key → sticky = deepseek-v4-pro（编码任务，文本模型）
    expect(await routeModelSticky('帮我实现一个排序函数')).toBe('deepseek-v4-pro');
    // 中途发图 → 升级视觉模型
    const upgraded = await routeModelSticky('看下这张图 @./test.png', qwenOnlyConfig);
    expect(upgraded).toBe('qwen3.8-max');
    expect(getActiveModel()).toBe('qwen3.8-max');
    expect(consumeRouteDegradedNotice()).toContain('Switched to vision model');
  });

  it('sticky 已是视觉模型 → 后续文本轮不回退', async () => {
    expect(await routeModelSticky('看下这张图 @./test.png', qwenOnlyConfig)).toBe('qwen3.8-max');
    expect(await routeModelSticky('继续帮我写代码')).toBe('qwen3.8-max');
    expect(await routeModelSticky('总结一下')).toBe('qwen3.8-max');
  });

  it('uses a vision model for an image turn while preserving the manual text model', async () => {
    lockModel('deepseek-v4-flash');
    expect(await routeModelSticky('帮我实现一个排序函数', qwenOnlyConfig)).toBe('deepseek-v4-flash');
    expect(await routeModelSticky('看下这张图 @./test.png', qwenOnlyConfig)).toBe('qwen3.8-max');
    expect(getLockedModel()).toBe('deepseek-v4-flash');
    expect(await routeModelSticky('Next text task', qwenOnlyConfig)).toBe('deepseek-v4-flash');
  });

  it('stops the image turn when no vision model is available and retains the text route', async () => {
    expect(await routeModelSticky('帮我实现一个排序函数')).toBe('deepseek-v4-pro');
    const deepseekOnly = { ...baseConfig, providerKeys: { deepseek: 'sk-ds' } };
    expect(await routeModelSticky('看下这张图 @./test.png', deepseekOnly)).toBeNull();
    expect(await routeModelSticky('Next text task', deepseekOnly)).toBe('deepseek-v4-pro');
  });

  it('首次调用即图片输入 → 直接路由视觉模型（不先定文本）', async () => {
    expect(await routeModelSticky('看下这张图 @./test.png', qwenOnlyConfig)).toBe('qwen3.8-max');
    expect(getActiveModel()).toBe('qwen3.8-max');
  });

  it('routes a confirmed Bailian vision model and rejects unconfirmed and text-only candidates', async () => {
    const config: ShenlanConfig = {
      ...baseConfig,
      providerKeys: { bailian: 'fixture-key' },
      providerModels: { bailian: ['qwen3.7-plus', 'qwen3.7-max', 'gpt-5.4', 'unlisted-vl'] },
    };
    expect(await routeModelAsync('Describe @图像.png', config)).toBe('qwen3.7-plus');
    expect(await routeModelAsync('Describe @图像.png', {
      ...config,
      providerModels: { bailian: ['qwen3.7-max', 'gpt-5.4', 'unlisted-vl'] },
    })).toBeNull();
  });

  it('can select a confirmed DashScope model with only a Bailian API key', async () => {
    const config = { ...baseConfig, providerKeys: { bailian: 'fixture-key' } };
    expect(await routeModelAsync('Describe @photo.png', config)).toBe('qwen3.8-max');
  });

  it('keeps image requests on vision models when a provider fails', () => {
    const config = { ...baseConfig, providerKeys: { qwen: 'fixture-key', deepseek: 'fixture-key' } };
    expect(findFailoverTarget('qwen-vl-max', config, true)).toBeNull();
    expect(findFailoverTarget('qwen-vl-max', {
      ...config, providerKeys: { ...config.providerKeys, openai: 'fixture-key' },
    }, true)).toBe('gpt-6.2-astra');
  });
});

describe('setActiveModel — web_search 路由与生效模型同步', () => {
  it('initRoutingFromConfig manual 锁定 → 活动模型 = 锁定模型', () => {
    const cfg: ShenlanConfig = {
      ...baseConfig,
      model: { ...baseConfig.model, model: 'qwen3.8-max' },
      routing: { policy: 'manual', lockedModel: 'deepseek-v4-flash' },
    };
    initRoutingFromConfig(cfg);
    expect(getEffectiveModel()).toBe('deepseek-v4-flash');
    expect(getActiveModel()).toBe('deepseek-v4-flash');
  });

  it('initRoutingFromConfig 未锁定 → 活动模型 = 配置默认模型', () => {
    const cfg: ShenlanConfig = {
      ...baseConfig,
      model: { ...baseConfig.model, model: 'qwen3.8-max' },
    };
    initRoutingFromConfig(cfg);
    expect(getEffectiveModel()).toBe('qwen3.8-max');
    expect(getActiveModel()).toBe('qwen3.8-max');
  });

  it('lockModel → 活动模型跟随锁定模型', () => {
    lockModel('qwen3.8-max');
    expect(getEffectiveModel()).toBe('qwen3.8-max');
    expect(getActiveModel()).toBe('qwen3.8-max');
  });

  it('routeModelSticky → 活动模型 = 会话粘性模型', async () => {
    await routeModelSticky('权益卡逻辑介绍一下');
    expect(getEffectiveModel()).toBe('deepseek-v4-pro');
    expect(getActiveModel()).toBe('deepseek-v4-pro');
  });

  it('resetSessionSticky → 活动模型回到基准模型', () => {
    routeModelSticky('权益卡逻辑介绍一下');
    resetSessionSticky();
    expect(getActiveModel()).toBe('deepseek-v4-flash');
  });

  it('enableAuto → 活动模型 = 配置基线（qwen 配置不回落 deepseek）', () => {
    const cfg: ShenlanConfig = {
      ...baseConfig,
      model: { ...baseConfig.model, model: 'qwen3.8-max' },
    };
    initRoutingFromConfig(cfg);
    enableAuto();
    expect(getActiveModel()).toBe('qwen3.8-max');
  });

  it('setPolicy quality-first → 活动模型 = 配置基线', () => {
    const cfg: ShenlanConfig = {
      ...baseConfig,
      model: { ...baseConfig.model, model: 'qwen3.8-max' },
    };
    initRoutingFromConfig(cfg);
    setPolicy('quality-first');
    expect(getActiveModel()).toBe('qwen3.8-max');
  });
});

describe('getModelContextWindow', () => {
  it('返回目录中的上下文窗口', () => {
    expect(getModelContextWindow('deepseek-v4-pro')).toBe(1_000_000);
    expect(getModelContextWindow('deepseek-v4-flash')).toBe(1_000_000);
    expect(getModelContextWindow('qwen-turbo')).toBe(1_000_000);
    expect(getModelContextWindow('qwen-plus')).toBe(128_000);
    expect(getModelContextWindow('qwen-max')).toBe(128_000);
    expect(getModelContextWindow('qwen3.7-plus')).toBe(128_000);
    expect(getModelContextWindow('qwen3.8-max')).toBe(128_000);
  });

  it('未知模型按 100 万兜底', () => {
    expect(getModelContextWindow('unknown-model')).toBe(1_000_000);
  });
});

describe('findFailoverTarget — provider 故障转移备用模型', () => {
  // Assertions bind provider and tier compatibility while allowing catalog-order changes.
  it('deepseek-v4-flash 失败 → qwen 系 tier1 组内模型（跨 provider 同档）', () => {
    const cfg = { ...baseConfig, providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' } };
    expect(['qwen-turbo', 'qwen3.7-flash']).toContain(findFailoverTarget('deepseek-v4-flash', cfg));
  });

  it('deepseek-v4-pro 失败 → qwen 系最高 tier（t4 组内模型，能力不降级）', () => {
    // 规则：同 tier 优先（无 t3 qwen）→ 最高 tier（t4 组）
    const cfg = { ...baseConfig, providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' } };
    expect(['qwen-max', 'qwen3.7-max', 'qwen3.8-max', 'qwen3.8-2.4t-a95b'])
      .toContain(findFailoverTarget('deepseek-v4-pro', cfg));
  });

  it('备用 provider 无 key：返回 null（不切换）', () => {
    const cfg = { ...baseConfig, providerKeys: { deepseek: 'sk-ds' } };
    expect(findFailoverTarget('deepseek-v4-flash', cfg)).toBeNull();
  });

  it('qwen 失败 → deepseek 同档（turbo→flash、max→pro）', () => {
    const cfg = { ...baseConfig, providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' } };
    expect(findFailoverTarget('qwen-turbo', cfg)).toBe('deepseek-v4-flash');
    expect(findFailoverTarget('qwen3.8-max', cfg)).toBe('deepseek-v4-pro');
  });

  it('未知模型：返回 null', () => {
    const cfg = { ...baseConfig, providerKeys: { deepseek: 'sk-ds', qwen: 'sk-qwen' } };
    expect(findFailoverTarget('custom-model', cfg)).toBeNull();
  });
});
