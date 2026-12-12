import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  createDownloadProgressPathApproval,
  createDownloadProgressTracker,
  hasInvalidDownloadProgressPath,
  hasInvalidCanonicalDownloadPath,
  hasRemoteDownloadPathRedirect,
  prepareFileDownloadMonitor,
  resolveDownloadProgressConfirmationPath,
  verifyDownloadProgressPathApproval,
} from '../download-progress.js';

const sample = (bytes: number, fileId = 'file', modifiedAt = 0) => ({ bytes, fileId, modifiedAt });

describe('download progress measurements', () => {
  it('uses file bytes even when the process has not written output', () => {
    const receive = createDownloadProgressTracker(8_000_000);
    expect(receive(sample(0), 0).bytesPerSecond).toBeNull();
    expect(receive(sample(2_000_000), 30_000)).toEqual({
      state: 'downloading', observedBytes: 2_000_000, expectedBytes: 8_000_000, bytesPerSecond: 2_000_000 / 30,
    });
    expect(receive(sample(8_000_000), 60_000)).toMatchObject({ state: 'downloading', observedBytes: 8_000_000 });
  });

  it('distinguishes sustained slow transfer from a transfer that stops advancing', () => {
    const receive = createDownloadProgressTracker();
    receive(sample(0), 0);
    expect(receive(sample(660_000), 30_000).state).toBe('downloading');
    expect(receive(sample(1_320_000), 60_000).state).toBe('downloading');
    expect(receive(sample(1_980_000), 90_000).state).toBe('slow');
    expect(receive(sample(1_980_000), 209_000).state).toBe('slow');
    expect(receive(sample(1_980_000), 210_000).state).toBe('stalled');
    expect(receive(sample(7_000_000), 240_000).state).toBe('downloading');
  });

  it('counts zero-growth intervals in the slow window for intermittent downloads', () => {
    const receive = createDownloadProgressTracker();
    receive(sample(0), 0);
    expect(receive(sample(0), 30_000).state).toBe('downloading');
    expect(receive(sample(1), 60_000).state).toBe('downloading');
    expect(receive(sample(1), 90_000).state).toBe('slow');
  });

  it('does not infer downloaded bytes or a stall from a preallocated file with write activity', () => {
    const receive = createDownloadProgressTracker(1000);
    receive(sample(1000, 'file', 0), 0);
    expect(receive(sample(1000, 'file', 30_000), 30_000)).toEqual({
      state: 'downloading', observedBytes: 1000, expectedBytes: 1000, bytesPerSecond: null,
    });
    expect(receive(sample(1000, 'file', 150_000), 150_000).state).toBe('downloading');
  });

  it('never infers progress or a stall while the file is missing', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 600_000 }), at => {
      const receive = createDownloadProgressTracker();
      receive(sample(182), 0);
      expect(receive(null, at)).toEqual({ state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null });
      expect(receive(sample(182), at + 130_000).state).toBe('downloading');
    }));
  });

  it('starts a new measurement when the file is replaced or truncated', () => {
    fc.assert(fc.property(fc.nat(), fc.nat(), (initial, replacement) => {
      const receive = createDownloadProgressTracker();
      receive(sample(initial), 0);
      receive(sample(initial), 130_000);
      expect(receive(sample(replacement, 'replacement'), 160_000)).toMatchObject({ state: 'downloading', bytesPerSecond: null });
      expect(receive(sample(0, 'replacement'), 170_000)).toMatchObject({ state: 'downloading', bytesPerSecond: null });
    }));
  });

  it('computes a nonnegative rate from measured file growth and elapsed time', () => {
    fc.assert(fc.property(fc.nat(1_000_000), fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 1000, max: 30_000 }), (initial, growth, elapsed) => {
      const receive = createDownloadProgressTracker();
      receive(sample(initial), 0);
      expect(receive(sample(initial + growth), elapsed)).toMatchObject({
        state: 'downloading', observedBytes: initial + growth, expectedBytes: null, bytesPerSecond: growth / (elapsed / 1000),
      });
    }));
  });
});

