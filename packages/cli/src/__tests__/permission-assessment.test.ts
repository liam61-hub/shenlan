import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, type ChatResponse } from '@shenlan/core';
import { requestAuxiliary } from '../auxiliary-request.js';
import { assessToolAction } from '../permission-assessment.js';

vi.mock('../auxiliary-request.js', () => ({ requestAuxiliary: vi.fn() }));

const request = vi.mocked(requestAuxiliary);
let project: string;
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'shenlan-assess-'));
  request.mockReset();
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

function reply(content: string, finishReason = 'stop'): ChatResponse {
  return { choices: [{ finish_reason: finishReason, message: { role: 'assistant', content } }] } as ChatResponse;
}

function input(toolName = 'edit', args?: Record<string, unknown>) {
  return {
    config: DEFAULT_CONFIG, model: 'deepseek-v4-flash', task: 'Update the README introduction.',
    toolName, args: args ?? { file_path: join(project, 'README.md'), old_string: 'private before', new_string: 'private after' },
    project, cwd: project,
  };
}

describe('Auto permission assessment', () => {
  it('permits a bounded workspace edit when the valid verdict is allow', async () => {
    request.mockResolvedValue(reply('{"verdict":"allow"}'));
    expect(await assessToolAction(input())).toEqual({ effect: 'allow', source: 'auto-assessment' });
    const payload = JSON.stringify(request.mock.calls[0]?.[2]);
    expect(payload).toContain('README.md');
    expect(payload).toContain(input().task);
    expect(payload).not.toContain(project);
    expect(payload).not.toContain('private before');
    expect(payload).not.toContain('private after');
    expect(request.mock.calls[0]?.[3]).toMatchObject({ maxTokens: 128, timeoutMs: 3000 });
  });

  it.each(['allow', '{"verdict":"allow","extra":1}', '{"verdict":"approve"}', '{"verdict":"allow"}\ncomment'])(
    'asks on malformed output %s',
    async output => {
      request.mockResolvedValue(reply(output));
      expect(await assessToolAction(input())).toEqual({ effect: 'ask', source: 'classifier-unavailable' });
    },
  );

  it('asks when there is no response or the classifier throws', async () => {
    request.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('request timed out'));
    for (let i = 0; i < 2; i++) {
      expect(await assessToolAction(input())).toEqual({ effect: 'ask', source: 'classifier-unavailable' });
    }
  });

  it.each(['shell', 'mcp__unknown__write', 'restore'])('requires review for %s', async tool => {
    request.mockResolvedValue(reply('{"verdict":"allow"}'));
    expect(await assessToolAction(input(tool))).toEqual({ effect: 'ask', source: 'auto-scope-review' });
    expect(request).not.toHaveBeenCalled();
  });

  it('asks without sending a task that contains a credential or targets a sensitive path', async () => {
    const secret = ['Authorization: Bearer', 'b'.repeat(30)].join(' ');
    expect(await assessToolAction({ ...input(), task: secret })).toMatchObject({ effect: 'ask' });
    expect(await assessToolAction(input('write', { file_path: join(project, '.env'), content: secret })))
      .toMatchObject({ effect: 'ask' });
    expect(request).not.toHaveBeenCalled();
  });
});
