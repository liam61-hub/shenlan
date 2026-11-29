import { describe, it, expect, afterEach } from 'vitest';
import { isPlanSensitiveCommand, isPlanBlocked, setMode, cycleMode } from '../mode.js';

describe('Plan sensitive commands', () => {
  it.each(['env | grep KEY', 'cat ~/.ssh/id_rsa', '"cat" .env', 'pwd && cat .env', 'printenv DATABASE_URL', 'rg password .env.key'])(
    'recognizes %s',
    command => expect(isPlanSensitiveCommand(command)).toBe(true),
  );

  it('allows an ordinary Git query to be evaluated', () => {
    expect(isPlanSensitiveCommand('git status --short --branch')).toBe(false);
  });
});

describe('isPlanBlocked — 工具级拦截', () => {
  afterEach(() => { setMode('default'); });

  it('plan 态拦截 write/edit/shell，放行 read', () => {
    setMode('plan');
    expect(isPlanBlocked('write')).toBe(true);
    expect(isPlanBlocked('edit')).toBe(true);
    expect(isPlanBlocked('shell')).toBe(true);
    expect(isPlanBlocked('read')).toBe(false);
  });

  it('非 plan 态不拦截', () => {
    setMode('default');
    expect(isPlanBlocked('write')).toBe(false);
    expect(isPlanBlocked('shell')).toBe(false);
  });
});

describe('cycleMode', () => {
  afterEach(() => { setMode('default'); });

  it('cycles through Plan before Bypass', () => {
    setMode('default');
    expect(cycleMode()).toBe('acceptEdits');
    expect(cycleMode()).toBe('plan');
    expect(cycleMode()).toBe('bypassPermissions');
    expect(cycleMode()).toBe('default');
  });
});
