import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, posix, resolve, sep, win32 } from 'node:path';
import { isProtectedPath } from './security.js';

const SLOW_WINDOW_MS = 90_000;
const STALL_WINDOW_MS = 120_000;
const MINIMUM_RATE_BYTES_PER_SECOND = 32_000;

export interface DownloadProgress {
  state: 'unknown' | 'downloading' | 'slow' | 'stalled';
  observedBytes: number | null;
  expectedBytes: number | null;
  bytesPerSecond: number | null;
}

export interface DownloadProgressSample {
  bytes: number;
  fileId: string;
  modifiedAt: number;
}

export interface DownloadProgressMetadata {
  file_path: string;
  total_bytes?: number;
}

declare const downloadProgressPathApproval: unique symbol;
export interface DownloadProgressPathApproval {
  readonly path: string;
  readonly [downloadProgressPathApproval]: true;
}

interface PathCandidate {
  path: string;
  cwd: string;
  parent: string;
  parentDev: string;
  parentIno: string;
  targetDev?: string;
  targetIno?: string;
  requestPath: string;
}

const approvedPaths = new WeakMap<object, PathCandidate>();

function nativeRealPath(path: string): string {
  return realpathSync.native(path);
}

export function hasInvalidDownloadProgressPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalized = path.replace(/\\/g, '/');
  const windowsPathContent = /^[A-Za-z]:[\\/]/u.test(path) ? path.slice(2) : path;
  return /[\u0000-\u001f\u007f]/u.test(path)
    || normalized.startsWith('//')
    || (platform !== 'win32' && (/^[a-z]:/iu.test(path) || path.startsWith('\\')))
    || (platform === 'win32' && (
      /^[\\/]/u.test(path) || /^[A-Za-z]:(?![\\/])/u.test(path) || windowsPathContent.includes(':')
    ))
    || /^\/(?:dev|proc|sys)(?:\/|$)/iu.test(normalized);
}

function hasTrailingDownloadFileSeparator(path: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /[\\/]$/u.test(path) : path.endsWith('/');
}

export function hasInvalidCanonicalDownloadPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    const extendedDrivePath = path.match(/^\\\\\?\\([A-Za-z]:\\.*)$/u)?.[1];
    if (extendedDrivePath) return hasInvalidDownloadProgressPath(extendedDrivePath, platform);
  }
  return hasInvalidDownloadProgressPath(path, platform);
}

function isBuiltinProtectedPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  return segments.some(segment => [
    '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker',
  ].includes(segment))
    || normalized.includes('/.config/gh/')
    || segments.some(segment => /^\.env(?:\.|$)/u.test(segment))
    || segments.some(segment => /^(?:id_rsa|id_ed25519|credentials|secrets\.json)$/u.test(segment));
}

export function resolveDownloadProgressConfirmationPath(
  metadata: unknown,
  commandCwd: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return;
  const value = metadata as Record<string, unknown>;
  if (typeof value.file_path !== 'string' || value.file_path.trim() === ''
    || hasInvalidDownloadProgressPath(value.file_path, platform)
    || hasTrailingDownloadFileSeparator(value.file_path, platform)) return;
  if (value.total_bytes !== undefined && (!Number.isSafeInteger(value.total_bytes) || (value.total_bytes as number) <= 0)) return;
  if (hasInvalidDownloadProgressPath(commandCwd, platform)) return;

  const pathApi = platform === 'win32' ? win32 : posix;
  const cwd = pathApi.resolve(commandCwd);
  if (hasInvalidCanonicalDownloadPath(cwd, platform)) return;
  const absolute = pathApi.isAbsolute(value.file_path);
  const target = absolute
    ? pathApi.resolve(value.file_path)
    : pathApi.resolve(cwd, value.file_path);
  if (hasInvalidCanonicalDownloadPath(target, platform) || isBuiltinProtectedPath(target)) return;
  return target;
}

