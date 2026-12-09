import fs from 'node:fs';
import path from 'node:path';
import type {
  ExternalPushChannel,
  NotificationPushConfig,
  ProviderId,
  ServerNotificationKind,
} from '@deskpilot/protocol';
import { getConfigDir } from './config.js';
import { tr } from './i18n.js';

export type ExternalNotificationKind =
  | ServerNotificationKind
  | 'tunnel_recovered'
  | 'test';

export interface NotificationDispatchPayload {
  kind: ExternalNotificationKind;
  title: string;
  body: string;
  hostName: string;
  provider?: ProviderId;
  sessionId?: string;
  url?: string;
  createdAt: number;
}

export interface BuiltPushRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export const DEFAULT_NOTIFICATION_CONFIG: NotificationPushConfig = {
  enabled: false,
  channel: 'none',
  endpoint: '',
  authToken: '',
  chatId: '',
  onInteractionRequired: true,
  onTurnCompleted: true,
  onTurnFailed: true,
  onlyWhenDisconnected: false,
};

const VALID_CHANNELS = new Set<ExternalPushChannel>([
  'none',
  'bark',
  'ntfy',
  'feishu',
  'telegram',
  'webhook',
]);

export function getNotificationConfigPath(): string {
  return path.join(getConfigDir(), 'notifications.json');
}

export function sanitizeNotificationConfig(
  raw: Partial<NotificationPushConfig> | null | undefined,
): NotificationPushConfig {
  const channel =
    raw?.channel && VALID_CHANNELS.has(raw.channel)
      ? raw.channel
      : DEFAULT_NOTIFICATION_CONFIG.channel;
  const endpoint = typeof raw?.endpoint === 'string' ? raw.endpoint.trim() : '';
  const authToken = typeof raw?.authToken === 'string' ? raw.authToken.trim() : '';
  const chatId = typeof raw?.chatId === 'string' ? raw.chatId.trim() : '';

  return {
    enabled: Boolean(raw?.enabled) && channel !== 'none',
    channel,
    endpoint,
    authToken,
    chatId,
    onInteractionRequired: raw?.onInteractionRequired ?? true,
    onTurnCompleted: raw?.onTurnCompleted ?? true,
    onTurnFailed: raw?.onTurnFailed ?? true,
    onlyWhenDisconnected: Boolean(raw?.onlyWhenDisconnected),
  };
}

function loadEnvFallbackConfig(env: NodeJS.ProcessEnv = process.env): NotificationPushConfig | null {
  if (env.DESKPILOT_BARK_URL?.trim()) {
    return sanitizeNotificationConfig({
      enabled: true,
      channel: 'bark',
      endpoint: env.DESKPILOT_BARK_URL.trim(),
    });
  }
  if (env.DESKPILOT_NTFY_URL?.trim()) {
    return sanitizeNotificationConfig({
      enabled: true,
      channel: 'ntfy',
      endpoint: env.DESKPILOT_NTFY_URL.trim(),
      authToken: env.DESKPILOT_NTFY_TOKEN?.trim() || '',
    });
  }
  if (env.DESKPILOT_FEISHU_WEBHOOK?.trim()) {
    return sanitizeNotificationConfig({
      enabled: true,
      channel: 'feishu',
      endpoint: env.DESKPILOT_FEISHU_WEBHOOK.trim(),
    });
  }
  if (env.DESKPILOT_TELEGRAM_BOT_TOKEN?.trim() && env.DESKPILOT_TELEGRAM_CHAT_ID?.trim()) {
    return sanitizeNotificationConfig({
      enabled: true,
      channel: 'telegram',
      authToken: env.DESKPILOT_TELEGRAM_BOT_TOKEN.trim(),
      chatId: env.DESKPILOT_TELEGRAM_CHAT_ID.trim(),
    });
  }
  if (env.DESKPILOT_WEBHOOK_URL?.trim()) {
    return sanitizeNotificationConfig({
      enabled: true,
      channel: 'webhook',
      endpoint: env.DESKPILOT_WEBHOOK_URL.trim(),
      authToken: env.DESKPILOT_WEBHOOK_TOKEN?.trim() || '',
    });
  }
  return null;
}

export function loadNotificationConfig(): NotificationPushConfig {
  const cfgPath = getNotificationConfigPath();
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<NotificationPushConfig>;
      return sanitizeNotificationConfig(parsed);
    } catch {
      return { ...DEFAULT_NOTIFICATION_CONFIG };
    }
  }
  return loadEnvFallbackConfig() || { ...DEFAULT_NOTIFICATION_CONFIG };
}

