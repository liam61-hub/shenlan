import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEffectivePrices, isPriceTableExpired, resetPrices } from '../pricing.js';

describe('isPriceTableExpired', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shenlan-expiry-'));
    process.env.SHENLAN_CONFIG_DIR = dir;
    resetPrices();
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SHENLAN_CONFIG_DIR;
    resetPrices();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('returns boolean', () => {
    const result = isPriceTableExpired();
    expect(typeof result).toBe('boolean');
  });

  it.each([[90, false], [91, true]] as const)('evaluates a %d-day-old price table', (age, expired) => {
    const latest = Math.max(...getEffectivePrices()
      .map(price => Date.parse(price.effectiveDate)).filter(Number.isFinite));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(latest + age * 86_400_000));
    expect(isPriceTableExpired()).toBe(expired);
  });
});
