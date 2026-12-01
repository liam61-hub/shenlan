import { describe, expect, it } from 'vitest';
import type { Lang, Message } from '@shenlan/core';
import { buildStatusReport, type StatusReportInput } from './status.js';

const messages: Message[] = [{ role: 'user', content: 'status sample' }];

function reportInput(overrides: Partial<StatusReportInput> = {}): StatusReportInput {
  return {
    model: 'deepseek-v4-flash',
    provider: 'DeepSeek',
    routing: 'cost-first',
    mode: 'default',
    cwd: '/workspace/shenlan',
    sessionId: 'session-123',
    messages,
    contextWindow: 64,
    usage: { promptTokens: 23, completionTokens: 7, calls: 2 },
    ...overrides,
  };
}

describe('buildStatusReport', () => {
  it('shows session settings, workspace, and estimated context usage', () => {
    const lines = buildStatusReport(reportInput());
    expect(lines).toContain('  Model: deepseek-v4-flash');
    expect(lines).toContain('  Provider: DeepSeek');
    expect(lines).toContain('  Routing: cost-first');
    expect(lines).toContain('  Permission mode: default');
    expect(lines).toContain('  Workspace: /workspace/shenlan');
    expect(lines).toContain('  Session ID: session-123');
    expect(lines.find(line => line.startsWith('  Context: '))).toMatch(/\/ 64 tokens \(\d+% estimated\)$/);
  });

  it('omits the percentage for an unknown window and omits an empty session ID', () => {
    const lines = buildStatusReport(reportInput({ contextWindow: 0, sessionId: '' }));
    const contextLine = lines.find(line => line.startsWith('  Context: '))!;
    expect(contextLine).toContain('window unavailable');
    expect(contextLine).not.toContain('%');
    expect(lines.some(line => line.startsWith('  Session ID:'))).toBe(false);
  });

  it('labels an unknown provider as unavailable', () => {
    expect(buildStatusReport(reportInput({ provider: '' }))).toContain('  Provider: Unavailable');
  });

  it('removes terminal control characters from displayed values', () => {
    const lines = buildStatusReport(reportInput({
      model: 'model\u001b[31m',
      provider: 'provider\nvalue',
      cwd: '/workspace\u009b2J',
      sessionId: 'session\u0007id',
    }));
    expect(lines).toContain('  Model: model[31m');
    expect(lines).toContain('  Provider: providervalue');
    expect(lines).toContain('  Workspace: /workspace2J');
    expect(lines).toContain('  Session ID: sessionid');
    const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/;
    expect(lines.every(line => !controlCharacters.test(line))).toBe(true);
  });

  it('shows provider-reported session token totals', () => {
    const lines = buildStatusReport(reportInput());
    expect(lines).toContain('  Session token usage (current process): 30 total (23 input, 7 output) · 2 API calls');
    expect(buildStatusReport(reportInput({ usage: { promptTokens: 10, completionTokens: 5, calls: 1 } })))
      .toContain('  Session token usage (current process): 15 total (10 input, 5 output) · 1 API call');
  });

  it('renders labels in Chinese without translating dynamic values', () => {
    const lines = buildStatusReport(reportInput(), 'zh-CN');
    expect(lines).toContain('  模型: deepseek-v4-flash');
    expect(lines).toContain('  提供商: DeepSeek');
    expect(lines).toContain('  路由: cost-first');
    expect(lines).toContain('  工作区: /workspace/shenlan');
    expect(lines.some(line => line.includes('Session token usage'))).toBe(false);
  });

  it('uses English for an invalid language value', () => {
    const lines = buildStatusReport(reportInput(), 'fr' as Lang);
    expect(lines).toContain('  Model: deepseek-v4-flash');
  });

  it('does not present missing token usage as measured zero', () => {
    const lines = buildStatusReport(reportInput({ usage: { promptTokens: 0, completionTokens: 0, calls: 0 } }));
    expect(lines).toContain('  Session token usage (current process): not reported yet');
  });
});