export function hasRemoteDownloadPathRedirect(path: string): boolean {
  const visit = (candidate: string, ancestors: Set<string>, depth: number): boolean => {
    if (depth > 32 || hasInvalidDownloadProgressPath(candidate)) return true;
    const absolutePath = isAbsolute(candidate) ? candidate : resolve('.');
    const root = parse(absolutePath).root;
    if (!root) return true;
    let current = isAbsolute(candidate) ? root : absolutePath;
    let followedLink = false;
    const components = isAbsolute(candidate) ? candidate.slice(root.length) : candidate;
    const separatorPattern = sep === '\\' ? /[\\/]+/u : /\/+/u;
    const segments = components.split(separatorPattern).filter(Boolean);
    let currentIsDirectory = true;
    for (const [index, segment] of segments.entries()) {
      if (segment === '.') {
        if (!currentIsDirectory) return true;
        continue;
      }
      if (segment === '..') {
        if (followedLink || !currentIsDirectory) return true;
        current = dirname(current);
        currentIsDirectory = true;
        continue;
      }
      current = join(current, segment);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(current);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT' || index < segments.length - 1;
      }
      currentIsDirectory = stat.isDirectory() || stat.isSymbolicLink();
      if (!stat.isSymbolicLink()) continue;
      followedLink = true;
      if (process.platform === 'win32' || ancestors.has(current)) return true;
      let link: string;
      try {
        link = readlinkSync(current);
      } catch {
        return true;
      }
      if (hasInvalidCanonicalDownloadPath(link) || link.split(sep).includes('..')) return true;
      const destination = isAbsolute(link) ? resolve(link) : resolve(dirname(current), link);
      if (hasInvalidCanonicalDownloadPath(destination)) return true;
      ancestors.add(current);
      const hasRemoteTarget = visit(destination, ancestors, depth + 1);
      ancestors.delete(current);
      if (hasRemoteTarget) return true;
    }
    return false;
  };

  return visit(path, new Set(), 0);
}

function inspectPath(metadata: unknown, commandCwd: string): PathCandidate | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return;
  const value = metadata as Record<string, unknown>;
  if (typeof value.file_path !== 'string' || value.file_path.trim() === ''
    || hasInvalidDownloadProgressPath(value.file_path)
    || hasTrailingDownloadFileSeparator(value.file_path, process.platform)) return;
  if (value.total_bytes !== undefined && (!Number.isSafeInteger(value.total_bytes) || (value.total_bytes as number) <= 0)) return;

  try {
    const requestedCwd = resolve(commandCwd);
    if (hasRemoteDownloadPathRedirect(requestedCwd)) return;
    const cwd = nativeRealPath(requestedCwd);
    if (hasInvalidCanonicalDownloadPath(cwd)) return;
    const requestedTarget = isAbsolute(value.file_path)
      ? resolve(value.file_path)
      : resolve(cwd, value.file_path);
    if (hasInvalidCanonicalDownloadPath(requestedTarget)) return;
    const rawTarget = isAbsolute(value.file_path)
      ? value.file_path
      : `${cwd}${cwd.endsWith(sep) ? '' : sep}${value.file_path}`;
    if (hasRemoteDownloadPathRedirect(rawTarget)) return;
    const requestedParent = dirname(requestedTarget);
    if (hasRemoteDownloadPathRedirect(requestedParent)) return;
    const parent = nativeRealPath(requestedParent);
    if (hasInvalidCanonicalDownloadPath(parent)) return;
    const parentStat = lstatSync(parent, { bigint: true });
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return;

    let target = join(parent, basename(requestedTarget));
    if (hasInvalidCanonicalDownloadPath(target)) return;
    let targetDev: string | undefined;
    let targetIno: string | undefined;
    let targetStat: ReturnType<typeof lstatSync> | undefined;
    try {
      targetStat = lstatSync(target, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    if (targetStat) {
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) return;
      try {
        const canonicalTarget = nativeRealPath(target);
        if (hasInvalidCanonicalDownloadPath(canonicalTarget)) return;
        const canonicalStat = lstatSync(canonicalTarget, { bigint: true });
        if (canonicalStat.isSymbolicLink() || !canonicalStat.isFile()
          || String(canonicalStat.dev) !== String(targetStat.dev)
          || String(canonicalStat.ino) !== String(targetStat.ino)
          || nativeRealPath(dirname(canonicalTarget)) !== parent) return;
        targetDev = String(canonicalStat.dev);
        targetIno = String(canonicalStat.ino);
        target = canonicalTarget;
      } catch {
        return;
      }
    }

    if (isBuiltinProtectedPath(target) || isProtectedPath(target).blocked) return;
    return {
      path: target,
      cwd,
      parent,
      parentDev: String(parentStat.dev),
      parentIno: String(parentStat.ino),
      ...(targetDev && targetIno ? { targetDev, targetIno } : {}),
      requestPath: value.file_path,
    };
  } catch {
    return;
  }
}

