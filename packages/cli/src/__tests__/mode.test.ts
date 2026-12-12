import { describe, it, expect, afterEach } from 'vitest';
import { isPlanSensitiveCommand } from '@shenlan/core';
import { setMode, cycleMode, modeLabel, shouldOfferPlanHandoff, planDetails } from '../mode.js';

describe('Plan sensitive commands', () => {
  it.each(['env | grep KEY', 'cat ~/.ssh/id_rsa', '"cat" .env', 'pwd && cat .env', 'printenv DATABASE_URL', 'rg password .env.key'])(
    'recognizes %s',
    command => expect(isPlanSensitiveCommand(command)).toBe(true),
  );

  it('allows an ordinary Git query to be evaluated', () => {
    expect(isPlanSensitiveCommand('git status --short --branch')).toBe(false);
  });
});

describe('cycleMode', () => {
  afterEach(() => { setMode('auto'); });

  it('cycles through Auto, Plan, and Bypass', () => {
    setMode('auto');
    expect(modeLabel('auto')).toBe('AUTO');
    expect(cycleMode()).toBe('plan');
    expect(modeLabel('plan')).toBe('PLAN');
    expect(cycleMode()).toBe('bypassPermissions');
    expect(modeLabel('bypassPermissions')).toBe('BYPASS');
    expect(cycleMode()).toBe('auto');
  });
});

describe('shouldOfferPlanHandoff', () => {
  it('does not offer handoff when prose asks clarifying questions', () => {
    expect(shouldOfferPlanHandoff('需要确认以下问题：\n1. 用哪种数据库？\n2. 是否需要鉴权？', true)).toBe(false);
    expect(shouldOfferPlanHandoff('Before I finalize the plan, which framework should we use?', false)).toBe(false);
  });

  it('still offers handoff for explicit plan cues or completed plan prose', () => {
    expect(shouldOfferPlanHandoff('## 实施计划\n1. 修改 mode.ts\n2. 运行测试', false)).toBe(true);
    expect(shouldOfferPlanHandoff('方案已整理好，要开始实施吗？', false)).toBe(true);
  });

  it('lists numbered steps by group without repeating prose, files, or actions', () => {
    const scope = {
      prose: 'Plan ready.',
      steps: [{ step: 'Update config', group: 'Core' }, { step: 'Run tests' }],
      files: ['/repo/src/app.ts'],
      actions: [{ id: '1', detail: 'shell "npm test"' }],
    };
    expect(planDetails(scope)).toEqual([
      '▸ Steps (2)', '  Core', '    1. Update config', '  2. Run tests',
    ]);
    expect(planDetails({ ...scope, steps: [], files: [], actions: [] })).toEqual([]);
    expect(planDetails({ ...scope, steps: [], actions: [] }, 'zh-CN')).toEqual([]);
  });
});
