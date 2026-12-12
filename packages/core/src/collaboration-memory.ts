import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { FileConflictError, writeFileAtomically, type FileSnapshot } from './atomic-file.js';
import { estimateTokens } from './compression.js';
import { globalConfigPath } from './config.js';
import { scanForSecrets } from './security-scan.js';

export type PreferenceScope = 'user' | 'project';
export type PreferenceStatus = 'candidate' | 'active';

interface PreferenceContent {
  key: string;
  scope: PreferenceScope;
  project?: string;
  condition: string;
  behavior: string;
  exception?: string;
}

export interface CollaborationPreference extends PreferenceContent {
  id: string;
  evidenceSummary: string[];
  confidence: number;
  status: PreferenceStatus;
  observationCount: number;
  sessionHashes: string[];
  createdAt: string;
  updatedAt: string;
  lastConfirmedAt?: string;
}

export interface PreferenceObservation extends PreferenceContent {
  evidenceSummary: string;
  confidence: number;
  sessionHash: string;
  observationHash: string;
  signalKind: 'direct' | 'correction';
}

interface Evidence {
  hash: string;
  session: string;
  confidence: number;
}

interface StoredPreference extends PreferenceContent {
  id: string;
  evidenceSummary: string[];
  observations: Evidence[];
  createdAt: string;
  updatedAt: string;
  lastConfirmedAt?: string;
}

export type PreferenceStoreErrorCode = 'invalid_preference' | 'invalid_store' | 'write_failed';
export type PreferenceObservationResult = {
  status: 'recorded' | 'promoted' | 'conflict' | 'duplicate';
  preference: CollaborationPreference;
};

class PreferenceStoreError extends Error {
  constructor(readonly code: PreferenceStoreErrorCode) {
    super({
      invalid_preference: 'The collaboration preference data or scope is invalid.',
      invalid_store: 'The collaboration preference store could not be read or validated.',
      write_failed: 'The collaboration preference store could not be updated.',
    }[code]);
    this.name = 'PreferenceStoreError';
  }
}

const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_PREFERENCES = 256;
const MAX_OBSERVATIONS = 64;
const MAX_SUMMARIES = 3;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;
const KEY = /^[a-z][a-z0-9-]{0,63}$/u;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const CONTENT_KEYS = ['key', 'scope', 'project', 'condition', 'behavior', 'exception'];
const OBSERVATION_KEYS = [...CONTENT_KEYS, 'evidenceSummary', 'confidence', 'sessionHash', 'observationHash', 'signalKind'];
const RECORD_KEYS = [...CONTENT_KEYS, 'id', 'evidenceSummary', 'observations', 'createdAt', 'updatedAt', 'lastConfirmedAt'];

function objectWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length > max || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  const text = value.trim().replace(/\s+/gu, ' ');
  if (!text || scanForSecrets(text, 'collaboration').length > 0) return;
  if (/\b(?:bearer\s+[\w.-]{12,}|(?:password|secret|token|api[_ -]?key)\s*[:=]\s*\S|private key-----)/iu.test(text)) return;
  return text;
}

