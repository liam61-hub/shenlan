import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWebhookBody,
  detectTerminalNotificationProtocol,
  formatTerminalNotification,
  isNotificationsSuppressedByEnv,
  notifyTaskEvent,
  sanitizeNotificationText,
  shouldNotifyTask,
  validateWebhookUrl,
} from '../notifications.js';

describe('notifications helpers', () => {
  const fakeKey = ['sk', '1234567890abcdefghijklmnop'].join('-');

  it('honors env suppression, master switch, approval switch, and duration thresholds', () => {
    expect(isNotificationsSuppressedByEnv({ SHENLAN_NO_NOTIFICATIONS: '1' })).toBe(true);
    expect(isNotificationsSuppressedByEnv({ SHENLAN_NO_NOTIFICATIONS: 'TRUE' })).toBe(true);
    expect(isNotificationsSuppressedByEnv({ SHENLAN_NO_NOTIFICATIONS: '0' })).toBe(false);

    expect(shouldNotifyTask({}, { event: 'completed', source: 'interactive', durationMs: 29_999 }, {})).toBe(false);
    expect(shouldNotifyTask({}, { event: 'completed', source: 'interactive', durationMs: 30_000 }, {})).toBe(true);
    expect(shouldNotifyTask(
      { notifications: { enabled: true, terminal: true, minDurationSeconds: 5, onApproval: true, webhookUrl: '' } },
      { event: 'failed', source: 'interactive', durationMs: 5_000 },
      {},
    )).toBe(true);
    expect(shouldNotifyTask(
      { notifications: { enabled: true, terminal: true, minDurationSeconds: 60, onApproval: true, webhookUrl: '' } },
      { event: 'approval_required', source: 'interactive', durationMs: 10 },
      {},
    )).toBe(true);
    expect(shouldNotifyTask(
      { notifications: { enabled: true, terminal: true, minDurationSeconds: 60, onApproval: false, webhookUrl: '' } },
      { event: 'approval_required', source: 'interactive', durationMs: 10 },
      {},
    )).toBe(false);
    expect(shouldNotifyTask(
      { notifications: { enabled: true, terminal: true, minDurationSeconds: 60, onApproval: true, webhookUrl: '' } },
      { event: 'completed', source: 'headless', durationMs: 10 },
      {},
    )).toBe(true);
    expect(shouldNotifyTask(
      { notifications: { enabled: false, terminal: true, minDurationSeconds: 0, onApproval: true, webhookUrl: '' } },
      { event: 'completed', source: 'headless', durationMs: 99_000 },
      {},
    )).toBe(false);
    expect(shouldNotifyTask({}, { event: 'completed', source: 'headless', durationMs: 1000 }, { SHENLAN_NO_NOTIFICATIONS: '1' })).toBe(false);
  });

  it('detects terminal notification protocols accurately', () => {
    expect(detectTerminalNotificationProtocol({ WT_SESSION: 'abc' }, 'win32', true)).toBe('osc9');
    expect(detectTerminalNotificationProtocol({ TERM_PROGRAM: 'iTerm.app' }, 'darwin', true)).toBe('osc9');
    expect(detectTerminalNotificationProtocol({ TERM_PROGRAM: 'Tabby' }, 'win32', true)).toBe('osc9');
    expect(detectTerminalNotificationProtocol({ TERM_PROGRAM: 'WezTerm' }, 'darwin', true)).toBe('osc777');
    expect(detectTerminalNotificationProtocol({ TERM_PROGRAM: 'ghostty' }, 'darwin', true)).toBe('osc777');
    expect(detectTerminalNotificationProtocol({ VTE_VERSION: '7600' }, 'linux', true)).toBe('osc777');
    expect(detectTerminalNotificationProtocol({ TERM_PROGRAM: 'Apple_Terminal' }, 'darwin', true)).toBe('bell');
    expect(detectTerminalNotificationProtocol({}, 'win32', true)).toBe('osc9');
    expect(detectTerminalNotificationProtocol({}, 'linux', true)).toBe('none');
    expect(detectTerminalNotificationProtocol({ WT_SESSION: 'abc' }, 'win32', false)).toBe('none');
    expect(detectTerminalNotificationProtocol({ WT_SESSION: 'abc', CI: 'true' }, 'win32', true)).toBe('none');
    expect(detectTerminalNotificationProtocol({ WT_SESSION: 'abc', VITEST: 'true' }, 'win32', true)).toBe('none');
    expect(detectTerminalNotificationProtocol({ SHENLAN_TERMINAL_NOTIFIER: 'osc777' }, 'linux', false)).toBe('osc777');
    expect(detectTerminalNotificationProtocol({ SHENLAN_TERMINAL_NOTIFIER: 'none', WT_SESSION: 'abc' }, 'win32', true)).toBe('none');
  });

  it('sanitizes secrets, ANSI escapes, control chars, OSC delimiters, and long text', () => {
    const raw = `\x1b[31mToken\x1b[0m ${fakeKey}\nBearer secret-token-1234567890\x07\x1b]0;evil\x07`;
    const sanitized = sanitizeNotificationText(raw, 200);
    expect(sanitized).not.toContain('\x1b');
    expect(sanitized).not.toContain('\x07');
    expect(sanitized).not.toContain('\n');
    expect(sanitized).not.toContain(fakeKey);
    expect(sanitized).not.toContain('secret-token-1234567890');

    expect(sanitizeNotificationText('abcdefghij', 5)).toBe('abcd…');
    expect(formatTerminalNotification('none', 'Title', 'Body')).toBe('');
    expect(formatTerminalNotification('bell', 'Title', 'Body')).toBe('\x07');
    expect(formatTerminalNotification('osc9', 'Done', 'All good')).toBe('\x1b]9;Done: All good\x07');
    expect(formatTerminalNotification('osc777', 'Done;Now', 'All good')).toBe('\x1b]777;notify;Done,Now;All good\x07');
  });

  it('validates webhook URLs strictly', () => {
    expect(validateWebhookUrl('https://example.com/hook')?.hostname).toBe('example.com');
    expect(validateWebhookUrl('http://localhost:8080/hook')?.hostname).toBe('localhost');
    expect(validateWebhookUrl('http://127.0.0.1:8080/hook')?.hostname).toBe('127.0.0.1');
    expect(validateWebhookUrl('http://[::1]:8080/hook')?.hostname).toBe('[::1]');
    expect(validateWebhookUrl('http://example.com/hook')).toBeNull();
    expect(validateWebhookUrl('file:///etc/passwd')).toBeNull();
    expect(validateWebhookUrl('https://user:pass@example.com/hook')).toBeNull();
    expect(validateWebhookUrl('not-a-url')).toBeNull();
    expect(validateWebhookUrl('')).toBeNull();
  });

  it('builds compatible webhook JSON payloads with masked text', () => {
    const body = buildWebhookBody({
      event: 'completed',
      source: 'headless',
      title: 'Shenlan',
      body: `Done with ${fakeKey}`,
      project: 'demo',
      durationMs: 42_000,
    });
    expect(body).toMatchObject({
      source: 'shenlan',
      event: 'completed',
      mode: 'headless',
      title: 'Shenlan',
      msg_type: 'text',
      project: 'demo',
      durationMs: 42_000,
    });
    expect(String(body.text)).not.toContain(fakeKey);
    expect((body.content as { text: string }).text).toBe(body.text);
  });
});

