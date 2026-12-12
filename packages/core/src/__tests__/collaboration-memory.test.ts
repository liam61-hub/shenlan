import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listCollaborationPreferences,
  recordPreferenceObservation,
  removeCollaborationPreference,
  updateCollaborationPreference,
  type PreferenceObservation,
} from '../collaboration-memory.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
let root: string;
let other: string;
let project: string;
let configDir: string;
let globalFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shenlan-collaboration-'));
  other = join(root, 'other');
  project = join(root, 'project');
  configDir = join(root, 'config');
  globalFile = join(configDir, 'collaboration', 'global.json');
  mkdirSync(other);
  mkdirSync(project);
  vi.stubEnv('SHENLAN_CONFIG_DIR', configDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function signal(n = 1, patches: Partial<PreferenceObservation> = {}): PreferenceObservation {
  return {
    key: 'response-language', scope: 'project', project,
    condition: 'When replying in this project',
    behavior: 'Reply in Chinese.',
    evidenceSummary: 'User asked to use Chinese for project replies.',
    confidence: 0.95,
    sessionHash: hash('session-one'),
    observationHash: hash(String(n)),
    signalKind: 'direct',
    ...patches,
  };
}

describe('collaboration preference storage', () => {
  it('stores normalized project preferences privately and reads them only in their project', async () => {
    const saved = await recordPreferenceObservation(signal());
    expect(saved.status).toBe('recorded');
    const prefs = listCollaborationPreferences('project', project);
    expect(prefs.preferences).toEqual([expect.objectContaining({
      status: 'active', project: realpathSync(project), observationCount: 1,
      behavior: 'Reply in Chinese.',
    })]);
    expect(listCollaborationPreferences('project', other)).toEqual({ preferences: [] });
    expect(await removeCollaborationPreference(prefs.preferences[0]!.id, 'project', other)).toBe(false);
    const directory = join(configDir, 'collaboration', 'projects', hash(realpathSync(project)));
    const file = join(directory, 'preferences.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      version: 1,
      preferences: [{
        id: prefs.preferences[0]!.id,
        evidenceSummary: ['User asked to use Chinese for project replies.'],
        observations: [{ hash: hash('1'), session: hash('session-one'), confidence: 0.95 }],
      }],
    });
    if (process.platform !== 'win32') {
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it.each([['same session', false, 0.95], ['low confidence', true, 0.84], ['independent evidence', true, 0.95]])(
    'enforces the correction threshold with %s',
    async (_name, independent, confidence) => {
      const correction = { signalKind: 'correction' as const, confidence };
      const first = signal(1, correction);
      await recordPreferenceObservation(first);
      await recordPreferenceObservation(first);
      await recordPreferenceObservation(signal(2, correction));
      expect(listCollaborationPreferences('project', project).preferences[0]).toMatchObject({
        status: 'candidate', observationCount: 2,
      });
      await recordPreferenceObservation(signal(3, {
        ...correction,
        sessionHash: independent ? hash('session-two') : first.sessionHash,
      }));
      expect(listCollaborationPreferences('project', project).preferences[0]).toMatchObject({
        status: independent && confidence >= 0.85 ? 'active' : 'candidate', observationCount: 3,
      });
    },
  );

  it('leaves a conflicting active preference intact pending an explicit correction', async () => {
    await recordPreferenceObservation(signal());
    const active = listCollaborationPreferences('project', project).preferences[0]!;
    expect(await recordPreferenceObservation(signal(2, { behavior: 'Reply in English.' })))
      .toEqual({ status: 'conflict', preference: active });
    expect(listCollaborationPreferences('project', project).preferences).toEqual([active]);
    expect(await updateCollaborationPreference(active.id, 'Reply in English.', 'project', project))
      .toMatchObject({ id: active.id, status: 'active', behavior: 'Reply in English.', confidence: 1 });
    expect(await removeCollaborationPreference(active.id, 'project', project)).toBe(true);
    expect(listCollaborationPreferences('project', project).preferences).toEqual([]);
  });

  it('preserves both distinct observations written concurrently in one process', async () => {
    await Promise.all([
      recordPreferenceObservation(signal(1, { signalKind: 'correction' })),
      recordPreferenceObservation(signal(2, { signalKind: 'correction' })),
    ]);
    expect(listCollaborationPreferences('project', project).preferences).toEqual([
      expect.objectContaining({ observationCount: 2 }),
    ]);
  });

  it('keeps user and project records independent even when their topic matches', async () => {
    await recordPreferenceObservation(signal());
    await recordPreferenceObservation(signal(2, { scope: 'user', project: undefined, behavior: 'Reply in English.' }));
    expect(listCollaborationPreferences('project', project).preferences[0]).toMatchObject({ behavior: 'Reply in Chinese.' });
    expect(listCollaborationPreferences('user').preferences[0]).toMatchObject({ behavior: 'Reply in English.' });
    expect(listCollaborationPreferences('user', project)).toEqual({ preferences: [], error: 'invalid_preference' });
  });

  it('rejects malformed, overlong, and credential-like observation data before writing', async () => {
    const bearer = ['Authorization: Bearer', 'a'.repeat(32)].join(' ');
    for (const invalid of [
      signal(1, { confidence: 2 }),
      signal(1, { observationHash: 'raw user text' }),
      signal(1, { scope: 'user' }),
      signal(1, { evidenceSummary: 'a'.repeat(1200) }),
      signal(1, { behavior: bearer }),
      { ...signal(), unexpected: 'raw transcript data' },
    ]) {
      await expect(recordPreferenceObservation(invalid)).rejects.toMatchObject({ code: 'invalid_preference' });
    }
    expect(listCollaborationPreferences('project', project)).toEqual({ preferences: [] });
  });

  it('surfaces a corrupt store without replacing its contents', async () => {
    mkdirSync(join(configDir, 'collaboration'), { recursive: true, mode: 0o700 });
    writeFileSync(globalFile, '{corrupt', { encoding: 'utf8', mode: 0o600 });
    expect(listCollaborationPreferences('user')).toEqual({ preferences: [], error: 'invalid_store' });
    await expect(recordPreferenceObservation(signal(1, { scope: 'user', project: undefined })))
      .rejects.toMatchObject({ code: 'invalid_store' });
    expect(readFileSync(globalFile, 'utf8')).toBe('{corrupt');
  });
});