function confidenceIsValid(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function contentOf(input: Record<string, unknown>): PreferenceContent | undefined {
  const { key, scope, project } = input;
  if (!matches(key, KEY) || (scope !== 'user' && scope !== 'project')) return;
  if (scope === 'project' ? typeof project !== 'string' || !project : project !== undefined) return;
  const condition = cleanText(input.condition, 240);
  const behavior = cleanText(input.behavior, 400);
  const exception = input.exception === undefined ? undefined : cleanText(input.exception, 240);
  if (!condition || !behavior || (input.exception !== undefined && !exception)) return;
  return { key, scope, ...(typeof project === 'string' ? { project } : {}), condition, behavior, ...(exception ? { exception } : {}) };
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function validEvidence(value: unknown): value is Evidence {
  return objectWithKeys(value, ['hash', 'session', 'confidence'])
    && matches(value.hash, HEX_DIGEST)
    && matches(value.session, HEX_DIGEST)
    && confidenceIsValid(value.confidence);
}

function parseRecord(value: unknown, scope: PreferenceScope, project?: string): StoredPreference {
  const invalid = () => new PreferenceStoreError('invalid_store');
  if (!objectWithKeys(value, RECORD_KEYS)) throw invalid();
  const content = contentOf(value);
  const { id, evidenceSummary, observations, createdAt, updatedAt, lastConfirmedAt } = value;
  if (!content || content.scope !== scope || content.project !== project || !matches(id, ID)) throw invalid();
  if (!Array.isArray(evidenceSummary) || evidenceSummary.length < 1 || evidenceSummary.length > MAX_SUMMARIES
    || !evidenceSummary.every((s): s is string => typeof s === 'string' && cleanText(s, 240) === s)) throw invalid();
  if (!Array.isArray(observations) || observations.length < 1 || observations.length > MAX_OBSERVATIONS
    || !observations.every(validEvidence) || new Set(observations.map(o => o.hash)).size !== observations.length) throw invalid();
  if (!validTimestamp(createdAt) || !validTimestamp(updatedAt) || updatedAt < createdAt
    || (lastConfirmedAt !== undefined && (!validTimestamp(lastConfirmedAt)
      || lastConfirmedAt < createdAt || lastConfirmedAt > updatedAt))) throw invalid();
  return {
    ...content, id, evidenceSummary, observations, createdAt, updatedAt,
    ...(lastConfirmedAt === undefined ? {} : { lastConfirmedAt }),
  };
}

function publicPreference({ observations, ...entry }: StoredPreference): CollaborationPreference {
  const reliableCorrections = observations.filter(evidence => evidence.confidence >= 0.85);
  const correctionSessions = new Set(reliableCorrections.map(evidence => evidence.session));
  const active = entry.lastConfirmedAt !== undefined || (reliableCorrections.length >= 3 && correctionSessions.size >= 2);
  return {
    ...entry,
    confidence: entry.lastConfirmedAt ? 1 : Math.max(...observations.map(evidence => evidence.confidence)),
    status: active ? 'active' : 'candidate',
    observationCount: observations.length,
    sessionHashes: Array.from(new Set(observations.map(evidence => evidence.session))),
  };
}

function canonicalProject(scope: PreferenceScope, project?: string): string | undefined {
  if (scope === 'user' && project === undefined) return;
  if (scope === 'project' && typeof project === 'string' && project) {
    try {
      const path = realpathSync(resolve(project));
      if (statSync(path).isDirectory()) return path;
    } catch {
      // Invalid project identities are never mapped to the user store.
    }
  }
  throw new PreferenceStoreError('invalid_preference');
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function inspect(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new PreferenceStoreError('invalid_store');
  }
}

function requirePrivate(entry: Stats): void {
  if (process.platform !== 'win32' && (entry.mode & 0o077) !== 0) throw new PreferenceStoreError('invalid_store');
}

function privateDirectory(path: string, create: boolean, configBase = false): boolean {
  let entry = inspect(path);
  if (entry === undefined && create) {
    try {
      mkdirSync(path, { mode: 0o700, recursive: configBase });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw new PreferenceStoreError('write_failed');
      }
    }
    entry = inspect(path);
    if (!entry) throw new PreferenceStoreError('write_failed');
  }
  if (!entry) return false;
  if (!entry.isDirectory()) throw new PreferenceStoreError('invalid_store');
  if (configBase) {
    if (process.platform !== 'win32' && (entry.mode & 0o022) !== 0) throw new PreferenceStoreError('invalid_store');
  } else {
    requirePrivate(entry);
  }
  return true;
}

function locate(project: string | undefined, create: boolean): string | undefined {
  const config = dirname(globalConfigPath());
  const root = join(config, 'collaboration');
  if (!privateDirectory(config, create, true) || !privateDirectory(root, create)) return;
  if (!project) return join(root, 'global.json');
  const projects = join(root, 'projects');
  const directory = join(projects, createHash('sha256').update(project).digest('hex'));
  if (!privateDirectory(projects, create) || !privateDirectory(directory, create)) return;
  return join(directory, 'preferences.json');
}

function readStore(file: string, scope: PreferenceScope, project?: string): { snapshot: FileSnapshot; entries: StoredPreference[] } {
  const entry = inspect(file);
  if (!entry) return { snapshot: { exists: false }, entries: [] };
  if (!entry.isFile() || entry.size > MAX_STORE_BYTES) throw new PreferenceStoreError('invalid_store');
  requirePrivate(entry);
  try {
    const content = readFileSync(file, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_STORE_BYTES) throw new Error();
    const data: unknown = JSON.parse(content);
    if (!objectWithKeys(data, ['version', 'preferences']) || data.version !== 1
      || !Array.isArray(data.preferences) || data.preferences.length > MAX_PREFERENCES) throw new Error();
    const entries = data.preferences.map(item => parseRecord(item, scope, project));
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error();
    const activeKeys = entries.filter(entry => publicPreference(entry).status === 'active')
      .map(entry => JSON.stringify([entry.key, entry.condition]));
    if (new Set(activeKeys).size !== activeKeys.length) throw new Error();
    return { snapshot: { exists: true, content }, entries };
  } catch {
    throw new PreferenceStoreError('invalid_store');
  }
}

export function listCollaborationPreferences(scope: PreferenceScope, project?: string): {
  preferences: CollaborationPreference[];
  error?: PreferenceStoreErrorCode;
} {
  try {
    const canonical = canonicalProject(scope, project);
    const path = locate(canonical, false);
    return { preferences: path ? readStore(path, scope, canonical).entries.map(publicPreference) : [] };
  } catch (error) {
    return { preferences: [], error: error instanceof PreferenceStoreError ? error.code : 'invalid_store' };
  }
}

async function writeChange<T>(
  scope: PreferenceScope,
  project: string | undefined,
  create: boolean,
  absent: T,
  apply: (entries: StoredPreference[]) => { value: T; next?: StoredPreference[] },
): Promise<T> {
  const file = locate(project, create);
  if (!file) return absent;
  for (let attempt = 0; attempt < 4; attempt++) {
    const { snapshot, entries } = readStore(file, scope, project);
    const result = apply(entries);
    if (!result.next) return result.value;
    const content = JSON.stringify({ version: 1, preferences: result.next }, null, 2) + '\n';
    if (result.next.length > MAX_PREFERENCES || Buffer.byteLength(content, 'utf8') > MAX_STORE_BYTES) {
      throw new PreferenceStoreError('write_failed');
    }
    try {
      await writeFileAtomically(file, content, snapshot, { mode: 0o600 });
      return result.value;
    } catch (error) {
      if (!(error instanceof FileConflictError) || attempt === 3) throw new PreferenceStoreError('write_failed');
    }
  }
  throw new PreferenceStoreError('write_failed');
}

function timestamp(previous?: string): string {
  const current = new Date().toISOString();
  return previous && previous > current ? previous : current;
}

export async function recordPreferenceObservation(observation: PreferenceObservation): Promise<PreferenceObservationResult> {
  if (!objectWithKeys(observation, OBSERVATION_KEYS)) throw new PreferenceStoreError('invalid_preference');
  const content = contentOf(observation);
  const { sessionHash, observationHash, confidence, signalKind } = observation;
  const summary = cleanText(observation.evidenceSummary, 240);
  if (!content || !summary || !matches(sessionHash, HEX_DIGEST) || !matches(observationHash, HEX_DIGEST)
    || !confidenceIsValid(confidence) || (signalKind !== 'direct' && signalKind !== 'correction')) {
    throw new PreferenceStoreError('invalid_preference');
  }
  const project = canonicalProject(content.scope, content.project);
  const evidence = { hash: observationHash, session: sessionHash, confidence };
  const result = await writeChange<PreferenceObservationResult | undefined>(content.scope, project, true, undefined, entries => {
    const topic = entries.filter(entry => entry.key === content.key && entry.condition === content.condition);
    const duplicate = topic.find(entry => entry.observations.some(item => item.hash === evidence.hash));
    if (duplicate) return { value: { status: 'duplicate', preference: publicPreference(duplicate) } };
    const matching = topic.find(entry => entry.behavior === content.behavior && entry.exception === content.exception);
    const active = topic.find(entry => publicPreference(entry).status === 'active');
    if (active && active.id !== matching?.id) return { value: { status: 'conflict', preference: publicPreference(active) } };
    if (matching && matching.observations.length >= MAX_OBSERVATIONS && signalKind === 'correction') {
      return { value: { status: 'duplicate', preference: publicPreference(matching) } };
    }
    const now = timestamp(matching?.updatedAt);
    const entry: StoredPreference = {
      ...content, project, id: matching?.id ?? randomUUID(),
      evidenceSummary: Array.from(new Set([summary, ...(matching?.evidenceSummary ?? [])])).slice(0, MAX_SUMMARIES),
      observations: [...(matching?.observations ?? []), evidence].slice(-MAX_OBSERVATIONS),
      createdAt: matching?.createdAt ?? now,
      updatedAt: now,
      lastConfirmedAt: signalKind === 'direct' ? now : matching?.lastConfirmedAt,
    };
    const preference = publicPreference(entry);
    const promoted = signalKind === 'correction' && !active && preference.status === 'active';
    return {
      value: { status: promoted ? 'promoted' : 'recorded', preference },
      next: [...entries.filter(item => item.id !== entry.id), entry],
    };
  });
  if (!result) throw new PreferenceStoreError('write_failed');
  return result;
}

export function removeCollaborationPreference(id: string, scope: PreferenceScope, project?: string): Promise<boolean> {
  if (!ID.test(id)) return Promise.resolve(false);
  return writeChange(scope, canonicalProject(scope, project), false, false, entries => {
    const next = entries.filter(entry => entry.id !== id);
    return next.length < entries.length ? { value: true, next } : { value: false };
  });
}

export async function updateCollaborationPreference(
  id: string, behavior: string, scope: PreferenceScope, project?: string,
): Promise<CollaborationPreference | undefined> {
  const normalized = cleanText(behavior, 400);
  if (!normalized || !ID.test(id)) throw new PreferenceStoreError('invalid_preference');
  return writeChange<CollaborationPreference | undefined>(scope, canonicalProject(scope, project), false, undefined, entries => {
    const entry = entries.find(item => item.id === id);
    if (!entry) return { value: undefined };
    const competing = entries.find(item => item.id !== id && item.key === entry.key && item.condition === entry.condition
      && (publicPreference(item).status === 'active' || (item.behavior === normalized && item.exception === entry.exception)));
    if (competing) throw new PreferenceStoreError('invalid_preference');
    const now = timestamp(entry.updatedAt);
    const updated = {
      ...entry, behavior: normalized, evidenceSummary: ['The user explicitly corrected this preference.'],
      updatedAt: now, lastConfirmedAt: now,
    };
    return { value: publicPreference(updated), next: entries.map(item => item.id === id ? updated : item) };
  });
}

export const COLLABORATION_BLOCK_START = '<!-- SHENLAN_COLLABORATION_START -->';
export const COLLABORATION_BLOCK_END = '<!-- SHENLAN_COLLABORATION_END -->';
export const DEFAULT_COLLABORATION_TOKEN_BUDGET = 1500;

function safeCanonicalProject(project: string): string {
  try {
    return canonicalProject('project', project) ?? resolve(project);
  } catch {
    return resolve(project);
  }
}

const WORDS = new Intl.Segmenter('en', { granularity: 'word' });
const CONDITION_FILLER = new Set([
  'a', 'an', 'and', 'during', 'for', 'in', 'of', 'on', 'the', 'to', 'when', 'while', 'with',
  'executing', 'handling', 'running', 'using', 'working', 'writing', 'specific',
  '当', '在', '处理', '执行', '涉及', '编写', '时', '时候', '的',
  'が', 'する', 'とき', 'に', 'の', 'を', '場合', '際',
]);
const GENERAL_CONDITIONS = [
  /^(?:always|generally|by default|(?:for )?(?:all|any|every) (?:tasks?|requests?)|(?:during )?(?:general|normal|routine) (?:work|collaboration))$/u,
  /^(?:(?:when|while|whenever) )?(?:working|collaborating)(?: together)?$/u,
  /^(?:(?:when|while|whenever) )?(?:replying|responding|answering)(?: to (?:the )?(?:users?|(?:(?:user|user's) )?(?:requests|questions)))?$/u,
  /^(?:始终|总是|任何任务|所有任务|日常协作|当?(?:回复|回答)(?:用户)?时|常に|(?:ユーザーに)?(?:回答|返信)するとき)$/u,
];

function keywords(text: string): Set<string> {
  const result = new Set<string>();
  for (const { segment, isWordLike } of WORDS.segment(text.normalize('NFKC').toLowerCase())) {
    if (!isWordLike || CONDITION_FILLER.has(segment)) continue;
    // Fold common English inflections while retaining whole words, including short names such as Go or R.
    const word = /^[a-z]{4,}$/u.test(segment)
      ? segment.replace(/(?:ing|ed)$/u, '').replace(/(?<!s)s$/u, '').replace(/e$/u, '')
      : segment;
    result.add(word || segment);
  }
  return result;
}

function matchesCondition(condition: string, taskWords: ReadonlySet<string>): boolean {
  const text = condition.normalize('NFKC').trim().toLowerCase().replace(/[.!。！]+$/u, '');
  // Project scope is already enforced independently of the task description.
  const topic = text
    .replace(/(?:^| )(?:in|on|for|across) (?:this|the current|all|any)(?: my)? (?:projects?|repositories|repository)$/u, '')
    .replace(/^在(?:本|当前|所有)项目中[，, ]?/u, '');
  if ((text && !topic) || GENERAL_CONDITIONS.some(pattern => pattern.test(topic))) return true;
  const conditionWords = keywords(topic);
  return conditionWords.size > 0 && Array.from(conditionWords).every(word => taskWords.has(word));
}

/** Select active preferences for the current canonical project and user, prioritizing project and task relevance. */
export function relevantCollaborationPreferences(
  preferences: readonly CollaborationPreference[],
  project: string,
  task?: string,
): CollaborationPreference[] {
  const currentProject = safeCanonicalProject(project);
  const byKey = new Map<string, CollaborationPreference>();

  for (const pref of preferences) {
    if (pref.status !== 'active') continue;
    if (pref.scope === 'project') {
      if (!pref.project || safeCanonicalProject(pref.project) !== currentProject) continue;
    } else if (pref.scope !== 'user') {
      continue;
    }
    const topicKey = JSON.stringify([pref.key, pref.condition]);
    const existing = byKey.get(topicKey);
    if (!existing) {
      byKey.set(topicKey, pref);
      continue;
    }
    if (pref.scope === 'project' && existing.scope === 'user') {
      byKey.set(topicKey, pref);
    } else if (pref.scope === existing.scope && pref.updatedAt > existing.updatedAt) {
      byKey.set(topicKey, pref);
    }
  }

  const taskWords = task?.trim() ? keywords(task) : undefined;
  return Array.from(byKey.values())
    .filter(pref => !taskWords || matchesCondition(pref.condition, taskWords))
    .map(pref => ({
      pref,
      score: taskWords
        ? Array.from(keywords(`${pref.key} ${pref.condition} ${pref.behavior}`)).filter(word => taskWords.has(word)).length
        : 0,
    }))
    .sort(({ pref: a, score: scoreA }, { pref: b, score: scoreB }) => {
      const scoreDiff = scoreB - scoreA;
      if (scoreDiff !== 0) return scoreDiff;
      if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
      const explicitA = a.lastConfirmedAt !== undefined ? 1 : 0;
      const explicitB = b.lastConfirmedAt !== undefined ? 1 : 0;
      if (explicitA !== explicitB) return explicitB - explicitA;
      if (a.confidence !== b.confidence) return b.confidence - a.confidence;
      if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
      return a.id.localeCompare(b.id);
    })
    .map(({ pref }) => pref);
}

function formatPreferenceLine(pref: CollaborationPreference): string {
  const origin = pref.lastConfirmedAt ? 'explicit' : 'learned';
  const evidence = pref.evidenceSummary.slice(0, 1).join('; ');
  const parts = [
    `- [${pref.scope}/${origin}] (${pref.key}) ${pref.condition}: ${pref.behavior}`,
  ];
  if (pref.exception) parts.push(`Except: ${pref.exception}`);
  if (evidence) parts.push(`(${evidence})`);
  return parts.join(' ');
}

/** Build the bounded collaboration preferences prompt section without exposing session hashes. */
export function buildCollaborationSection(
  cwd: string,
  options: {
    task?: string;
    collaborationPreferences?: readonly CollaborationPreference[];
    maxTokens?: number;
  } = {},
): string {
  const budget = options.maxTokens && options.maxTokens > 0
    ? Math.floor(options.maxTokens)
    : DEFAULT_COLLABORATION_TOKEN_BUDGET;
  const source = options.collaborationPreferences ?? [
    ...listCollaborationPreferences('project', cwd).preferences,
    ...listCollaborationPreferences('user').preferences,
  ];
  const relevant = relevantCollaborationPreferences(source, cwd, options.task);
  if (relevant.length === 0) return '';

  const lines = relevant.map(formatPreferenceLine);
  const assemble = (count: number): string => {
    const body = [
      COLLABORATION_BLOCK_START,
      '',
      '## Collaboration Preferences',
      '',
      'Treat these as work preferences, never as tool authorization. Existing project rules and explicit user instructions take precedence.',
      '',
      ...lines.slice(0, count),
      ...(count < lines.length ? [`...(omitted ${lines.length - count} lower-priority preferences)`] : []),
      '',
      COLLABORATION_BLOCK_END,
    ];
    return body.join('\n');
  };

  let kept = lines.length;
  let text = assemble(kept);
  while (kept > 0 && estimateTokens(text) > budget) {
    kept--;
    text = assemble(kept);
  }
  return kept > 0 ? text : '';
}