describe('download progress metadata', () => {
  it('prepares an exact consent path without probing the filesystem and rejects remote roots', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-consent-'));
    try {
      expect(resolveDownloadProgressConfirmationPath({ file_path: 'download.part' }, directory))
        .toBe(join(directory, 'download.part'));
      expect(resolveDownloadProgressConfirmationPath(
        { file_path: 'download.part' }, 'C:\\work', 'win32',
      )).toBe('C:\\work\\download.part');
      expect(resolveDownloadProgressConfirmationPath(
        { file_path: 'download.part' }, '\\\\server\\share', 'win32',
      )).toBeUndefined();
      expect(resolveDownloadProgressConfirmationPath(
        { file_path: '\\\\server\\share\\download.part' }, 'C:\\work', 'win32',
      )).toBeUndefined();
      expect(resolveDownloadProgressConfirmationPath(
        { file_path: 'download.part' }, '/', 'linux',
      )).toBe('/download.part');
      expect(resolveDownloadProgressConfirmationPath(
        { file_path: 'download.part' }, 'C:\\', 'win32',
      )).toBe('C:\\download.part');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('detects a remote symlink target before resolving a child path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-remote-link-'));
    const remote = join(directory, 'remote');
    const localAlias = join(directory, 'local-alias');
    const nestedAlias = join(directory, 'nested-alias');
    const backslashAlias = join(directory, 'name\\with-backslash');
    const ambiguousAlias = join(directory, 'ambiguous-parent');
    try {
      symlinkSync('//server/share', remote);
      symlinkSync(remote, localAlias);
      symlinkSync(localAlias, nestedAlias);
      symlinkSync('//server/share', backslashAlias);
      symlinkSync(`${remote}/../share`, ambiguousAlias);
      expect(hasRemoteDownloadPathRedirect(join(remote, 'download.part'))).toBe(true);
      expect(hasRemoteDownloadPathRedirect(join(nestedAlias, 'download.part'))).toBe(true);
      expect(hasRemoteDownloadPathRedirect(join(backslashAlias, 'download.part'))).toBe(true);
      expect(hasRemoteDownloadPathRedirect(join(ambiguousAlias, 'download.part'))).toBe(true);
      expect(createDownloadProgressPathApproval({ file_path: join(remote, 'download.part') }, directory)).toBeUndefined();
      expect(createDownloadProgressPathApproval({ file_path: join(nestedAlias, 'download.part') }, directory)).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('invalidates sampling before following a replaced parent into a remote link', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-parent-redirect-'));
    const parent = join(directory, 'parent');
    const savedParent = join(directory, 'saved-parent');
    mkdirSync(parent);
    const metadata = { file_path: join(parent, 'download.part') };
    const approval = createDownloadProgressPathApproval(metadata, directory);
    const monitor = prepareFileDownloadMonitor(metadata, directory, approval);
    try {
      expect(monitor).toBeDefined();
      await monitor?.currentProgress();
      renameSync(parent, savedParent);
      symlinkSync('//server/share', parent);

      await expect(monitor?.currentProgress()).resolves.toMatchObject({
        state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects traversal through missing or non-directory components before pinning a normalized target', () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'shenlan-download-traversal-')));
    const nested = join(directory, 'nested');
    const file = join(directory, 'regular-file');
    mkdirSync(nested);
    writeFileSync(file, 'data');
    try {
      expect(hasRemoteDownloadPathRedirect(`${directory}/missing/../artifact`)).toBe(true);
      expect(hasRemoteDownloadPathRedirect(`${file}/../artifact`)).toBe(true);
      expect(hasRemoteDownloadPathRedirect(`${nested}/../artifact`)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects ambiguous Windows drive-relative paths and alternate data streams', () => {
    expect(hasInvalidDownloadProgressPath('C:download.part', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('C:', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('\\download.part', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('/download.part', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath(':stream', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('download:stream', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('C:\\work\\download.part:secret', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('K:\\work\\download.part', 'win32')).toBe(true);
    expect(hasInvalidDownloadProgressPath('C:\\work\\download.part', 'win32')).toBe(false);
    expect(hasInvalidCanonicalDownloadPath('\\\\?\\C:\\work\\download.part', 'win32')).toBe(false);
    expect(hasInvalidCanonicalDownloadPath('\\\\?\\K:\\work\\download.part', 'win32')).toBe(true);
    expect(hasInvalidCanonicalDownloadPath('\\\\?\\UNC\\server\\share\\download.part', 'win32')).toBe(true);
    expect(hasInvalidCanonicalDownloadPath('\\\\server\\share\\download.part', 'win32')).toBe(true);
  });

  it.each([
    { file_path: '' },
    { file_path: 'download', total_bytes: 0 },
    { file_path: 'download', total_bytes: Number.MAX_SAFE_INTEGER + 1 },
    { file_path: 'bad\npath' },
  ])('rejects invalid telemetry metadata %#', input => {
    expect(createDownloadProgressPathApproval(input, process.cwd())).toBeUndefined();
  });

  it('rejects file paths with a trailing separator whether the target exists or not', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-trailing-separator-'));
    const existingFile = join(directory, 'existing.part');
    const missingFile = join(directory, 'missing.part');
    writeFileSync(existingFile, 'data');
    try {
      for (const filePath of [existingFile, missingFile]) {
        expect(resolveDownloadProgressConfirmationPath({ file_path: filePath + sep }, directory)).toBeUndefined();
        expect(createDownloadProgressPathApproval({ file_path: filePath + sep }, directory)).toBeUndefined();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('accepts a local directory symlink whose target has a trailing separator', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-directory-alias-'));
    const targetDirectory = join(directory, 'target');
    const aliasDirectory = join(directory, 'alias');
    mkdirSync(targetDirectory);
    try {
      symlinkSync(targetDirectory + sep, aliasDirectory, 'dir');
      const metadata = { file_path: join(aliasDirectory, 'download.part') };
      expect(hasRemoteDownloadPathRedirect(metadata.file_path)).toBe(false);
      expect(createDownloadProgressPathApproval(metadata, directory)).toBeDefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires an opaque per-call approval and pins the exact canonical target', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-approval-'));
    const target = join(directory, 'download.part');
    try {
      const metadata = { file_path: target, total_bytes: 1000 };
      expect(prepareFileDownloadMonitor(metadata, directory)).toBeUndefined();
      const approval = createDownloadProgressPathApproval(metadata, directory);
      expect(approval?.path.endsWith('download.part')).toBe(true);
      expect(verifyDownloadProgressPathApproval(approval, metadata, directory)).toBe(true);
      expect(prepareFileDownloadMonitor(metadata, directory, approval)).toBeDefined();
      expect(verifyDownloadProgressPathApproval(approval, { ...metadata, file_path: join(directory, 'other.part') }, directory)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('allows an external target only with an approval object bound to that exact path', () => {
    const commandDirectory = mkdtempSync(join(tmpdir(), 'shenlan-command-dir-'));
    const externalDirectory = mkdtempSync(join(tmpdir(), 'shenlan-external-download-'));
    try {
      const metadata = { file_path: join(externalDirectory, 'download.part') };
      expect(prepareFileDownloadMonitor(metadata, commandDirectory)).toBeUndefined();
      const approval = createDownloadProgressPathApproval(metadata, commandDirectory);
      expect(approval?.path.endsWith('download.part')).toBe(true);
      expect(prepareFileDownloadMonitor(metadata, commandDirectory, approval)).toBeDefined();
      expect(verifyDownloadProgressPathApproval(
        approval,
        { file_path: join(externalDirectory, 'other.part') },
        commandDirectory,
      )).toBe(false);
    } finally {
      rmSync(commandDirectory, { recursive: true, force: true });
      rmSync(externalDirectory, { recursive: true, force: true });
    }
  });

  it('rejects protected files, final symlinks, and parent replacement after approval', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-path-'));
    const protectedDirectory = join(directory, '.ssh');
    mkdirSync(protectedDirectory);
    writeFileSync(join(protectedDirectory, 'id_rsa'), 'key');
    writeFileSync(join(directory, 'actual.part'), 'data');
    let symlinkCreated = false;
    try {
      expect(createDownloadProgressPathApproval({ file_path: join(protectedDirectory, 'id_rsa') }, directory)).toBeUndefined();
      try {
        symlinkSync(join(directory, 'actual.part'), join(directory, 'link.part'));
        symlinkCreated = true;
      } catch (error) {
        if (process.platform !== 'win32') throw error;
      }
      if (symlinkCreated) {
        expect(createDownloadProgressPathApproval({ file_path: join(directory, 'link.part') }, directory)).toBeUndefined();
      }

      const parent = join(directory, 'parent');
      const saved = join(directory, 'saved-parent');
      mkdirSync(parent);
      const metadata = { file_path: join(parent, 'download.part') };
      const approval = createDownloadProgressPathApproval(metadata, directory);
      expect(approval).toBeDefined();
      renameSync(parent, saved);
      mkdirSync(parent);
      expect(verifyDownloadProgressPathApproval(approval, metadata, directory)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects replacement of an existing target after the user confirms it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shenlan-download-file-identity-'));
    const target = join(directory, 'download.part');
    const original = join(directory, 'download.original');
    try {
      writeFileSync(target, 'original');
      const metadata = { file_path: target };
      const approval = createDownloadProgressPathApproval(metadata, directory);
      expect(approval).toBeDefined();
      const monitor = prepareFileDownloadMonitor(metadata, directory, approval);
      expect(await monitor?.currentProgress()).toMatchObject({ state: 'downloading', observedBytes: 8 });
      renameSync(target, original);
      writeFileSync(target, 'replacement');
      expect(verifyDownloadProgressPathApproval(approval, metadata, directory)).toBe(false);
      await expect(monitor?.currentProgress()).resolves.toMatchObject({
        state: 'unknown', observedBytes: null, expectedBytes: null, bytesPerSecond: null,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
