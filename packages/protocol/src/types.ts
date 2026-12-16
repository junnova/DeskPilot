export const PROTOCOL_VERSION = 1 as const;

export type ProviderId = 'antigravity' | 'codex' | 'claude' | 'gemini' | 'demo';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'error';

export interface ProviderCapabilities {
  streaming: boolean;
  approvals: boolean;
  userInput: boolean;
  createSession: boolean;
  /** False for providers available only through SSH. */
  createLocalSession?: boolean;
  cancelTurn: boolean;
  resumeSession: boolean;
}

export interface ProviderModelOption {
  id: string;
  displayName: string;
  supportedEfforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface ProviderSshHostStatus {
  alias: string;
  displayName: string;
  connected: boolean;
  writable?: boolean;
  reason?: string;
}

export interface ProviderStatus {
  id: ProviderId;
  displayName: string;
  available: boolean;
  connected: boolean;
  version?: string;
  reason?: string;
  models?: ProviderModelOption[];
  sshHosts?: ProviderSshHostStatus[];
  capabilities: ProviderCapabilities;
}

export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan';

export interface SessionContextUsage {
  usedTokens: number;
  contextWindow?: number;
  totalTokens?: number;
  percent?: number;
}

export interface SessionSummary {
  id: string;
  provider: ProviderId;
  title: string;
  cwd: string;
  remoteHost?: string;
  status: SessionStatus;
  updatedAt: number;
  createdAt: number;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: ClaudePermissionMode;
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  lastTurnDurationMs?: number;
  contextUsage?: SessionContextUsage;
  pendingInteractionCount: number;
  preview?: string;
}

export interface ToolFileChange {
  path: string;
  kind?: string;
  diff?: string;
}

/** Read-only push preview. No file paths, attachment handles or approval controls. */
export interface SessionPreview {
  title: string;
  status: SessionStatus;
  messages: { role: 'user' | 'assistant'; content: string }[];
}

export interface ToolCallInfo {
  name: string;
  status: 'running' | 'completed' | 'failed' | 'declined';
  command?: string;
  cwd?: string;
  input?: string;
  output?: string;
  files?: ToolFileChange[];
  exitCode?: number | null;
  durationMs?: number | null;
}

export type ChatRole = 'user' | 'assistant' | 'system' | 'tool' | 'reasoning';

export interface MessageAttachment {
  id: string;
  name: string;
  /** Absolute path on the target host (local machine or SSH host), or HTTP(S) URL. */
  path: string;
  mimeType: string;
  size?: number;
  kind: 'image' | 'file';
  remoteHost?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  createdAt: number;
  streaming?: boolean;
  turnId?: string;
  tool?: ToolCallInfo;
  attachments?: MessageAttachment[];
}

export interface UserInputOption {
  label: string;
  description?: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: UserInputOption[];
}

export type InteractionKind = 'command_approval' | 'file_approval' | 'user_input';

export interface InteractionRequest {
  id: string;
  sessionId: string;
  provider: ProviderId;
  turnId?: string;
  kind: InteractionKind;
  title: string;
  description?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  files?: ToolFileChange[];
  questions?: UserInputQuestion[];
  createdAt: number;
}

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface InteractionReply {
  interactionId: string;
  sessionId: string;
  provider: ProviderId;
  decision?: ApprovalDecision;
  answers?: Record<string, string[]>;
}

export type VoiceRouteAction =
  | { action: 'send_prompt'; prompt: string }
  | { action: 'cancel_turn' }
  | { action: 'new_session'; provider?: ProviderId; prompt?: string }
  | { action: 'switch_session'; sessionId: string; provider: ProviderId; title: string }
  | { action: 'refresh_sessions' };

export interface VoiceRouteRequest {
  transcript: string;
  activeSessionId?: string;
  activeProvider?: ProviderId;
  sessions?: Array<{
    id: string;
    provider: ProviderId;
    title: string;
  }>;
}

export type GitFileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

export interface GitChangeFile {
  path: string;
  origPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  kind: GitFileChangeKind;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
}

export interface GitStatusResult {
  isGitRepo: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  repoRoot?: string;
  files: GitChangeFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated?: boolean;
}

export interface GitDiffResult {
  path: string;
  diff: string;
  truncated: boolean;
  binary?: boolean;
  isUntracked?: boolean;
}

export type ExternalPushChannel =
  | 'none'
  | 'bark'
  | 'ntfy'
  | 'feishu'
  | 'telegram'
  | 'webhook';

export interface NotificationPushConfig {
  enabled: boolean;
  channel: ExternalPushChannel;
  endpoint: string;
  authToken?: string;
  chatId?: string;
  onInteractionRequired: boolean;
  onTurnCompleted: boolean;
  onTurnFailed: boolean;
  onlyWhenDisconnected: boolean;
}
