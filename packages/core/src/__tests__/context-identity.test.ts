import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildSystemPrompt, upgradeLegacySystemPrompt } from '../context.js';

const nameRule = "Use Shenlan as your name in all languages. Reply in the language of the user's latest message.";
const legacyOpenings = [
  {
    identity: 'You are shenlan（深蓝）, a professional AI coding assistant running as a CLI agent.',
    signature: ' You operate in a terminal environment with real-time tool execution visibility. Your capabilities span file operations, code search, shell commands, project analysis, and web research.',
  },
  {
    identity: 'You are shenlan（深蓝）, a self-built Agent Harness CLI for software engineering tasks.',
    signature: '\nYou help users with coding, debugging, file operations, shell commands, and project understanding.',
  },
];
const [legacy] = legacyOpenings;

describe('assistant identity in system prompts', () => {
  it('introduces Shenlan and follows the user’s language in new sessions', () => {
    const prompt = buildSystemPrompt(process.cwd(), { skills: [], memories: [] });
    expect(prompt.startsWith(`You are Shenlan, a professional AI coding assistant running as a CLI agent. ${nameRule}`)).toBe(true);
    expect(prompt).toContain('Infer intended meaning past typos');
  });

  it('replaces only the opening identity in each shipped legacy prompt', () => {
    fc.assert(fc.property(fc.constantFrom(...legacyOpenings), fc.string(), ({ identity, signature }, text) => {
      const remainder = `${signature}\nProject note on 深蓝: ${text}\n${identity}\n`;
      const expectedIdentity = identity.replace('shenlan（深蓝）', 'Shenlan');
      expect(upgradeLegacySystemPrompt(identity + remainder)).toBe(`${expectedIdentity} ${nameRule}${remainder}`);
    }));
  });

  it('is idempotent for restored and already current prompts', () => {
    fc.assert(fc.property(fc.constantFrom(...legacyOpenings), fc.string(), ({ identity, signature }, text) => {
      const upgraded = upgradeLegacySystemPrompt(`${identity}${signature}\n${text}`);
      expect(upgradeLegacySystemPrompt(upgraded)).toBe(upgraded);
    }));
  });

  it('preserves custom prompts that quote the legacy opening or start with its first sentence', () => {
    fc.assert(fc.property(fc.string(), (text) => {
      const quoted = `Project policy: ${text}\n${legacy.identity}${legacy.signature}`;
      const custom = `${legacy.identity}\nCustom role instructions for 深蓝: ${text}`;
      expect(upgradeLegacySystemPrompt(quoted)).toBe(quoted);
      expect(upgradeLegacySystemPrompt(custom)).toBe(custom);
    }));
  });
});