export function saveNotificationConfig(
  input: Partial<NotificationPushConfig>,
): NotificationPushConfig {
  const normalized = sanitizeNotificationConfig(input);
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getNotificationConfigPath(), JSON.stringify(normalized, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return normalized;
}

/**
 * Builds a clean deep link into a specific DeskPilot session without embedding
 * the long-lived bearer token into third-party push payloads.
 * Optionally attaches a short-lived single-use jump ticket so in-app browsers
 * (like Feishu / WeChat WebView) can auto-authenticate seamlessly on first tap.
 */
export function buildSessionDeepLink(
  baseUrl: string,
  provider?: ProviderId,
  sessionId?: string,
  ticket?: string,
): string | undefined {
  const cleanBase = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase || !/^https?:\/\//i.test(cleanBase)) return undefined;
  const params = new URLSearchParams();
  if (ticket) {
    params.set('ticket', ticket);
  }
  if (provider && sessionId) {
    params.set('session', `${provider}:${sessionId}`);
  }
  const qs = params.toString();
  return qs ? `${cleanBase}/?${qs}` : `${cleanBase}/`;
}

export function shouldDispatchNotification(
  config: NotificationPushConfig,
  kind: ExternalNotificationKind,
  hasActiveClients: boolean,
): boolean {
  if (kind === 'test') return true;
  if (!config.enabled || config.channel === 'none') return false;
  if (config.onlyWhenDisconnected && hasActiveClients && kind !== 'tunnel_recovered') {
    return false;
  }
  if (kind === 'interaction_required') return config.onInteractionRequired;
  if (kind === 'turn_completed') return config.onTurnCompleted;
  if (kind === 'turn_failed') return config.onTurnFailed;
  return true;
}

export function buildPushRequest(
  config: NotificationPushConfig,
  payload: NotificationDispatchPayload,
): BuiltPushRequest {
  const channel = config.channel;
  const fullTitle = `[DeskPilot · ${payload.hostName}] ${payload.title}`;
  const isUrgent = payload.kind === 'interaction_required' || payload.kind === 'turn_failed';

  if (channel === 'bark') {
    const endpoint = config.endpoint.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new Error(
        tr(
          'Please enter a valid Bark push URL (e.g. https://api.day.app/your-key)',
          '请填写有效的 Bark 推送地址（例如 https://api.day.app/你的Key）',
        ),
      );
    }
    return {
      url: endpoint,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        title: fullTitle,
        body: payload.body,
        group: 'DeskPilot',
        level: isUrgent ? 'timeSensitive' : 'active',
        ...(payload.url ? { url: payload.url } : {}),
      }),
    };
  }

  if (channel === 'ntfy') {
    const raw = config.endpoint.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(raw);
    } catch {
      throw new Error(
        tr(
          'Please enter a valid ntfy topic URL (e.g. https://ntfy.sh/my-deskpilot)',
          '请填写有效的 ntfy 主题地址（例如 https://ntfy.sh/my-deskpilot）',
        ),
      );
    }
    const topic = parsedUrl.pathname.replace(/^\/+|\/+$/g, '');
    if (!topic) {
      throw new Error(
        tr(
          'ntfy URL must include a topic name (e.g. https://ntfy.sh/my-deskpilot)',
          'ntfy 地址末尾需包含主题名（例如 https://ntfy.sh/my-deskpilot）',
        ),
      );
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (config.authToken) {
      headers.Authorization = config.authToken.startsWith('Bearer ') || config.authToken.startsWith('Basic ')
        ? config.authToken
        : `Bearer ${config.authToken}`;
    }
    // Use ntfy JSON publish on root URL so UTF-8 / Chinese titles never violate HTTP header encoding
    return {
      url: parsedUrl.origin,
      method: 'POST',
      headers,
      body: JSON.stringify({
        topic,
        title: fullTitle,
        message: payload.body,
        priority: isUrgent ? 4 : 3,
        tags: isUrgent ? ['warning', 'robot'] : ['white_check_mark', 'robot'],
        ...(payload.url ? { click: payload.url } : {}),
      }),
    };
  }

  if (channel === 'feishu') {
    const endpoint = config.endpoint.trim();
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new Error(
        tr('Please enter a valid Feishu/Lark bot webhook URL', '请填写有效的飞书机器人 Webhook 地址'),
      );
    }
    const paragraphs: Array<Array<Record<string, string>>> = [
      [{ tag: 'text', text: payload.body }],
    ];
    if (payload.url) {
      paragraphs.push([
        {
          tag: 'a',
          text: tr('Open DeskPilot session on phone', '点击在手机打开 DeskPilot 会话'),
          href: payload.url,
        },
      ]);
    }
    return {
      url: endpoint,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        msg_type: 'post',
        content: {
          post: {
            zh_cn: {
              title: fullTitle,
              content: paragraphs,
            },
          },
        },
      }),
    };
  }

  if (channel === 'telegram') {
    const botToken = (config.authToken || '').trim();
    const chatId = (config.chatId || '').trim();
    if (!botToken || !chatId) {
      throw new Error(
        tr('Telegram push requires both Bot Token and Chat ID', 'Telegram 推送需同时填写 Bot Token 与 Chat ID'),
      );
    }
    const baseApi = config.endpoint && /^https?:\/\//i.test(config.endpoint)
      ? config.endpoint.replace(/\/+$/, '')
      : 'https://api.telegram.org';
    const text = payload.url
      ? `${fullTitle}\n\n${payload.body}\n\n${payload.url}`
      : `${fullTitle}\n\n${payload.body}`;
    return {
      url: `${baseApi}/bot${botToken}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(payload.url
          ? {
              reply_markup: {
                inline_keyboard: [[{ text: tr('Open DeskPilot', '打开 DeskPilot'), url: payload.url }]],
              },
            }
          : {}),
      }),
    };
  }

  if (channel === 'webhook') {
    const endpoint = config.endpoint.trim();
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new Error(tr('Please enter a valid Webhook URL', '请填写有效的 Webhook URL'));
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (config.authToken) {
      headers.Authorization = config.authToken.startsWith('Bearer ')
        ? config.authToken
        : `Bearer ${config.authToken}`;
    }
    return {
      url: endpoint,
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: 'deskpilot.notification',
        kind: payload.kind,
        title: payload.title,
        body: payload.body,
        hostName: payload.hostName,
        provider: payload.provider,
        sessionId: payload.sessionId,
        sessionKey:
          payload.provider && payload.sessionId
            ? `${payload.provider}:${payload.sessionId}`
            : undefined,
        url: payload.url,
        createdAt: payload.createdAt,
      }),
    };
  }

  throw new Error(tr('No push channel selected', '未选择推送渠道'));
}

export class ExternalNotifier {
  private config: NotificationPushConfig;
  private readonly hostName: string;
  private readonly getBaseUrl: () => string;
  private readonly issueJumpTicket?: (sessionKey?: string) => string;

  constructor(options: {
    hostName: string;
    getBaseUrl: () => string;
    initialConfig?: NotificationPushConfig;
    issueJumpTicket?: (sessionKey?: string) => string;
  }) {
    this.hostName = options.hostName;
    this.getBaseUrl = options.getBaseUrl;
    this.config = options.initialConfig ?? loadNotificationConfig();
    this.issueJumpTicket = options.issueJumpTicket;
  }

  getConfig(): NotificationPushConfig {
    return { ...this.config };
  }

  updateConfig(input: Partial<NotificationPushConfig>): NotificationPushConfig {
    this.config = saveNotificationConfig(input);
    return this.getConfig();
  }

  async notify(
    input: {
      kind: ExternalNotificationKind;
      title: string;
      body: string;
      provider?: ProviderId;
      sessionId?: string;
      overrideUrl?: string;
    },
    hasActiveClients: boolean,
  ): Promise<boolean> {
    if (!shouldDispatchNotification(this.config, input.kind, hasActiveClients)) {
      return false;
    }
    const sessionKey =
      input.provider && input.sessionId ? `${input.provider}:${input.sessionId}` : undefined;
    const ticket = this.issueJumpTicket ? this.issueJumpTicket(sessionKey) : undefined;
    const baseForLink = input.overrideUrl || this.getBaseUrl();
    const payload: NotificationDispatchPayload = {
      kind: input.kind,
      title: input.title,
      body: input.body,
      hostName: this.hostName,
      provider: input.provider,
      sessionId: input.sessionId,
      url: buildSessionDeepLink(baseForLink, input.provider, input.sessionId, ticket),
      createdAt: Date.now(),
    };
    try {
      await this.dispatchRequest(this.config, payload);
      return true;
    } catch (err) {
      console.warn(
        tr(
          `[deskpilot] External push failed (${this.config.channel}):`,
          `[deskpilot] 外部推送发送失败 (${this.config.channel}):`,
        ),
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  async sendTest(overrideConfig?: Partial<NotificationPushConfig>): Promise<void> {
    const targetConfig = overrideConfig
      ? sanitizeNotificationConfig({ ...this.config, ...overrideConfig, enabled: true })
      : { ...this.config, enabled: true };
    if (targetConfig.channel === 'none') {
      throw new Error(
        tr(
          'Select a push channel first (ntfy / Telegram / Bark / Feishu / Webhook)',
          '请先选择一个推送渠道（如 Bark / ntfy / 飞书 / Telegram / Webhook）',
        ),
      );
    }
    const ticket = this.issueJumpTicket ? this.issueJumpTicket() : undefined;
    const payload: NotificationDispatchPayload = {
      kind: 'test',
      title: tr('Test Push Succeeded', '测试推送成功'),
      body: tr(
        'Off-screen push alerts are ready. Tap the link to open DeskPilot without re-entering your token.',
        '离屏推送通道已打通，点击下方链接即可免输令牌直达 DeskPilot。',
      ),
      hostName: this.hostName,
      url: buildSessionDeepLink(this.getBaseUrl(), undefined, undefined, ticket),
      createdAt: Date.now(),
    };
    await this.dispatchRequest(targetConfig, payload);
  }

  private async dispatchRequest(
    config: NotificationPushConfig,
    payload: NotificationDispatchPayload,
  ): Promise<void> {
    const req = buildPushRequest(config, payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
