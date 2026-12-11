import type {
  ChatMessage,
  ClaudePermissionMode,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderId,
  ProviderStatus,
  SessionSummary,
} from './types.js';

export type ClientMessage =
  | {
      type: 'hello';
      token: string;
      protocolVersion: number;
      clientName?: string;
      locale?: 'en' | 'zh';
    }
  | {
      type: 'client.locale';
      locale: 'en' | 'zh';
    }
  | {
      type: 'provider.reconnect';
      requestId?: string;
      provider: ProviderId;
      remoteHost?: string;
    }
  | {
      type: 'ping';
      ts: number;
    }
  | {
      type: 'providers.list';
      requestId?: string;
    }
  | {
      type: 'sessions.list';
      requestId?: string;
      provider?: ProviderId;
      limit?: number;
    }
  | {
      type: 'session.subscribe';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
    }
  | {
      type: 'session.unsubscribe';
      provider: ProviderId;
      sessionId: string;
    }
  | {
      type: 'session.create';
      requestId?: string;
      provider: ProviderId;
      cwd?: string;
      remoteHost?: string;
      prompt?: string;
      model?: string;
      reasoningEffort?: string;
    }
  | {
      type: 'session.fork';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
      prompt?: string;
      attachments?: MessageAttachment[];
    }
  | {
      type: 'session.update';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
      model?: string;
      reasoningEffort?: string;
      permissionMode?: ClaudePermissionMode;
    }
  | {
      type: 'prompt.send';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
      prompt: string;
      cwd?: string;
      attachments?: MessageAttachment[];
    }
  | {
      type: 'turn.cancel';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
    }
  | {
      type: 'interaction.reply';
      requestId?: string;
      reply: InteractionReply;
    };

export type ServerNotificationKind =
  | 'turn_completed'
  | 'turn_failed'
  | 'interaction_required';

export type ServerMessage =
  | {
      type: 'welcome';
      protocolVersion: number;
      hostName: string;
      defaultCwd: string;
      providers: ProviderStatus[];
      serverTime: number;
    }
  | {
      type: 'pong';
      ts: number;
      serverTime: number;
    }
  | {
      type: 'error';
      requestId?: string;
      code: string;
      message: string;
      provider?: ProviderId;
      sessionId?: string;
    }
  | {
      type: 'ack';
      requestId?: string;
      ok: boolean;
      message?: string;
    }
  | {
      type: 'providers.updated';
      providers: ProviderStatus[];
    }
  | {
      type: 'sessions.list.result';
      requestId?: string;
      sessions: SessionSummary[];
    }
  | {
      type: 'session.updated';
      session: SessionSummary;
    }
  | {
      type: 'session.history';
      requestId?: string;
      provider: ProviderId;
      sessionId: string;
      session: SessionSummary;
      messages: ChatMessage[];
      pendingInteractions: InteractionRequest[];
    }
  | {
      type: 'session.created';
      requestId?: string;
      session: SessionSummary;
    }
  | {
      type: 'message.upsert';
      provider: ProviderId;
      sessionId: string;
      message: ChatMessage;
    }
  | {
      type: 'message.delta';
      provider: ProviderId;
      sessionId: string;
      messageId: string;
      role: 'assistant' | 'reasoning' | 'tool';
      delta: string;
      turnId?: string;
    }
  | {
      type: 'interaction.requested';
      interaction: InteractionRequest;
    }
  | {
      type: 'interaction.resolved';
      interactionId: string;
      sessionId: string;
      provider: ProviderId;
    }
  | {
      type: 'notification';
      kind: ServerNotificationKind;
      provider: ProviderId;
      sessionId: string;
      title: string;
      body: string;
      createdAt: number;
    };

export function makeSessionKey(provider: ProviderId, sessionId: string): string {
  return `${provider}:${sessionId}`;
}
