import type {
  ChatMessage,
  ClaudePermissionMode,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderId,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';

export interface AdapterSessionHistory {
  session: SessionSummary;
  messages: ChatMessage[];
  pendingInteractions: InteractionRequest[];
}

export interface AdapterEvents {
  onStatusChange: (status: ProviderStatus) => void;
  onSessionUpdated: (session: SessionSummary) => void;
  onHistoryReplaced?: (
    provider: ProviderId,
    sessionId: string,
    session: SessionSummary,
    messages: ChatMessage[],
    pendingInteractions: InteractionRequest[],
  ) => void;
  onMessageUpsert: (provider: ProviderId, sessionId: string, message: ChatMessage) => void;
  onMessageDelta: (
    provider: ProviderId,
    sessionId: string,
    messageId: string,
    role: 'assistant' | 'reasoning' | 'tool',
    delta: string,
    turnId?: string,
  ) => void;
  onInteractionRequested: (interaction: InteractionRequest) => void;
  onInteractionResolved: (provider: ProviderId, sessionId: string, interactionId: string) => void;
  onNotification: (
    kind: 'turn_completed' | 'turn_failed' | 'interaction_required',
    provider: ProviderId,
    sessionId: string,
    title: string,
    body: string,
  ) => void;
}

export interface AgentAdapter {
  readonly id: ProviderId;
  readonly displayName: string;

  init(events: AdapterEvents): Promise<void>;
  dispose(): Promise<void>;
  getStatus(): ProviderStatus;

  listSessions(limit?: number, options?: { forceRemote?: boolean }): Promise<SessionSummary[]>;
  getHistory(sessionId: string): Promise<AdapterSessionHistory>;
  createSession(options: {
    cwd?: string;
    remoteHost?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary>;
  forkSession?(
    sessionId: string,
    options?: { prompt?: string; attachments?: MessageAttachment[] },
  ): Promise<SessionSummary>;
  updateSessionSettings?(
    sessionId: string,
    settings: {
      model?: string;
      reasoningEffort?: string;
      permissionMode?: ClaudePermissionMode;
    },
  ): Promise<SessionSummary>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string; attachments?: MessageAttachment[] },
  ): Promise<void>;
  cancelTurn(sessionId: string): Promise<void>;
  respondInteraction(reply: InteractionReply): Promise<void>;

  /** Optional live-sync hooks invoked while >=1 client is actively viewing a session. */
  watchSession?(sessionId: string): void;
  unwatchSession?(sessionId: string): void;

  /** Optional reconnect hook (e.g. re-establish SSH remote hosts or local server). */
  reconnect?(remoteHost?: string): Promise<void>;
}
