import type {
  ChatMessage,
  ClientMessage,
  InteractionRequest,
  ProviderId,
  ProviderStatus,
  ServerMessage,
  SessionSummary,
} from '@deskpilot/protocol';
import type { AdapterEvents, AgentAdapter } from './adapters/types.js';
import { timingSafeTokenEqual as constantTimeTokenEqual } from './security.js';
import { syncClientLocale, tr } from './i18n.js';

const PROTOCOL_VERSION = 1 as const;

function cleanMarkdownForSummary(input: string): string {
  return input
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, '')
    .replace(/^\s*[*+]\s+/gm, '- ')
    .replace(/(\*\*|__|~~|`)/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function summarizeNotificationReply(raw: string, maxChars = 280): string | undefined {
  const normalized = (raw || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return undefined;

  const withoutCodeBlocks = normalized
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/```[\s\S]*$/g, '\n');
  let cleaned = cleanMarkdownForSummary(withoutCodeBlocks);
  if (!cleaned) {
    cleaned = cleanMarkdownForSummary(normalized.replace(/^```[^\n]*$/gm, ''));
  }
  if (!cleaned) return undefined;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function makeSessionKey(provider: ProviderId, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

function computeSessionListFingerprint(sessions: SessionSummary[]): string {
  return sessions
    .map(
      (s) =>
        `${s.provider}:${s.id}:${s.title}:${s.status}:${s.updatedAt}:${s.pendingInteractionCount}:${s.cwd}`,
    )
    .join('|');
}

export interface ClientSink {
  id: string;
  authenticated: boolean;
  subscriptions: Set<string>;
  send(message: ServerMessage): void;
  close(code?: number, reason?: string): void;
}

export interface SessionHubOptions {
  token: string;
  hostName: string;
  defaultCwd: string;
  adapters: AgentAdapter[];
  /** Periodic session-list diff interval in ms while >=1 client is connected. Default 12000; 0 disables. */
  sessionSyncIntervalMs?: number;
}

export class SessionHub {
  private readonly adapters = new Map<ProviderId, AgentAdapter>();
  private readonly clients = new Map<string, ClientSink>();
  private readonly token: string;
  private readonly hostName: string;
  private readonly defaultCwd: string;
  private readonly sessionSyncIntervalMs: number;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight = false;
  private lastListLimit = 150;
  private lastListFingerprint = '';
  private readonly latestAssistantReplies = new Map<string, { messageId: string; content: string }>();

  constructor(options: SessionHubOptions) {
    this.token = options.token;
    this.hostName = options.hostName;
    this.defaultCwd = options.defaultCwd;
    this.sessionSyncIntervalMs = options.sessionSyncIntervalMs ?? 12_000;
    for (const adapter of options.adapters) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  async start(): Promise<void> {
    const events: AdapterEvents = {
      onStatusChange: () => {
        this.broadcast({
          type: 'providers.updated',
          providers: this.getProviderStatuses(),
        });
      },
      onSessionUpdated: (session: SessionSummary) => {
        this.broadcast({
          type: 'session.updated',
          session,
        });
      },
      onHistoryReplaced: (provider, sessionId, session, messages, pendingInteractions) => {
        this.broadcastToSession(provider, sessionId, {
          type: 'session.history',
          provider,
          sessionId,
          session,
          messages,
          pendingInteractions,
        });
      },
      onMessageUpsert: (provider: ProviderId, sessionId: string, message: ChatMessage) => {
        if (message.role === 'assistant') {
          this.rememberAssistantReply(provider, sessionId, message.id, message.content, false);
        } else if (message.role === 'user') {
          this.latestAssistantReplies.delete(makeSessionKey(provider, sessionId));
        }
        this.broadcastToSession(provider, sessionId, {
          type: 'message.upsert',
          provider,
          sessionId,
          message,
        });
      },
      onMessageDelta: (provider, sessionId, messageId, role, delta, turnId) => {
        if (role === 'assistant' && delta) {
          this.rememberAssistantReply(provider, sessionId, messageId, delta, true);
        }
        this.broadcastToSession(provider, sessionId, {
          type: 'message.delta',
          provider,
          sessionId,
          messageId,
          role,
          delta,
          turnId,
        });
      },
      onInteractionRequested: (interaction: InteractionRequest) => {
        this.broadcast({
          type: 'interaction.requested',
          interaction,
        });
      },
      onInteractionResolved: (provider, sessionId, interactionId) => {
        this.broadcast({
          type: 'interaction.resolved',
          provider,
          sessionId,
          interactionId,
        });
      },
      onNotification: (kind, provider, sessionId, title, body) => {
        let effectiveBody = body;
        if (kind === 'turn_completed') {
          const key = makeSessionKey(provider, sessionId);
          const latest = this.latestAssistantReplies.get(key);
          this.latestAssistantReplies.delete(key);
          const summary = latest ? summarizeNotificationReply(latest.content) : undefined;
          if (summary) {
            effectiveBody = summary;
          }
        }
        this.broadcast({
          type: 'notification',
          kind,
          provider,
          sessionId,
          title,
          body: effectiveBody,
          createdAt: Date.now(),
        });
      },
    };

    await Promise.all(
      Array.from(this.adapters.values()).map(async (adapter) => {
        try {
          await adapter.init(events);
        } catch (err) {
          console.error(`[deskpilot] Failed to initialize ${adapter.id} adapter:`, err);
        }
      }),
    );

    if (this.sessionSyncIntervalMs > 0) {
      this.syncTimer = setInterval(() => {
        void this.syncSessionListIfChanged();
      }, this.sessionSyncIntervalMs);
    }
  }

  async stop(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const client of this.clients.values()) {
      client.close(1001, 'Server shutting down');
    }
    this.clients.clear();
    await Promise.all(
      Array.from(this.adapters.values()).map((a) => a.dispose().catch(() => {})),
    );
  }

  private rememberAssistantReply(
    provider: ProviderId,
    sessionId: string,
    messageId: string,
    content: string,
    append: boolean,
  ): void {
    const key = makeSessionKey(provider, sessionId);
    const prev = this.latestAssistantReplies.get(key);
    const nextContent = (
      append && prev && prev.messageId === messageId ? prev.content + content : content
    ).slice(0, 8000);
    if (!nextContent.trim()) return;
    this.latestAssistantReplies.delete(key);
    this.latestAssistantReplies.set(key, { messageId, content: nextContent });
    if (this.latestAssistantReplies.size > 200) {
      const oldest = this.latestAssistantReplies.keys().next().value;
      if (oldest) this.latestAssistantReplies.delete(oldest);
    }
  }

  getProviderStatuses(): ProviderStatus[] {
    return Array.from(this.adapters.values()).map((a) => a.getStatus());
  }

  async listAllSessions(
    providerFilter?: ProviderId,
    limit = 150,
    options?: { forceRemote?: boolean },
  ): Promise<SessionSummary[]> {
    const targets = providerFilter
      ? [this.adapters.get(providerFilter)].filter((a): a is AgentAdapter => Boolean(a))
      : Array.from(this.adapters.values());

    const perAdapterLimit = Math.min(Math.max(limit, 50), 150);
    const results = await Promise.all(
      targets.map(async (adapter) => {
        if (!adapter.getStatus().available) return [];
        try {
          return await adapter.listSessions(perAdapterLimit, options);
        } catch (err) {
          console.warn(`[deskpilot] listSessions failed for ${adapter.id}:`, err);
          return [];
        }
      }),
    );

    const deduped = new Map<string, SessionSummary>();
    for (const s of results.flat()) {
      const key = makeSessionKey(s.provider, s.id);
      const prev = deduped.get(key);
      if (!prev || s.updatedAt >= prev.updatedAt) {
        deduped.set(key, s);
      }
    }

    return Array.from(deduped.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  registerClient(client: ClientSink): void {
    this.clients.set(client.id, client);
  }

  unregisterClient(clientId: string): void {
    const client = this.clients.get(clientId);
    this.clients.delete(clientId);
    if (client) {
      for (const key of client.subscriptions) {
        this.maybeUnwatchSessionKey(key);
      }
    }
  }

  async handleClientMessage(client: ClientSink, msg: ClientMessage): Promise<void> {
    if (msg.type === 'ping') {
      client.send({ type: 'pong', ts: msg.ts, serverTime: Date.now() });
      return;
    }

    if (msg.type === 'hello') {
      if (msg.protocolVersion !== PROTOCOL_VERSION) {
        client.send({
          type: 'error',
          code: 'protocol_mismatch',
          message: `Unsupported protocol version ${msg.protocolVersion}. Expected ${PROTOCOL_VERSION}.`,
        });
        client.close(4002, 'Protocol mismatch');
        return;
      }
      if (!this.timingSafeTokenEqual(msg.token)) {
        client.send({
          type: 'error',
          code: 'unauthorized',
          message: 'Invalid authentication token.',
        });
        client.close(4001, 'Unauthorized');
        return;
      }

      client.authenticated = true;
      if (msg.locale) {
        syncClientLocale(msg.locale);
      }
      client.send({
        type: 'welcome',
        protocolVersion: PROTOCOL_VERSION,
        hostName: this.hostName,
        defaultCwd: this.defaultCwd,
        providers: this.getProviderStatuses(),
        serverTime: Date.now(),
      });
      return;
    }

    if (!client.authenticated) {
      client.send({
        type: 'error',
        requestId: 'requestId' in msg ? msg.requestId : undefined,
        code: 'unauthenticated',
        message: 'Must send valid hello message first.',
      });
      return;
    }

    try {
      switch (msg.type) {
        case 'client.locale': {
          syncClientLocale(msg.locale);
          this.broadcast({
            type: 'providers.updated',
            providers: this.getProviderStatuses(),
          });
          break;
        }
        case 'provider.reconnect': {
          const adapter = this.adapters.get(msg.provider);
          if (!adapter) {
            throw new Error(`Provider "${msg.provider}" is not registered.`);
          }
          if (adapter.reconnect) {
            await adapter.reconnect(msg.remoteHost?.trim() || undefined);
          }
          this.broadcast({
            type: 'providers.updated',
            providers: this.getProviderStatuses(),
          });
          void this.syncSessionListIfChanged(true);
          client.send({
            type: 'ack',
            requestId: msg.requestId,
            ok: true,
          });
          break;
        }
        case 'providers.list': {
          client.send({
            type: 'providers.updated',
            providers: this.getProviderStatuses(),
          });
          break;
        }
        case 'sessions.list': {
          const limit = msg.limit ?? 150;
          const sessions = await this.listAllSessions(msg.provider, limit, { forceRemote: true });
          if (!msg.provider) {
            this.lastListLimit = limit;
            this.lastListFingerprint = computeSessionListFingerprint(sessions);
          }
          client.send({
            type: 'sessions.list.result',
            requestId: msg.requestId,
            sessions,
          });
          break;
        }
        case 'session.subscribe': {
          const adapter = this.requireAdapter(msg.provider);
          this.subscribeClient(client, msg.provider, msg.sessionId);
          const history = await adapter.getHistory(msg.sessionId);
          client.send({
            type: 'session.history',
            requestId: msg.requestId,
            provider: msg.provider,
            sessionId: msg.sessionId,
            session: history.session,
            messages: history.messages,
            pendingInteractions: history.pendingInteractions,
          });
          break;
        }
        case 'session.unsubscribe': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          client.subscriptions.delete(key);
          this.maybeUnwatchSessionKey(key);
          break;
        }
        case 'session.create': {
          const adapter = this.requireAdapter(msg.provider);
          const status = adapter.getStatus();
          const remoteHost = msg.remoteHost === undefined ? undefined : msg.remoteHost?.trim() || '';
          const allowed = remoteHost === undefined
            ? status.capabilities.createLocalSession !== false
            : !!remoteHost && status.sshHosts?.some(
                (h) => h.alias === remoteHost && h.connected && h.writable === true,
              );
          if (!status.available || !status.capabilities.createSession || !allowed) {
            throw new Error(tr('Selected host is unavailable or read-only.', '所选主机不可用或为只读。'));
          }
          if (msg.cwd !== undefined && !msg.cwd?.trim()) {
            throw new Error(tr('Choose a working directory.', '请选择工作目录。'));
          }
          const session = await adapter.createSession({
            cwd: msg.cwd?.trim() || (remoteHost ? undefined : this.defaultCwd),
            remoteHost,
            prompt: msg.prompt,
            model: msg.model,
            reasoningEffort: msg.reasoningEffort,
          });
          this.subscribeClient(client, msg.provider, session.id);
          client.send({
            type: 'session.created',
            requestId: msg.requestId,
            session,
          });
          this.broadcast({
            type: 'session.updated',
            session,
          });
          break;
        }
        case 'session.fork': {
          const adapter = this.requireAdapter(msg.provider);
          if (!adapter.forkSession) {
            throw new Error(`Provider "${msg.provider}" does not support forking sessions.`);
          }
          const session = await adapter.forkSession(msg.sessionId, {
            prompt: msg.prompt,
            attachments: msg.attachments,
          });
          this.subscribeClient(client, msg.provider, session.id);
          client.send({
            type: 'session.created',
            requestId: msg.requestId,
            session,
          });
          this.broadcast({
            type: 'session.updated',
            session,
          });
          break;
        }
        case 'session.update': {
          const adapter = this.requireAdapter(msg.provider);
          if (!adapter.updateSessionSettings) {
            throw new Error(
              tr(
                `Provider "${msg.provider}" does not support switching models or permission modes mid-session.`,
                `Provider "${msg.provider}" 不支持会中切换模型或模式配置。`,
              ),
            );
          }
          const session = await adapter.updateSessionSettings(msg.sessionId, {
            model: msg.model,
            reasoningEffort: msg.reasoningEffort,
            permissionMode: msg.permissionMode,
          });
          this.broadcast({
            type: 'session.updated',
            session,
          });
          client.send({
            type: 'ack',
            requestId: msg.requestId,
            ok: true,
          });
          break;
        }
        case 'prompt.send': {
          const adapter = this.requireAdapter(msg.provider);
          this.latestAssistantReplies.delete(makeSessionKey(msg.provider, msg.sessionId));
          this.subscribeClient(client, msg.provider, msg.sessionId);
          await adapter.sendPrompt(msg.sessionId, msg.prompt, {
            cwd: msg.cwd,
            attachments: msg.attachments,
          });
          client.send({
            type: 'ack',
            requestId: msg.requestId,
            ok: true,
          });
          break;
        }
        case 'turn.cancel': {
          const adapter = this.requireAdapter(msg.provider);
          await adapter.cancelTurn(msg.sessionId);
          client.send({
            type: 'ack',
            requestId: msg.requestId,
            ok: true,
          });
          break;
        }
        case 'interaction.reply': {
          const adapter = this.requireAdapter(msg.reply.provider);
          await adapter.respondInteraction(msg.reply);
          client.send({
            type: 'ack',
            requestId: msg.requestId,
            ok: true,
          });
          break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'adapter_error';
      client.send({
        type: 'error',
        requestId: 'requestId' in msg ? msg.requestId : undefined,
        code,
        message,
        provider: 'provider' in msg ? msg.provider : undefined,
        sessionId: 'sessionId' in msg ? msg.sessionId : undefined,
      });
    }
  }

  private hasAuthenticatedClients(): boolean {
    for (const c of this.clients.values()) {
      if (c.authenticated) return true;
    }
    return false;
  }

  private async syncSessionListIfChanged(forceRemote = false): Promise<void> {
    if (this.syncInFlight || !this.hasAuthenticatedClients()) return;
    this.syncInFlight = true;
    try {
      const sessions = await this.listAllSessions(undefined, this.lastListLimit, {
        forceRemote,
      });
      const fingerprint = computeSessionListFingerprint(sessions);
      if (fingerprint === this.lastListFingerprint) return;
      this.lastListFingerprint = fingerprint;
      this.broadcast({
        type: 'sessions.list.result',
        sessions,
      });
    } catch {
      // Ignore transient background sync errors
    } finally {
      this.syncInFlight = false;
    }
  }

  private subscribeClient(client: ClientSink, provider: ProviderId, sessionId: string): void {
    const key = makeSessionKey(provider, sessionId);
    const hadAny = this.hasAnySubscriber(key);
    client.subscriptions.add(key);
    if (!hadAny) {
      this.adapters.get(provider)?.watchSession?.(sessionId);
    }
  }

  private maybeUnwatchSessionKey(key: string): void {
    if (this.hasAnySubscriber(key)) return;
    const sep = key.indexOf(':');
    if (sep <= 0) return;
    const provider = key.slice(0, sep) as ProviderId;
    const sessionId = key.slice(sep + 1);
    this.adapters.get(provider)?.unwatchSession?.(sessionId);
  }

  private hasAnySubscriber(key: string): boolean {
    for (const c of this.clients.values()) {
      if (c.subscriptions.has(key)) return true;
    }
    return false;
  }

  private requireAdapter(provider: ProviderId): AgentAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error(`Provider "${provider}" is not registered.`);
    }
    if (!adapter.getStatus().available) {
      throw new Error(
        adapter.getStatus().reason || `Provider "${provider}" is not available on this computer.`,
      );
    }
    return adapter;
  }

  private broadcast(message: ServerMessage): void {
    for (const client of this.clients.values()) {
      if (client.authenticated) {
        client.send(message);
      }
    }
  }

  private broadcastToSession(
    provider: ProviderId,
    sessionId: string,
    message: ServerMessage,
  ): void {
    const key = makeSessionKey(provider, sessionId);
    for (const client of this.clients.values()) {
      if (client.authenticated && client.subscriptions.has(key)) {
        client.send(message);
      }
    }
  }

  private timingSafeTokenEqual(input: string): boolean {
    return constantTimeTokenEqual(input, this.token);
  }
}
