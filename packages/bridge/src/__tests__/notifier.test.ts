import { describe, expect, it, vi } from 'vitest';
import {
  buildPushRequest,
  buildSessionDeepLink,
  DEFAULT_NOTIFICATION_CONFIG,
  ExternalNotifier,
  sanitizeNotificationConfig,
  shouldDispatchNotification,
} from '../notifier.js';

describe('external notifier', () => {
  it('issues preview tickets only for notifications bound to a session', async () => {
    const issueJumpTicket = vi.fn(() => 'preview-ticket');
    const notifier = new ExternalNotifier({
      hostName: 'test', getBaseUrl: () => 'https://test.invalid', issueJumpTicket,
      initialConfig: sanitizeNotificationConfig({
        enabled: true, channel: 'bark', endpoint: 'https://test.invalid/push', onTurnCompleted: true,
      }),
    });
    const dispatchRequest = vi.fn(async () => {});
    Object.assign(notifier, { dispatchRequest });
    const content = { title: 'done', body: 'sample' };
    await notifier.sendTest();
    await notifier.notify({ kind: 'tunnel_recovered', ...content }, false);
    expect(dispatchRequest).toHaveBeenCalledTimes(2);
    expect(issueJumpTicket).not.toHaveBeenCalled();
    await notifier.notify({ kind: 'turn_completed', ...content, provider: 'claude', sessionId: 'ssh::dev::1' }, false);
    expect(issueJumpTicket).toHaveBeenCalledExactlyOnceWith('claude:ssh::dev::1');
    expect(dispatchRequest).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ url: expect.stringContaining('ticket=preview-ticket') }));
  });

  it('builds safe deep links without leaking bearer tokens', () => {
    expect(buildSessionDeepLink('https://home.example.com/', 'codex', 'thread-123')).toBe(
      'https://home.example.com/?session=codex%3Athread-123',
    );
    expect(
      buildSessionDeepLink('https://home.example.com/', 'codex', 'thread-123', 'tk_one_time'),
    ).toBe('https://home.example.com/?ticket=tk_one_time&session=codex%3Athread-123');
    expect(buildSessionDeepLink('https://home.example.com')).toBe('https://home.example.com/');
    expect(buildSessionDeepLink('')).toBeUndefined();
  });

  it('filters notification events and respects onlyWhenDisconnected', () => {
    const cfg = sanitizeNotificationConfig({
      enabled: true,
      channel: 'bark',
      endpoint: 'https://api.day.app/abc',
      onInteractionRequired: true,
      onTurnCompleted: false,
      onTurnFailed: true,
      onlyWhenDisconnected: true,
    });

    expect(shouldDispatchNotification(cfg, 'interaction_required', false)).toBe(true);
    expect(shouldDispatchNotification(cfg, 'interaction_required', true)).toBe(false);
    expect(shouldDispatchNotification(cfg, 'turn_completed', false)).toBe(false);
    expect(shouldDispatchNotification(cfg, 'turn_failed', false)).toBe(true);
    expect(shouldDispatchNotification(cfg, 'tunnel_recovered', true)).toBe(true);
    expect(shouldDispatchNotification(DEFAULT_NOTIFICATION_CONFIG, 'interaction_required', false)).toBe(
      false,
    );
  });

  it('builds Bark, ntfy (UTF-8 JSON), Feishu, Telegram, and generic Webhook payloads', () => {
    const payload = {
      kind: 'interaction_required' as const,
      title: '需要审批命令',
      body: 'Codex 请求执行 npm test',
      hostName: 'Work-PC',
      provider: 'codex' as const,
      sessionId: 'sess-1',
      url: 'https://home.example.com/?session=codex%3Asess-1',
      createdAt: 1700000000000,
    };

    const bark = buildPushRequest(
      sanitizeNotificationConfig({
        enabled: true,
        channel: 'bark',
        endpoint: 'https://api.day.app/testkey/',
      }),
      payload,
    );
    expect(bark.url).toBe('https://api.day.app/testkey');
    expect(JSON.parse(bark.body)).toMatchObject({
      group: 'DeskPilot',
      level: 'timeSensitive',
      url: payload.url,
    });

    const ntfy = buildPushRequest(
      sanitizeNotificationConfig({
        enabled: true,
        channel: 'ntfy',
        endpoint: 'https://ntfy.sh/deskpilot-demo',
        authToken: 'tk_123',
      }),
      payload,
    );
    expect(ntfy.url).toBe('https://ntfy.sh');
    expect(ntfy.headers.Authorization).toBe('Bearer tk_123');
    expect(JSON.parse(ntfy.body)).toMatchObject({
      topic: 'deskpilot-demo',
      priority: 4,
      click: payload.url,
    });

    const feishu = buildPushRequest(
      sanitizeNotificationConfig({
        enabled: true,
        channel: 'feishu',
        endpoint: 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx',
      }),
      payload,
    );
    expect(JSON.parse(feishu.body).msg_type).toBe('post');

    const tg = buildPushRequest(
      sanitizeNotificationConfig({
        enabled: true,
        channel: 'telegram',
        authToken: '123:abc',
        chatId: '999',
      }),
      payload,
    );
    expect(tg.url).toBe('https://api.telegram.org/bot123:abc/sendMessage');
    expect(JSON.parse(tg.body).chat_id).toBe('999');

    const webhook = buildPushRequest(
      sanitizeNotificationConfig({
        enabled: true,
        channel: 'webhook',
        endpoint: 'https://hooks.example.com/deskpilot',
        authToken: 'secret-token',
      }),
      payload,
    );
    expect(webhook.headers.Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(webhook.body)).toMatchObject({
      event: 'deskpilot.notification',
      sessionKey: 'codex:sess-1',
    });
  });
});