function samePinnedParent(candidate: PathCandidate): boolean {
  try {
    if (hasRemoteDownloadPathRedirect(candidate.parent)) return false;
    const parentStat = lstatSync(candidate.parent, { bigint: true });
    return parentStat.isDirectory()
      && !parentStat.isSymbolicLink()
      && !hasInvalidCanonicalDownloadPath(candidate.parent)
      && nativeRealPath(candidate.parent) === candidate.parent
      && String(parentStat.dev) === candidate.parentDev
      && String(parentStat.ino) === candidate.parentIno;
  } catch {
    return false;
  }
}

export function createDownloadProgressPathApproval(
  metadata: unknown,
  commandCwd: string,
): DownloadProgressPathApproval | undefined {
  const candidate = inspectPath(metadata, commandCwd);
  if (!candidate) return;
  const approval = Object.freeze({ path: candidate.path }) as DownloadProgressPathApproval;
  approvedPaths.set(approval, candidate);
  return approval;
}

export function verifyDownloadProgressPathApproval(
  approval: DownloadProgressPathApproval | undefined,
  metadata: unknown,
  commandCwd: string,
): boolean {
  if (!approval || typeof approval !== 'object') return false;
  const pinned = approvedPaths.get(approval);
  if (!pinned || !samePinnedParent(pinned)) return false;
  const current = inspectPath(metadata, commandCwd);
  return !!current
    && current.requestPath === pinned.requestPath
    && current.cwd === pinned.cwd
    && current.path === pinned.path
    && current.parent === pinned.parent
    && current.parentDev === pinned.parentDev
    && current.parentIno === pinned.parentIno
    && current.targetDev === pinned.targetDev
    && current.targetIno === pinned.targetIno;
}

export function createDownloadProgressTracker(expectedBytes?: number) {
  let fileId: string | undefined;
  let previousBytes: number | undefined;
  let previousModifiedAt: number | undefined;
  let lastActivityAt: number | undefined;
  let samples: Array<{ at: number; bytes: number }> = [];

  return (sample: DownloadProgressSample | null, now: number): DownloadProgress => {
    if (!sample || !Number.isSafeInteger(sample.bytes) || sample.bytes < 0 || !Number.isFinite(now)) {
      fileId = undefined;
      previousBytes = undefined;
      previousModifiedAt = undefined;
      lastActivityAt = undefined;
      samples = [];
      return { state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null };
    }

    const replaced = fileId !== sample.fileId;
    const truncated = !replaced && previousBytes !== undefined && sample.bytes < previousBytes;
    if (replaced || truncated || samples.length === 0) {
      fileId = sample.fileId;
      previousBytes = sample.bytes;
      previousModifiedAt = sample.modifiedAt;
      lastActivityAt = now;
      samples = [{ at: now, bytes: sample.bytes }];
      return {
        state: 'downloading', observedBytes: sample.bytes,
        expectedBytes: expectedBytes ?? null, bytesPerSecond: null,
      };
    }

    if (sample.bytes > previousBytes! || sample.modifiedAt !== previousModifiedAt) lastActivityAt = now;
    samples.push({ at: now, bytes: sample.bytes });
    while (samples.length > 1 && samples[1]!.at <= now - SLOW_WINDOW_MS) samples.shift();
    const baseline = samples[0]!;
    const elapsedMs = Math.max(0, now - baseline.at);
    const growth = Math.max(0, sample.bytes - baseline.bytes);
    const bytesPerSecond = elapsedMs > 0 && growth > 0 ? growth / (elapsedMs / 1000) : null;
    const stalled = lastActivityAt !== undefined && now - lastActivityAt >= STALL_WINDOW_MS;
    const noRecentFileActivity = lastActivityAt !== undefined && now - lastActivityAt >= SLOW_WINDOW_MS;
    const slow = !stalled && elapsedMs >= SLOW_WINDOW_MS
      && (bytesPerSecond === null ? noRecentFileActivity : bytesPerSecond < MINIMUM_RATE_BYTES_PER_SECOND);
    previousBytes = sample.bytes;
    previousModifiedAt = sample.modifiedAt;

    return {
      state: stalled ? 'stalled' : slow ? 'slow' : 'downloading',
      observedBytes: sample.bytes,
      expectedBytes: expectedBytes ?? null,
      bytesPerSecond,
    };
  };
}

