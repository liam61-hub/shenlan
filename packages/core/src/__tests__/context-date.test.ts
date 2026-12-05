import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSystemPrompt, getSystemLocalDate } from '../context.js';

describe('system local date in prompts', () => {
  const originalTimeZone = process.env.TZ;
  let tempDir: string | undefined;

  afterEach(() => {
    if (originalTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimeZone;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('uses the system time zone instead of UTC or a fixed region', () => {
    process.env.TZ = 'America/Los_Angeles';

    expect(getSystemLocalDate(new Date('2026-12-02T01:00:00.000Z'))).toEqual({
      date: '2026-12-01',
      timeZone: 'America/Los_Angeles',
    });
  });

  it('renders the current local date and time zone in the system prompt', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'shenlan-context-date-'));
    const local = getSystemLocalDate();
    const prompt = buildSystemPrompt(tempDir, {
      skills: [],
      memories: [],
      skillDirs: { global: [], project: [] },
    });

    expect(prompt).toContain(`Today's date in the system time zone (${local.timeZone}) is ${local.date}.`);
  });
});
