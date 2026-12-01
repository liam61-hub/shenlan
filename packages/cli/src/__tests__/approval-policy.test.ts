import { describe, expect, it } from 'vitest';
import { commandGrant, commandMatchesGrant } from '../approval-policy.js';

describe('approval policy', () => {
  it('never grants a command prefix for compound or appended commands', () => {
    const stable = commandGrant('git status --short');
    expect(stable.family).toBe(true);
    expect(commandMatchesGrant('git status --porcelain=v1', stable)).toBe(true);
    expect(commandMatchesGrant('git status --short && echo unsafe', stable)).toBe(false);

    const exact = commandGrant('echo okay');
    expect(exact.family).toBe(false);
    expect(commandMatchesGrant('echo okay; echo unsafe', exact)).toBe(false);
    expect(commandGrant('npm run build && echo unsafe').family).toBe(false);
  });
});