export interface FileDownloadMonitor {
  currentProgress(): Promise<DownloadProgress>;
  readProgress(): Promise<DownloadProgress>;
}

export function prepareFileDownloadMonitor(
  metadata: unknown,
  commandCwd: string,
  approval?: DownloadProgressPathApproval,
): FileDownloadMonitor | undefined {
  if (!verifyDownloadProgressPathApproval(approval, metadata, commandCwd)) return;
  const candidate = approvedPaths.get(approval!);
  if (!candidate) return;
  const value = metadata as DownloadProgressMetadata;
  const tracker = createDownloadProgressTracker(value.total_bytes);
  let fileId = candidate.targetDev && candidate.targetIno
    ? `${candidate.targetDev}:${candidate.targetIno}` : undefined;
  let invalidated = false;

  const unknownProgress = () => tracker(null, performance.now());
  const invalidate = () => {
    invalidated = true;
    return unknownProgress();
  };

  const readProgress = async (): Promise<DownloadProgress> => {
    if (invalidated) return unknownProgress();
    if (!samePinnedParent(candidate)) return invalidate();
    let sample: DownloadProgressSample | null = null;
    try {
      const initialStat = lstatSync(candidate.path, { bigint: true });
      if (initialStat.isSymbolicLink() || !initialStat.isFile()) return invalidate();
      const currentPath = nativeRealPath(candidate.path);
      if (hasInvalidCanonicalDownloadPath(currentPath) || currentPath !== candidate.path) return invalidate();
      const stat = lstatSync(currentPath, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isFile()
        || String(stat.dev) !== String(initialStat.dev)
        || String(stat.ino) !== String(initialStat.ino)
        || !samePinnedParent(candidate)) return invalidate();
      if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return invalidate();
      const id = `${stat.dev}:${stat.ino}`;
      if (fileId !== undefined && id !== fileId) return invalidate();
      fileId = id;
      sample = { bytes: Number(stat.size), fileId: id, modifiedAt: Number(stat.mtimeMs) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return unknownProgress();
    }
    return tracker(sample, performance.now());
  };

  return {
    currentProgress: readProgress,
    readProgress,
  };
}

export function formatDownloadProgress(progress: DownloadProgress): string {
  const expected = progress.expectedBytes === null ? '' : ` / ${progress.expectedBytes}`;
  const observed = progress.observedBytes === null ? 'file size unknown' : `observed size ${progress.observedBytes}${expected} bytes`;
  const rate = progress.bytesPerSecond === null ? '' : `, ${Math.round(progress.bytesPerSecond)} B/s file growth`;
  return `Download progress: ${progress.state}, ${observed}${rate}`;
}
