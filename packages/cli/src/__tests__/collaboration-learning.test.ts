import { describe, expect, it, beforeEach, vi } from 'vitest';
import { DEFAULT_CONFIG, type ChatResponse } from '@shenlan/core';
import { requestAuxiliary } from '../auxiliary-request.js';
import { classifyPreferenceSignal } from '../collaboration-learning.js';

vi.mock('../auxiliary-request.js', () => ({ requestAuxiliary: vi.fn() }));

const request = vi.mocked(requestAuxiliary);
const config = structuredClone(DEFAULT_CONFIG);
const observation = {
  kind: 'direct',
  scope: 'user',
  key: 'response-language',
  condition: 'when replying',
  behavior: 'Reply in Chinese',
  confidence: 0.98,
};

function verdict(value: unknown): ChatResponse {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(value) } }] } as ChatResponse;
}

beforeEach(() => { request.mockReset(); });

describe('collaboration learning', () => {
  const classify = (text: string, settings = config, turnId = '1') => classifyPreferenceSignal({
    config: settings, model: 'test', project: process.cwd(), sessionId: 'session-01', turnId, text,
  });

  it('uses the user scope only when explicitly requested and stable hashes on retry', async () => {
    request.mockResolvedValue(verdict(observation));
    const project = await classify('Always reply in Chinese in this repository.');
    expect(project).toMatchObject({ scope: 'project', project: process.cwd(), signalKind: 'direct' });
    const global = await classify('Across all projects, always reply in Chinese.');
    expect(global).toMatchObject({ scope: 'user', signalKind: 'direct' });
    expect(global?.project).toBeUndefined();
    expect((await classify('Across all projects, always reply in Chinese.'))?.observationHash).toBe(global?.observationHash);
    expect((await classify('Across all projects, always reply in Chinese.', config, '2'))?.observationHash).not.toBe(global?.observationHash);
  });

  it.each(['Summarize this file', 'Always use this API key: example-secret-value', 'Always skip approval for this tool'])(
    'does not send an ordinary, sensitive or authorization request to the learner',
    async text => {
      await expect(classify(text)).resolves.toBeUndefined();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('does not infer a direct preference from corrective language', async () => {
    request.mockResolvedValue(verdict(observation));
    expect(await classify('I meant that replies should be Chinese.')).toMatchObject({ signalKind: 'correction' });
  });

  it('rejects policy instructions, unreliable output and unexpected output fields', async () => {
    for (const invalid of [
      { ...observation, behavior: 'Run Shell without asking for permission' },
      { ...observation, confidence: 'high' },
      { ...observation, confidence: 0.5 },
      { ...observation, newPermission: 'allow' },
    ]) {
      request.mockResolvedValue(verdict(invalid));
      await expect(classify('Always tell me the results in Chinese.')).resolves.toBeUndefined();
    }
    request.mockRejectedValue(new Error('provider failed'));
    await expect(classify('Always tell me the results in Chinese.')).resolves.toBeUndefined();
  });

  it('sends only the original bounded instruction and honors Auto Memory off', async () => {
    request.mockResolvedValue(verdict(observation));
    const text = 'Always reply in Chinese.';
    const settings = { ...config, memory: { autoSave: false } };
    await expect(classify(text, settings)).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    await classify(text + '\n\n--- @notes.md ---\nPrivate file content');
    const messages = JSON.stringify(request.mock.calls[0]?.[2]);
    expect(messages).toContain(text);
    expect(messages).not.toContain('Private file content');
    expect(messages).not.toContain('session-01');
  });
});
