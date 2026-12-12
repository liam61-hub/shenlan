import { describe, expect, it } from 'vitest';
import {
  activeMilestoneHeadline,
  buildBashCard,
  classifyShellForDisplay,
  classifyToolForDisplay,
  formatExplorationSummary,
  formatLiveExplorationLine,
  parseTaskProgressResult,
} from '../execution-output.js';

describe('classifyShellForDisplay（仅展示分类）', () => {
  it('classifies milestone build/test/commit/push/install commands as milestone', () => {
    for (const cmd of [
      'npm test',
      'npm run build && npm test',
      'cargo test',
      'git commit -m "feat: add compact output"',
      'git push origin master',
      'pnpm install',
      'npx tsc --noEmit',
      'go test ./...',
    ]) {
      expect(classifyShellForDisplay(cmd), cmd).toBe('milestone');
    }
  });

  it('classifies pure read-only exploratory commands as explore', () => {
    for (const cmd of [
      'git status',
      'git diff --stat',
      'git log -n 5 --oneline',
      'git branch -a',
      'git tag -l',
      'ls -la packages/cli/src',
      'cd packages/cli && rg "TOOL_START" src | head -20',
      'find src -name "*.ts" | wc -l',
      'node --version',
    ]) {
      expect(classifyShellForDisplay(cmd), cmd).toBe('explore');
    }
  });

  it('never folds state-changing or redirected commands into explore', () => {
    for (const cmd of [
      'rm -rf dist',
      'mv a.ts b.ts',
      'mkdir -p tmp',
      'echo hello > out.txt',
      'sed -i "s/a/b/g" file.ts',
      'git checkout -b feat/x',
      'git branch feat/new',
      'git tag v1.0.0',
      'git add .',
      'find . -name "*.tmp" -delete',
      'echo $(whoami)',
    ]) {
      expect(classifyShellForDisplay(cmd), cmd).toBe('action');
    }
  });
});

describe('classifyToolForDisplay', () => {
  it('routes each tool category cleanly', () => {
    expect(classifyToolForDisplay('task_progress')).toBe('milestone-tool');
    expect(classifyToolForDisplay('todo_write')).toBe('meta-hidden');
    expect(classifyToolForDisplay('update_plan')).toBe('meta-hidden');
    expect(classifyToolForDisplay('edit')).toBe('file-change');
    expect(classifyToolForDisplay('write')).toBe('file-change');
    expect(classifyToolForDisplay('read')).toBe('explore');
    expect(classifyToolForDisplay('glob')).toBe('explore');
    expect(classifyToolForDisplay('search')).toBe('explore');
    expect(classifyToolForDisplay('web_search')).toBe('explore');
    expect(classifyToolForDisplay('web_fetch')).toBe('explore');
    expect(classifyToolForDisplay('shell', 'git status')).toBe('explore');
    expect(classifyToolForDisplay('shell', 'npm test')).toBe('bash');
    expect(classifyToolForDisplay('shell', 'mkdir -p out')).toBe('bash');
    expect(classifyToolForDisplay('agent')).toBe('tool');
  });
});

describe('parseTaskProgressResult', () => {
  it('parses stage, verification, and commit events with optional details', () => {
    expect(parseTaskProgressResult('Progress recorded: stage started — Design compact UI')).toEqual({
      kind: 'stage',
      status: 'started',
      title: 'Design compact UI',
    });
    expect(parseTaskProgressResult('Progress recorded: verification failed — Unit tests (2 failed)')).toEqual({
      kind: 'verification',
      status: 'failed',
      title: 'Unit tests',
      details: '2 failed',
    });
    expect(parseTaskProgressResult('unrelated output')).toBeNull();
  });
});

describe('buildBashCard', () => {
  it('preserves decisive test/commit evidence and masks secrets', () => {
    const commitCard = buildBashCard({
      command: 'git commit -m fix',
      output: 'Scan passed\n[master abc1234] fix: compact output\n 2 files changed',
      durationMs: 1100,
      language: 'en',
    });
    expect(commitCard.outcome).toBe('done');
    expect(commitCard.lines.join('\n')).toContain('[master abc1234]');
    expect(commitCard.lines.join('\n')).not.toContain('Scan passed');

    const failCard = buildBashCard({
      command: 'cargo test',
      output: 'password=secretval\ntest result: FAILED. 1 passed; 1 failed',
      failed: true,
      durationMs: 4000,
    });
    expect(failCard.outcome).toBe('failed');
    expect(failCard.lines.join('\n')).toContain('1 failed');
    expect(failCard.lines.join('\n')).not.toContain('secretval');
  });

  it('truncates verbose stateful command output with extraLines count', () => {
    const card = buildBashCard({
      command: 'mkdir -p a && ls',
      output: 'line 1\nline 2\nline 3\nline 4\nline 5',
      durationMs: 500,
    });
    expect(card.outcome).toBe('done');
    expect(card.lines).toEqual(['line 1', 'line 2']);
    expect(card.extraLines).toBe(3);
  });
});

describe('exploration & milestone formatting', () => {
  it('formats single-file read and multi-item exploration in en and zh-CN', () => {
    expect(formatExplorationSummary({ reads: 1, searches: 0, commands: 0, singleFile: 'app.tsx', durationMs: 1000 }, 'en'))
      .toBe('Read app.tsx (1s)');
    expect(formatExplorationSummary({ reads: 1, searches: 0, commands: 0, singleFile: 'app.tsx', durationMs: 1000 }, 'zh-CN'))
      .toBe('读取 app.tsx (1秒)');
    expect(formatExplorationSummary({ reads: 4, searches: 2, commands: 3, durationMs: 2500 }, 'zh-CN'))
      .toBe('探索：读取 4 个文件，搜索 2 次，只读命令 3 条 (2秒)');
    expect(formatExplorationSummary({ reads: 0, searches: 0, commands: 0, web: 2, durationMs: 11000 }, 'zh-CN'))
      .toBe('联网搜索 2 次 (11秒)');
    expect(formatExplorationSummary({ reads: 0, searches: 0, commands: 0, web: 2, durationMs: 11000 }, 'en'))
      .toBe('2 web searches (11s)');
  });

  it('formats live exploration line with milestone prefix and current action', () => {
    const line = formatLiveExplorationLine(
      { reads: 2, searches: 1, commands: 0, startedAt: 0, currentAction: 'rg "auth"' },
      3000,
      '2/4 Auth fix',
      'en',
    );
    expect(line).toBe('[2/4 Auth fix] Exploring · 2 files, 1 search · now: rg "auth" (3s)');
  });

  it('derives active milestone headline from todos or fallback stage milestone', () => {
    expect(activeMilestoneHeadline([
      { content: 'Analyze', status: 'completed', group: 'S1' },
      { content: 'Implement', status: 'in_progress', group: 'S2' },
      { content: 'Verify', status: 'pending', group: 'S3' },
    ])).toBe('2/3 S2: Implement');

    expect(activeMilestoneHeadline([], { kind: 'stage', status: 'in_progress', title: 'Refactor UI' }))
      .toBe('Refactor UI');
    expect(activeMilestoneHeadline([], { kind: 'stage', status: 'completed', title: 'Refactor UI' }))
      .toBeNull();
  });
});
