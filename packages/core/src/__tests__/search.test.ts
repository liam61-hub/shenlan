import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGrepArgs, runCodeSearch } from '../tools/search.js';

describe('search tool (rg / grep -E fallback)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shenlan-search-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'target', 'debug'), { recursive: true });
    writeFileSync(join(dir, 'src', 'metrics.rs'), 'pub struct CacheZone {}\npub fn render_prometheus() {}\n');
    writeFileSync(join(dir, 'src', 'notes.md'), 'CacheZone notes\n');
    writeFileSync(join(dir, 'target', 'debug', 'artifact.rs'), 'pub struct CacheZone {}\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('supports extended regex alternation (|) in grep fallback and excludes target/', async () => {
    const res = await runCodeSearch({
      pattern: 'CacheZone|render_prometheus',
      path: dir,
      glob: '*.rs',
      outputMode: 'content',
    });
    expect(res.isError).toBe(false);
    expect(res.content).toContain('CacheZone');
    expect(res.content).toContain('render_prometheus');
    expect(res.content).not.toContain('target');
    expect(res.content).not.toContain('notes.md');
  });

  it('supports searching a single file directly with extended regex', async () => {
    const res = await runCodeSearch({
      pattern: 'render_prometheus|missing_symbol',
      path: join(dir, 'src', 'metrics.rs'),
      outputMode: 'content',
    });
    expect(res.isError).toBe(false);
    expect(res.content).toContain('render_prometheus');
  });

  it('respects files_with_matches and count output modes', async () => {
    const filesRes = await runCodeSearch({
      pattern: 'CacheZone|render_prometheus',
      path: join(dir, 'src'),
      glob: '*.rs',
      outputMode: 'files_with_matches',
    });
    expect(filesRes.isError).toBe(false);
    expect(filesRes.content).toContain('metrics.rs');
    expect(filesRes.content).not.toContain('pub struct');

    const countRes = await runCodeSearch({
      pattern: 'CacheZone|render_prometheus',
      path: join(dir, 'src', 'metrics.rs'),
      outputMode: 'count',
    });
    expect(countRes.isError).toBe(false);
    expect(countRes.content.trim()).toBe('2');
  });

  it('returns (no matches) without isError when nothing matches', async () => {
    const res = await runCodeSearch({
      pattern: 'definitely_not_present_xyz',
      path: join(dir, 'src'),
      outputMode: 'content',
    });
    expect(res).toEqual({ content: '(no matches)', isError: false });
  });

  it('surfaces timeout/execution errors instead of disguising them as (no matches)', async () => {
    const res = await runCodeSearch(
      { pattern: 'foo', path: dir, outputMode: 'content' },
      undefined,
      async () => ({ kind: 'error', message: 'Search timed out after 30s — narrow path or glob and retry' }),
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain('timed out');
  });

  it('builds grep -E args with excluded build directories for directory searches', () => {
    const dirArgs = buildGrepArgs('a|b', 'src', 'files_with_matches', '*.rs', false);
    expect(dirArgs).toContain('-E');
    expect(dirArgs).toContain('-l');
    expect(dirArgs).toContain('--exclude-dir=target');
    expect(dirArgs).toContain('--exclude-dir=node_modules');
    expect(dirArgs).toContain('--include=*.rs');

    const fileArgs = buildGrepArgs('a|b', 'src/a.rs', 'content', undefined, true);
    expect(fileArgs).toContain('-E');
    expect(fileArgs).not.toContain('-r');
  });
});
