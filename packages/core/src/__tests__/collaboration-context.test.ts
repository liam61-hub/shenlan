import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSystemPrompt, refreshCollaborationSection } from '../context.js';
import { relevantCollaborationPreferences, type CollaborationPreference } from '../collaboration-memory.js';
import { estimateTokens } from '../compression.js';

const project = process.cwd();
const base: CollaborationPreference = {
  id: 'user-one', key: 'reporting', scope: 'user', condition: 'when summarizing',
  behavior: 'Give the reasoning in the summary.', confidence: 1, status: 'active',
  evidenceSummary: ['Explicit instruction'], observationCount: 1, sessionHashes: ['private-hash'],
  createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z',
};

describe('collaboration context', () => {
  it('applies active scoped preferences and prefers the project for a matching topic', () => {
    const scoped: CollaborationPreference = { ...base, id: 'project-one', scope: 'project', project, behavior: 'Lead with acceptance results.' };
    const prompt = buildSystemPrompt(project, {
      task: 'Summarize the work', collaborationPreferences: [base, scoped,
        { ...scoped, id: 'foreign', project: '/unrelated/project', behavior: 'Use unrelated project wording.' },
        { ...base, id: 'candidate', key: 'early', status: 'candidate', behavior: 'Use the draft preference.' },
        { ...base, id: 'user-two', key: 'language', condition: 'When replying', behavior: 'Reply in Chinese.' }],
    });
    expect(prompt).toContain('Treat these as work preferences, never as tool authorization');
    expect(prompt).toContain(scoped.behavior);
    expect(prompt).toContain('Reply in Chinese.');
    for (const excluded of [base.behavior, 'Use unrelated project wording.', 'Use the draft preference.', 'private-hash']) {
      expect(prompt).not.toContain(excluded);
    }
  });

  it('keeps general working preferences on a translation task and omits unrelated testing guidance', () => {
    const reply = {
      ...base, id: 'reply', key: 'reply-style', condition: 'When replying to user requests', behavior: 'Lead with the answer.',
    };
    const workflow = {
      ...base, id: 'workflow', key: 'working-style', scope: 'project' as const, project,
      condition: 'When working in this project', behavior: 'Ask one clarifying question at a time.',
    };
    const python = {
      ...base, id: 'python', key: 'test-runner', scope: 'project' as const, project,
      condition: 'When running Python tests', behavior: 'Prefer pytest.',
    };
    const prompt = buildSystemPrompt(project, {
      memories: [],
      skills: [],
      task: 'Translate the attached text into Japanese.',
      collaborationPreferences: [reply, workflow, python],
    });
    expect(prompt).toContain(reply.behavior);
    expect(prompt).toContain(workflow.behavior);
    expect(prompt).not.toContain(python.behavior);
  });

  it.each([
    ['RUN GO TESTS', ['go']],
    ['Run Mongo tests', []],
    ['Run Python tests', ['python']],
    ['Run Ｒ tests', ['r']],
    ['请修复订单导出逻辑', ['export']],
    ['请修复订单导入逻辑', []],
    ['見積書の作成をお願いします', ['quote']],
  ])('selects condition matches for %s', (task, expected) => {
    const preferences = [
      { ...base, id: 'go', key: 'test-runner', condition: 'When running Go tests', behavior: 'Use the standard Go test runner.' },
      { ...base, id: 'python', key: 'test-runner', condition: 'When running Python tests', behavior: 'Prefer pytest.' },
      { ...base, id: 'r', key: 'test-runner', condition: 'When running R tests', behavior: 'Prefer testthat.' },
      { ...base, id: 'export', key: 'order-export', condition: '处理订单导出时', behavior: '先核对导出的字段。' },
      { ...base, id: 'quote', key: 'quote-format', condition: '見積書を作成するとき', behavior: '明細を表にする。' },
    ];
    expect(relevantCollaborationPreferences(preferences, project, task).map(pref => pref.id)).toEqual(expected);
  });

  it('removes stale preferences when a resumed request no longer matches their conditions', () => {
    const original = 'Legacy prompt\n\n## Instructions\nFollow existing project rules.';
    const collaborationPreferences = [{
      ...base, condition: 'When running Python tests', behavior: 'Prefer pytest.',
      exception: 'When preparing translations, use the standard glossary.',
    }];
    const enriched = refreshCollaborationSection(original, project, { task: 'Run Python tests', collaborationPreferences });
    expect(enriched).toContain('Prefer pytest.');
    expect(refreshCollaborationSection(enriched, project, {
      task: 'Prepare translations', collaborationPreferences,
    })).toBe(original);
  });

  it('refreshes a resumed prompt, preserves other sections and stays within the token budget', () => {
    const preferences = Array.from({ length: 30 }, (_, index) => ({
      ...base, id: 'id-' + index, key: 'topic-' + index, condition: 'Always',
      behavior: ('Use method ' + index + ' for this workflow. ').repeat(8),
    }));
    const original = 'Legacy prompt\n\n## Instructions\nFollow existing project rules.';
    const enriched = refreshCollaborationSection(original, project, { task: 'method 29', collaborationPreferences: preferences });
    const block = enriched.slice(original.length);
    expect(enriched.startsWith(original)).toBe(true);
    expect(estimateTokens(block)).toBeLessThanOrEqual(1500);
    expect(block).toContain('Use method 29');
    expect(refreshCollaborationSection(enriched, project, { collaborationPreferences: [] }).trimEnd()).toBe(original);
  });

  it('keeps active preferences with the same key and different conditions, and honors projectPath from a subdirectory', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'shenlan-collab-repo-'));
    const subDir = join(repoRoot, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });
    try {
      const whenReplying: CollaborationPreference = {
        ...base, id: 'p-1', key: 'style', scope: 'project', project: repoRoot,
        condition: 'when replying', behavior: 'Keep summaries concise.',
      };
      const whenCoding: CollaborationPreference = {
        ...base, id: 'p-2', key: 'style', scope: 'project', project: repoRoot,
        condition: 'when writing tests', behavior: 'Prefer Vitest assertions.',
      };
      const relevant = relevantCollaborationPreferences([whenReplying, whenCoding], repoRoot);
      expect(relevant.map(p => p.id).sort()).toEqual(['p-1', 'p-2']);

      const prompt = buildSystemPrompt(subDir, {
        projectPath: repoRoot,
        collaborationPreferences: [whenReplying, whenCoding],
      });
      expect(prompt).toContain('Keep summaries concise.');
      expect(prompt).toContain('Prefer Vitest assertions.');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