describe('notifyTaskEvent', () => {
  const fakeKey = ['sk', '1234567890abcdefghijklmnop'].join('-');
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      const target = server;
      server = undefined;
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });

  it('writes terminal notification and posts JSON to a localhost webhook', async () => {
    let received: Record<string, unknown> | undefined;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.writeHead(200).end('ok');
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

    const written: string[] = [];
    const result = await notifyTaskEvent(
      { notifications: { enabled: true, terminal: true, minDurationSeconds: 0, onApproval: true, webhookUrl: url } },
      {
        event: 'completed',
        source: 'headless',
        title: 'Shenlan · Done',
        body: `demo · ${fakeKey}`,
        project: 'demo',
        durationMs: 5_000,
      },
      {
        env: { WT_SESSION: 'test-session' },
        platform: 'win32',
        isTTY: true,
        writeTerminal: (seq) => written.push(seq),
      },
    );

    expect(result).toEqual({ sent: true, terminal: true, webhook: true });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^\x1b\]9;Shenlan · Done: /);
    expect(written[0]).not.toContain(fakeKey);
    expect(received).toMatchObject({ event: 'completed', msg_type: 'text', project: 'demo' });
    expect(String(received?.text)).not.toContain(fakeKey);
    expect((received?.content as { text: string }).text).toBe(received?.text);
  });

  it('never throws on HTTP 500, network failure, or timeout', async () => {
    const baseConfig = {
      notifications: {
        enabled: true,
        terminal: false,
        minDurationSeconds: 0,
        onApproval: true,
        webhookUrl: 'https://example.com/hook',
      },
    };
    const payload = { event: 'failed' as const, source: 'headless' as const, title: 'Shenlan', body: 'Failed' };

    const r500 = await notifyTaskEvent(baseConfig, payload, {
      env: {},
      fetchImpl: async () => new Response('boom', { status: 500 }),
    });
    expect(r500).toEqual({ sent: false, terminal: false, webhook: false });

    const rErr = await notifyTaskEvent(baseConfig, payload, {
      env: {},
      fetchImpl: async () => { throw new TypeError('network down'); },
    });
    expect(rErr).toEqual({ sent: false, terminal: false, webhook: false });

    const rTimeout = await notifyTaskEvent(baseConfig, payload, {
      env: {},
      timeoutMs: 20,
      fetchImpl: async (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')));
      }),
    });
    expect(rTimeout).toEqual({ sent: false, terminal: false, webhook: false });
  });
});
