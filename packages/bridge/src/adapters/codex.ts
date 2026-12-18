import { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ApprovalDecision,
  ChatMessage,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderModelOption,
  ProviderSshHostStatus,
  ProviderStatus,
  SessionContextUsage,
  SessionStatus,
  SessionSummary,
  ToolFileChange,
  UserInputQuestion,
} from '@deskpilot/protocol';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import { tr } from '../i18n.js';
import {
  buildPromptWithAttachments,
  extractDeskPilotAttachmentsFromText,
  inferMimeType,
  isVisionImageAttachment,
} from '../media.js';
import {
  getCliVersion,
  requireLocalDirectory,
  resolveCliBinary,
  spawnResolvedCli,
  type ResolvedCli,
} from '../utils/cliSpawn.js';

interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcServerRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingCodexInteraction {
  fileItemId?: string;
  requestId: string | number;
  method: string;
  interaction: InteractionRequest;
}

interface CodexThreadRaw {
  id: string;
  preview?: string;
  name?: string | null;
  cwd?: string;
  path?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  createdAt?: number;
  updatedAt?: number;
  status?: { type?: string; activeFlags?: string[] };
  turns?: CodexTurnRaw[];
}

interface CodexModelRaw {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
}

interface CodexTurnErrorRaw {
  message?: string;
  additionalDetails?: string | null;
  codexErrorInfo?: unknown;
}

interface CodexTurnRaw {
  id: string;
  status?: string;
  startedAt?: number | null;
  completedAt?: number | null;
  durationMs?: number | null;
  error?: CodexTurnErrorRaw | null;
  items?: CodexItemRaw[];
}

function hasCodexErrorDetail(err?: CodexTurnErrorRaw | null): boolean {
  return Boolean(err?.message?.trim() || err?.additionalDetails?.trim());
}

function formatCodexTurnErrorMessage(err?: CodexTurnErrorRaw | null): string {
  const msg = err?.message?.trim() || '';
  const details = err?.additionalDetails?.trim() || '';
  const combined = msg && details && !msg.includes(details) ? `${msg}\n${details}` : msg || details;
  if (combined) {
    return tr(
      `Codex execution failed: ${combined.slice(0, 600)}`,
      `Codex 执行失败：${combined.slice(0, 600)}`,
    );
  }
  return tr(
    'Codex execution failed. Check model access, subscription quota, or Codex logs on your computer.',
    'Codex 执行失败，请检查当前模型权限、账号额度或电脑端 Codex 日志。',
  );
}

interface CodexTokenUsageBreakdownRaw {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
}

interface CodexThreadTokenUsageRaw {
  total?: CodexTokenUsageBreakdownRaw;
  last?: CodexTokenUsageBreakdownRaw;
  modelContextWindow?: number | null;
}

export function parseCodexTokenUsage(raw: unknown): SessionContextUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const usage = raw as CodexThreadTokenUsageRaw;
  const lastTotal = typeof usage.last?.totalTokens === 'number' ? usage.last.totalTokens : undefined;
  const cumulativeTotal =
    typeof usage.total?.totalTokens === 'number' ? usage.total.totalTokens : undefined;
  const usedTokens = lastTotal ?? cumulativeTotal;
  if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0) {
    return undefined;
  }
  const contextWindow =
    typeof usage.modelContextWindow === 'number' && usage.modelContextWindow > 0
      ? usage.modelContextWindow
      : undefined;
  const percent =
    contextWindow !== undefined
      ? Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100)))
      : undefined;
  return {
    usedTokens,
    contextWindow,
    totalTokens: cumulativeTotal,
    percent,
  };
}

/**
 * Reads the latest `token_count` event from the tail of a local Codex rollout JSONL file
 * so historical and Desktop-owned threads immediately show context usage before a new turn runs.
 */
export function readCodexRolloutTokenUsage(filePath?: string | null): SessionContextUsage | undefined {
  if (!filePath) return undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const readSize = Math.min(stat.size, 256 * 1024);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      const bytesRead = fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('token_count')) continue;
        try {
          const obj = JSON.parse(line) as {
            payload?: {
              type?: string;
              info?: {
                last_token_usage?: { total_tokens?: number };
                total_token_usage?: { total_tokens?: number };
                model_context_window?: number | null;
              };
            };
          };
          const info = obj.payload?.info;
          if (!info) continue;
          const usedTokens =
            typeof info.last_token_usage?.total_tokens === 'number'
              ? info.last_token_usage.total_tokens
              : typeof info.total_token_usage?.total_tokens === 'number'
                ? info.total_token_usage.total_tokens
                : undefined;
          if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0) {
            continue;
          }
          const contextWindow =
            typeof info.model_context_window === 'number' && info.model_context_window > 0
              ? info.model_context_window
              : undefined;
          const totalTokens =
            typeof info.total_token_usage?.total_tokens === 'number'
              ? info.total_token_usage.total_tokens
              : undefined;
          const percent =
            contextWindow !== undefined
              ? Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100)))
              : undefined;
          return { usedTokens, contextWindow, totalTokens, percent };
        } catch {
          // ignore malformed partial first line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore missing/unreadable rollout path
  }
  return undefined;
}

interface CodexItemRaw {
  id: string;
  type: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  content?: Array<{ type?: string; text?: string; path?: string; url?: string }>;
  text?: string;
  summary?: string[];
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  changes?: Array<{ path?: string; kind?: { type?: string } | string; diff?: string }>;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | null;
}

interface CodexWatcherState {
  timer: NodeJS.Timeout;
  inFlight: boolean;
  signatures: Map<string, string>;
  lastStatus?: SessionStatus;
  lastTitle?: string;
}

export interface CodexSshHostSpec {
  alias: string;
  displayName: string;
  sshPort?: number | null;
}

export function encodeCodexSessionId(remoteHost: string | undefined, rawThreadId: string): string {
  return remoteHost ? `ssh::${remoteHost}::${rawThreadId}` : rawThreadId;
}

export function decodeCodexSessionId(sessionId: string): {
  remoteHost?: string;
  rawThreadId: string;
} {
  if (sessionId.startsWith('ssh::')) {
    const rest = sessionId.slice(5);
    const sep = rest.indexOf('::');
    if (sep > 0) {
      return {
        remoteHost: rest.slice(0, sep),
        rawThreadId: rest.slice(sep + 2),
      };
    }
  }
  return { rawThreadId: sessionId };
}

/**
 * Discovers Codex Desktop managed SSH hosts from `~/.codex/.codex-global-state.json`
 * and merges them with any manually supplied `--ssh-hosts`.
 */
export function discoverCodexSshHosts(extraHosts: string[] = []): CodexSshHostSpec[] {
  const byAlias = new Map<string, CodexSshHostSpec>();

  try {
    const globalStatePath = path.join(os.homedir(), '.codex', '.codex-global-state.json');
    if (fs.existsSync(globalStatePath)) {
      const gs = JSON.parse(fs.readFileSync(globalStatePath, 'utf8')) as {
        'codex-managed-remote-connections'?: Array<{
          hostId?: string;
          displayName?: string;
          alias?: string | null;
          hostname?: string | null;
          sshPort?: number | null;
        }>;
      };
      const conns = gs['codex-managed-remote-connections'] || [];
      for (const c of conns) {
        const alias = (c.alias || c.hostname || '').trim();
        if (!alias) continue;
        byAlias.set(alias, {
          alias,
          displayName: c.displayName || alias,
          sshPort: c.sshPort ?? null,
        });
      }
    }
  } catch {
    // Ignore unreadable global state
  }

  for (const raw of extraHosts) {
    const alias = raw.trim();
    if (!alias || byAlias.has(alias)) continue;
    byAlias.set(alias, { alias, displayName: alias });
  }

  return Array.from(byAlias.values());
}

/**
 * Manages a single `codex app-server` JSON-RPC v2 process — either local or over SSH stdio.
 */
export class CodexEndpoint {
  readonly remoteHost?: string;
  readonly key: string;
  private readonly spawnFactory: () => ChildProcess;
  private readonly events: AdapterEvents | null;
  private readonly releaseLockDelayMs: number;
  private readonly recycleDelayMs: number;
  private readonly pollIntervalMs: number;

  private proc: ChildProcess | null = null;
  private connected = false;
  private disposed = false;
  private recycling = false;
  private inFlightWrites = 0;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, PendingRpc>();
  private readonly resumedThreads = new Set<string>();
  private readonly threadsHoldingLock = new Set<string>();
  private readonly closingProcs = new Set<ChildProcess>();
  private readonly releaseLockTimers = new Map<string, NodeJS.Timeout>();
  private recycleTimer: NodeJS.Timeout | null = null;
  private recyclePromise: Promise<void> | null = null;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly preferredModel = new Map<string, string>();
  private readonly preferredEffort = new Map<string, string>();
  private readonly fileChangesByTurn = new Map<string, Map<string, ToolFileChange[]>>();
  private instanceId = '';
  private interactionSequence = 0;
  private readonly activeTurns = new Map<string, string>();
  private readonly activeTurnStartedAt = new Map<string, number>();
  private readonly lastTurnDurationMs = new Map<string, number>();
  private readonly contextUsageByThread = new Map<string, SessionContextUsage>();
  private readonly failedTurnErrors = new Map<string, Map<string, ChatMessage>>();
  private readonly pendingInteractions = new Map<string, PendingCodexInteraction>();
  private readonly watchers = new Map<string, CodexWatcherState>();
  private models: ProviderModelOption[] = [];
  private startPromise: Promise<void> | null = null;
  private lastError?: string;

  constructor(options: {
    remoteHost?: string;
    spawnFactory: () => ChildProcess;
    events: AdapterEvents | null;
    releaseLockDelayMs?: number;
    recycleDelayMs?: number;
    pollIntervalMs?: number;
  }) {
    this.remoteHost = options.remoteHost;
    this.key = options.remoteHost ? `ssh-${options.remoteHost}` : 'local';
    this.spawnFactory = options.spawnFactory;
    this.events = options.events;
    this.releaseLockDelayMs = options.releaseLockDelayMs ?? 1000;
    this.recycleDelayMs = options.recycleDelayMs ?? 250;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
  }

  get isConnected(): boolean {
    return this.connected || this.recycling;
  }

  get errorReason(): string | undefined {
    return this.lastError;
  }

  get availableModels(): ProviderModelOption[] {
    return this.models;
  }

  hasInteraction(interactionId: string): boolean {
    return this.pendingInteractions.has(interactionId);
  }

  async ensureStarted(): Promise<void> {
    if (this.recyclePromise) {
      await this.recyclePromise;
    }
    if (this.disposed) throw new Error('Codex endpoint disposed');
    if (this.connected && this.proc) return;
    if (this.startPromise) return this.startPromise;
    if (this.proc) this.closeProcess(new Error('Codex initialization failed'));

    const start = this.startAppServer().finally(() => {
      if (this.startPromise === start) this.startPromise = null;
    });
    this.startPromise = start;
    return start;
  }

  private retireProcess(error: Error): void {
    this.proc = null;
    this.startPromise = null;
    this.connected = false;
    this.resumedThreads.clear();
    this.threadsHoldingLock.clear();
    this.fileChangesByTurn.clear();
    this.cancelScheduledRecycle();
    for (const timer of this.releaseLockTimers.values()) clearTimeout(timer);
    this.releaseLockTimers.clear();
    for (const rpc of this.pendingRpc.values()) {
      clearTimeout(rpc.timer);
      rpc.reject(error);
    }
    this.pendingRpc.clear();
    const affected = new Set(this.activeTurns.keys());
    this.activeTurns.clear();
    this.activeTurnStartedAt.clear();
    for (const [id, { interaction }] of this.pendingInteractions) {
      affected.add(decodeCodexSessionId(interaction.sessionId).rawThreadId);
      this.events?.onInteractionResolved('codex', interaction.sessionId, id);
    }
    this.pendingInteractions.clear();
    for (const id of affected) this.refreshSessionStatus(id, 'error');
  }

  private closeProcess(error: Error): void {
    const old = this.proc;
    this.retireProcess(error);
    if (!old) return;
    this.closingProcs.add(old);
    try { old.stdin?.end(); } catch { /* already closed */ }
    try { old.kill(); } catch { /* already exited */ }
  }

  async forceReconnect(): Promise<void> {
    if (this.recyclePromise) await this.recyclePromise;
    if (this.disposed) return;
    this.closeProcess(new Error('Codex connection replaced'));
    this.lastError = undefined;
    await this.ensureStarted();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.connected = false;
    this.recycling = false;
    for (const rawId of Array.from(this.watchers.keys())) {
      this.unwatchThread(rawId);
    }
    this.closeProcess(new Error(`Codex endpoint (${this.key}) disposed`));
  }

  async listSessions(limit = 100): Promise<SessionSummary[]> {
    await this.ensureStarted();
    const res = (await this.rpc('thread/list', {
      limit,
      archived: false,
      sortKey: 'updated_at',
      sortDirection: 'desc',
    })) as { data?: CodexThreadRaw[] };

    const activeRawIds = new Set<string>();
    const byId = new Map<string, SessionSummary>();
    for (const t of res?.data || []) {
      activeRawIds.add(t.id);
      const summary = this.upsertThreadSummary(t);
      const prev = byId.get(summary.id);
      if (!prev || summary.updatedAt >= prev.updatedAt) {
        byId.set(summary.id, summary);
      }
    }
    // Prune archived/deleted threads from local cache
    for (const rawId of Array.from(this.sessions.keys())) {
      if (!activeRawIds.has(rawId) && !this.activeTurns.has(rawId)) {
        this.sessions.delete(rawId);
      }
    }
    return Array.from(byId.values());
  }

  async getHistory(rawThreadId: string): Promise<AdapterSessionHistory> {
    await this.ensureStarted();
    const res = (await this.rpc('thread/read', {
      threadId: rawThreadId,
      includeTurns: true,
    })) as { thread: CodexThreadRaw };

    const thread = res.thread;
    if (!this.remoteHost && thread.path) {
      const diskUsage = readCodexRolloutTokenUsage(thread.path);
      if (diskUsage) {
        this.contextUsageByThread.set(rawThreadId, diskUsage);
      }
    }
    const summary = this.upsertThreadSummary(thread);
    const publicId = summary.id;
    const messages: ChatMessage[] = [];
    let hasInProgressTurn = false;
    const cachedErrors = this.failedTurnErrors.get(rawThreadId);
    const emittedErrorTurnIds = new Set<string>();

    for (const turn of thread.turns || []) {
      if (turn.status === 'inProgress') {
        hasInProgressTurn = true;
        // Do NOT add external desktop-owned turns to `this.activeTurns`,
        // otherwise `pollWatchedThread` would stop polling and freeze on "running".
        summary.activeTurnId = turn.id;
        const startedMs =
          typeof turn.startedAt === 'number' && turn.startedAt > 0
            ? turn.startedAt * 1000
            : this.activeTurnStartedAt.get(rawThreadId) || Date.now();
        this.activeTurnStartedAt.set(rawThreadId, startedMs);
        summary.activeTurnStartedAt = startedMs;
        summary.status = this.hasPendingApproval(rawThreadId) ? 'waiting_approval' : 'running';
      } else {
        const dur =
          typeof turn.durationMs === 'number' && turn.durationMs >= 0
            ? turn.durationMs
            : typeof turn.startedAt === 'number' &&
                typeof turn.completedAt === 'number' &&
                turn.completedAt >= turn.startedAt
              ? (turn.completedAt - turn.startedAt) * 1000
              : undefined;
        if (dur !== undefined) {
          this.lastTurnDurationMs.set(rawThreadId, dur);
          summary.lastTurnDurationMs = dur;
        }
      }
      for (const item of turn.items || []) {
        const msg = this.mapThreadItemToMessage(publicId, turn.id, item);
        if (msg) messages.push(msg);
      }
      const cachedErr = cachedErrors?.get(turn.id);
      if (turn.status === 'failed' || hasCodexErrorDetail(turn.error) || cachedErr) {
        const errTs =
          typeof turn.completedAt === 'number' && turn.completedAt > 0
            ? turn.completedAt * 1000
            : cachedErr?.createdAt || Date.now();
        const errMsg = hasCodexErrorDetail(turn.error)
          ? this.recordFailedTurnError(rawThreadId, turn.id, turn.error, errTs)
          : cachedErr || this.recordFailedTurnError(rawThreadId, turn.id, turn.error, errTs);
        messages.push(errMsg);
        emittedErrorTurnIds.add(turn.id);
      }
    }

    if (cachedErrors) {
      for (const [turnId, errMsg] of cachedErrors.entries()) {
        if (!emittedErrorTurnIds.has(turnId)) {
          messages.push(errMsg);
        }
      }
    }

    if (!hasInProgressTurn && !this.activeTurns.has(rawThreadId) && !this.hasPendingApproval(rawThreadId)) {
      summary.activeTurnId = undefined;
      summary.activeTurnStartedAt = undefined;
      this.activeTurnStartedAt.delete(rawThreadId);
      if (summary.status === 'running') {
        summary.status = 'idle';
      }
    }
    this.sessions.set(rawThreadId, summary);

    const pending = this.getPendingInteractionsForThread(rawThreadId);
    summary.pendingInteractionCount = pending.length;
    return {
      session: summary,
      messages,
      pendingInteractions: pending,
    };
  }

  async createSession(options: {
    cwd?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    this.inFlightWrites += 1;
    this.cancelScheduledRecycle();
    try {
      await this.ensureStarted();
      const res = (await this.rpc('thread/start', {
        cwd: options.cwd || (this.remoteHost ? null : process.cwd()),
        model: options.model || null,
        approvalPolicy: 'on-request',
      })) as { thread: CodexThreadRaw };

      if (options.model) {
        this.preferredModel.set(res.thread.id, options.model);
      }
      if (options.reasoningEffort) {
        this.preferredEffort.set(res.thread.id, options.reasoningEffort);
      }

      const summary = this.upsertThreadSummary({
        ...res.thread,
        model: res.thread.model || options.model || null,
        reasoningEffort: res.thread.reasoningEffort || options.reasoningEffort || null,
      });
      this.resumedThreads.add(res.thread.id);
      this.threadsHoldingLock.add(res.thread.id);

      if (options.prompt?.trim()) {
        await this.sendPrompt(res.thread.id, options.prompt.trim());
      } else {
        this.scheduleThreadLockRelease(res.thread.id);
      }
      return this.sessions.get(res.thread.id) || summary;
    } finally {
      this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    }
  }

  async forkSession(
    rawThreadId: string,
    options?: { prompt?: string; attachments?: MessageAttachment[] },
  ): Promise<SessionSummary> {
    this.inFlightWrites += 1;
    this.cancelScheduledRecycle();
    try {
      await this.ensureStarted();
      const res = (await this.rpc('thread/fork', {
        threadId: rawThreadId,
        excludeTurns: true,
        approvalPolicy: 'on-request',
      })) as { thread: CodexThreadRaw; model?: string; reasoningEffort?: string | null };

      const forkedId = res.thread.id;
      const inheritedModel = this.preferredModel.get(rawThreadId) || res.model || res.thread.model || undefined;
      const inheritedEffort =
        this.preferredEffort.get(rawThreadId) ||
        res.reasoningEffort ||
        res.thread.reasoningEffort ||
        undefined;
      if (inheritedModel) this.preferredModel.set(forkedId, inheritedModel);
      if (inheritedEffort) this.preferredEffort.set(forkedId, inheritedEffort);

      const sourceSession = this.sessions.get(rawThreadId);
      const summary = this.upsertThreadSummary({
        ...res.thread,
        name: res.thread.name || sourceSession?.title || null,
        cwd: res.thread.cwd || sourceSession?.cwd,
        model: inheritedModel || null,
        reasoningEffort: inheritedEffort || null,
      });
      this.resumedThreads.add(forkedId);
      this.threadsHoldingLock.add(forkedId);

      const hasPrompt = Boolean(options?.prompt?.trim() || options?.attachments?.length);
      if (hasPrompt) {
        await this.sendPrompt(forkedId, options?.prompt || '', options?.attachments);
      } else {
        this.scheduleThreadLockRelease(forkedId);
      }
      return this.sessions.get(forkedId) || summary;
    } finally {
      this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    }
  }

  private cancelScheduledLockRelease(rawThreadId: string): void {
    const existing = this.releaseLockTimers.get(rawThreadId);
    if (existing) {
      clearTimeout(existing);
      this.releaseLockTimers.delete(rawThreadId);
    }
  }

  private cancelScheduledRecycle(): void {
    if (this.recycleTimer) {
      clearTimeout(this.recycleTimer);
      this.recycleTimer = null;
    }
  }

  /**
   * Releases the per-thread writer lock shortly after a turn finishes so Codex Desktop
   * and other local CLIs can resume the thread without hitting an active-writer lock.
   *
   * First sends `thread/unsubscribe`; if `codex app-server` still keeps the thread
   * loaded (current Codex versions retain loaded threads & file locks during an
   * internal inactivity grace period), gracefully recycles the idle `app-server`
   * process via stdin EOF (`op=Shutdown`) and respawns a clean lock-free standby.
   */
  private scheduleThreadLockRelease(rawThreadId: string): void {
    this.cancelScheduledLockRelease(rawThreadId);
    if (!this.resumedThreads.has(rawThreadId) && !this.threadsHoldingLock.has(rawThreadId)) return;
    const timer = setTimeout(() => {
      this.releaseLockTimers.delete(rawThreadId);
      if (
        this.disposed ||
        !this.connected ||
        this.inFlightWrites > 0 ||
        this.activeTurns.has(rawThreadId) ||
        this.hasPendingApproval(rawThreadId)
      ) {
        return;
      }
      void this.releaseThreadLock(rawThreadId);
    }, this.releaseLockDelayMs);
    this.releaseLockTimers.set(rawThreadId, timer);
  }

  private async releaseThreadLock(rawThreadId: string): Promise<void> {
    if (this.resumedThreads.has(rawThreadId)) {
      this.resumedThreads.delete(rawThreadId);
      try {
        await this.rpc('thread/unsubscribe', { threadId: rawThreadId }, 5_000);
      } catch {
        // Older Codex versions or already-unloaded threads may reject; safe to ignore.
      }
    }

    if (this.connected && !this.disposed && this.threadsHoldingLock.size > 0) {
      try {
        const loaded = (await this.rpc('thread/loaded/list', {}, 4_000)) as { data?: string[] };
        const loadedSet = new Set(loaded?.data || []);
        for (const tid of Array.from(this.threadsHoldingLock)) {
          if (!loadedSet.has(tid)) {
            this.threadsHoldingLock.delete(tid);
          }
        }
      } catch {
        // If thread/loaded/list is unavailable, assume threadsHoldingLock still require recycle.
      }
    }

    if (this.threadsHoldingLock.size > 0) {
      this.scheduleIdleRecycle(this.recycleDelayMs);
    }
  }

  private scheduleIdleRecycle(delayMs = this.recycleDelayMs): void {
    this.cancelScheduledRecycle();
    if (this.disposed || this.threadsHoldingLock.size === 0) return;
    this.recycleTimer = setTimeout(() => {
      this.recycleTimer = null;
      void this.maybeRecycleIdleProcess();
    }, delayMs);
  }

  private async maybeRecycleIdleProcess(): Promise<void> {
    if (
      this.disposed ||
      this.recycling ||
      !this.connected ||
      !this.proc ||
      this.threadsHoldingLock.size === 0
    ) {
      return;
    }
    if (
      this.activeTurns.size > 0 ||
      this.pendingInteractions.size > 0 ||
      this.inFlightWrites > 0
    ) {
      return;
    }
    // Defer briefly if a read RPC (thread/read, thread/list) is mid-flight.
    if (this.pendingRpc.size > 0) {
      this.scheduleIdleRecycle(Math.max(200, this.recycleDelayMs));
      return;
    }

    this.recyclePromise = this.performProcessRecycle().finally(() => {
      this.recyclePromise = null;
    });
    await this.recyclePromise;
  }

  private async performProcessRecycle(): Promise<void> {
    const oldProc = this.proc;
    if (!oldProc || this.disposed) return;

    this.recycling = true;
    this.closingProcs.add(oldProc);
    this.retireProcess(new Error('Codex standby recycled'));

    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          resolve();
        };
        const killTimer = setTimeout(() => {
          try {
            oldProc.kill();
          } catch {
            // ignore
          }
          finish();
        }, 1500);
        oldProc.once('exit', finish);
        try {
          oldProc.stdin?.end();
        } catch {
          try {
            oldProc.kill();
          } catch {
            // ignore
          }
          finish();
        }
      });

      if (!this.disposed) {
        await this.startAppServer();
      }
    } catch (err) {
      if (!this.disposed) {
        this.lastError = tr(
          `codex (${this.key}) failed to reconnect after releasing lock: ${err instanceof Error ? err.message : String(err)}`,
          `codex (${this.key}) 释放锁后重连失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      this.recycling = false;
    }
  }

  private async ensureThreadResumed(rawThreadId: string): Promise<void> {
    if (this.resumedThreads.has(rawThreadId)) return;
    const doResume = () =>
      this.rpc('thread/resume', {
        threadId: rawThreadId,
        excludeTurns: true,
        approvalPolicy: 'on-request',
      });

    try {
      await doResume();
      this.resumedThreads.add(rawThreadId);
      this.threadsHoldingLock.add(rawThreadId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/is closing/i.test(msg)) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        await doResume();
        this.resumedThreads.add(rawThreadId);
        this.threadsHoldingLock.add(rawThreadId);
        return;
      }
      throw err;
    }
  }

  async updateThreadSettings(
    rawThreadId: string,
    settings: { model?: string; reasoningEffort?: string },
  ): Promise<SessionSummary> {
    if (settings.model !== undefined) {
      const m = settings.model.trim();
      if (m) this.preferredModel.set(rawThreadId, m);
      else this.preferredModel.delete(rawThreadId);
    }
    if (settings.reasoningEffort !== undefined) {
      const e = settings.reasoningEffort.trim();
      if (e) this.preferredEffort.set(rawThreadId, e);
      else this.preferredEffort.delete(rawThreadId);
    }

    const existing = this.sessions.get(rawThreadId);
    const now = Date.now();
    const updated: SessionSummary = existing
      ? {
          ...existing,
          model: this.preferredModel.get(rawThreadId) ?? existing.model,
          reasoningEffort: this.preferredEffort.get(rawThreadId) ?? existing.reasoningEffort,
        }
      : {
          id: encodeCodexSessionId(this.remoteHost, rawThreadId),
          provider: 'codex',
          title: tr('Codex Session', 'Codex 会话'),
          cwd: process.cwd(),
          remoteHost: this.remoteHost,
          status: 'idle',
          createdAt: now,
          updatedAt: now,
          model: this.preferredModel.get(rawThreadId),
          reasoningEffort: this.preferredEffort.get(rawThreadId),
          pendingInteractionCount: 0,
        };
    this.sessions.set(rawThreadId, updated);
    this.events?.onSessionUpdated(updated);
    return updated;
  }

  async sendPrompt(
    rawThreadId: string,
    prompt: string,
    attachments?: MessageAttachment[],
  ): Promise<void> {
    this.inFlightWrites += 1;
    this.cancelScheduledLockRelease(rawThreadId);
    this.cancelScheduledRecycle();
    try {
      await this.ensureStarted();

      const validAttachments = attachments || [];
      const visionImages = validAttachments.filter(
        (att) => att.kind === 'image' && isVisionImageAttachment(att.mimeType, att.name),
      );
      const otherFiles = validAttachments.filter(
        (att) => !(att.kind === 'image' && isVisionImageAttachment(att.mimeType, att.name)),
      );

      const textForTurn = buildPromptWithAttachments(prompt, otherFiles);
      const input: Array<Record<string, unknown>> = [];
      if (textForTurn) {
        input.push({ type: 'text', text: textForTurn, text_elements: [] });
      }
      for (const img of visionImages) {
        input.push({ type: 'localImage', path: img.path });
      }
      if (input.length === 0) return;

      const turnParams: Record<string, unknown> = {
        threadId: rawThreadId,
        input,
      };
      const desiredModel = this.preferredModel.get(rawThreadId);
      const desiredEffort = this.preferredEffort.get(rawThreadId);
      if (desiredModel) turnParams.model = desiredModel;
      if (desiredEffort) turnParams.effort = desiredEffort;

      let res: { turn?: CodexTurnRaw };
      try {
        await this.ensureThreadResumed(rawThreadId);
        try {
          res = (await this.rpc('turn/start', turnParams)) as { turn?: CodexTurnRaw };
        } catch (startErr) {
          const startMsg = startErr instanceof Error ? startErr.message : String(startErr);
          if (/thread not (found|loaded)/i.test(startMsg)) {
            this.resumedThreads.delete(rawThreadId);
            await this.ensureThreadResumed(rawThreadId);
            res = (await this.rpc('turn/start', turnParams)) as { turn?: CodexTurnRaw };
          } else {
            throw startErr;
          }
        }
      } catch (err) {
        if (this.threadsHoldingLock.has(rawThreadId) && !this.activeTurns.has(rawThreadId)) {
          this.scheduleThreadLockRelease(rawThreadId);
        }
        throw formatCodexSendError(err);
      }

      if (res?.turn?.id) {
        this.activeTurns.set(rawThreadId, res.turn.id);
      }

      const titleFallback = prompt.trim() || validAttachments[0]?.name || tr('Attachment message', '附件消息');
      const existing = this.sessions.get(rawThreadId);
      if (existing) {
        const updated: SessionSummary = {
          ...existing,
          status: 'running',
          activeTurnId: res?.turn?.id || existing.activeTurnId,
          updatedAt: Date.now(),
          title:
            existing.title === '新会话' || existing.title === 'New Session' || !existing.title
              ? titleFallback.slice(0, 60)
              : existing.title,
        };
        this.sessions.set(rawThreadId, updated);
        this.events?.onSessionUpdated(updated);
      }
    } finally {
      this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    }
  }

  async cancelTurn(rawThreadId: string): Promise<void> {
    await this.ensureStarted();
    const turnId = this.activeTurns.get(rawThreadId);
    if (!turnId) return;
    await this.rpc('turn/interrupt', {
      threadId: rawThreadId,
      turnId,
    });
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    const entry = this.pendingInteractions.get(reply.interactionId);
    if (!entry || entry.interaction.sessionId !== reply.sessionId || reply.provider !== 'codex' ||
        !this.connected || !this.proc?.stdin?.writable) {
      throw new Error(`Interaction ${reply.interactionId} is no longer pending.`);
    }

    let result: unknown;
    if (
      entry.method === 'item/commandExecution/requestApproval' ||
      entry.method === 'item/fileChange/requestApproval'
    ) {
      const decision: ApprovalDecision = reply.decision || 'decline';
      result = { decision };
    } else if (entry.method === 'item/tool/requestUserInput') {
      const answersObj: Record<string, { answers: string[] }> = {};
      for (const [qId, vals] of Object.entries(reply.answers || {})) {
        answersObj[qId] = { answers: vals };
      }
      result = { answers: answersObj };
    } else {
      result = { decision: reply.decision || 'decline' };
    }

    this.writeJson({ id: entry.requestId, result });
    this.pendingInteractions.delete(reply.interactionId);
    const { rawThreadId } = decodeCodexSessionId(entry.interaction.sessionId);
    this.events?.onInteractionResolved('codex', entry.interaction.sessionId, reply.interactionId);
    this.refreshSessionStatus(rawThreadId);
  }

  watchThread(rawThreadId: string): void {
    if (this.watchers.has(rawThreadId)) return;
    const existing = this.sessions.get(rawThreadId);
    const state: CodexWatcherState = {
      timer: setInterval(() => void this.pollWatchedThread(rawThreadId), this.pollIntervalMs),
      inFlight: false,
      signatures: new Map(),
      lastStatus: existing?.status,
      lastTitle: existing?.title,
    };
    this.watchers.set(rawThreadId, state);
  }

  unwatchThread(rawThreadId: string): void {
    const state = this.watchers.get(rawThreadId);
    if (!state) return;
    clearInterval(state.timer);
    this.watchers.delete(rawThreadId);
  }

  private async pollWatchedThread(rawThreadId: string): Promise<void> {
    const state = this.watchers.get(rawThreadId);
    if (
      !state ||
      state.inFlight ||
      !this.connected ||
      this.recycling ||
      this.activeTurns.has(rawThreadId)
    ) {
      return;
    }

    state.inFlight = true;
    try {
      const history = await this.getHistory(rawThreadId);
      const isInitialSeed = state.signatures.size === 0;
      let changedAny = false;

      const currentIds = new Set(history.messages.map((m) => m.id));
      let hadRemovedMessage = false;
      if (!isInitialSeed) {
        for (const prevId of state.signatures.keys()) {
          if (!currentIds.has(prevId)) {
            hadRemovedMessage = true;
            break;
          }
        }
      }

      if (hadRemovedMessage) {
        state.signatures.clear();
        for (const msg of history.messages) {
          const sig = `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}:${msg.tool?.status || ''}:${msg.attachments?.length || 0}`;
          state.signatures.set(msg.id, sig);
        }
        changedAny = true;
        this.events?.onHistoryReplaced?.(
          'codex',
          history.session.id,
          history.session,
          history.messages,
          history.pendingInteractions,
        );
      } else {
        for (const msg of history.messages) {
          const sig = `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}:${msg.tool?.status || ''}:${msg.attachments?.length || 0}`;
          if (state.signatures.get(msg.id) !== sig) {
            state.signatures.set(msg.id, sig);
            if (!isInitialSeed) {
              changedAny = true;
              this.events?.onMessageUpsert('codex', history.session.id, msg);
            }
          }
        }
      }

      const statusChanged = state.lastStatus !== history.session.status;
      const titleChanged = state.lastTitle !== history.session.title;
      if (changedAny || statusChanged || titleChanged) {
        state.lastStatus = history.session.status;
        state.lastTitle = history.session.title;
        this.events?.onSessionUpdated(history.session);
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      state.inFlight = false;
    }
  }

  private async startAppServer(): Promise<void> {
    const child = this.spawnFactory();
    this.instanceId = randomUUID();
    this.proc = child;
    this.resumedThreads.clear();
    this.threadsHoldingLock.clear();

    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (this.proc !== child) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleIncoming(msg);
      } catch {
        // Ignore SSH MOTD or non-JSON startup lines
      }
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (process.env.DESKPILOT_DEBUG && text.trim()) {
        console.error(`[codex:${this.key} stderr] ${text.trim()}`);
      }
    });

    child.on('exit', (code) => {
      if (this.closingProcs.delete(child)) {
        return;
      }
      if (this.proc !== child) {
        return;
      }
      const wasConnected = this.connected;
      this.retireProcess(new Error(
        `codex app-server (${this.key}) exited (code=${code})${stderrBuf ? `: ${stderrBuf.trim().slice(-160)}` : ''}`,
      ));
      if (wasConnected && !this.disposed) {
        this.lastError = tr(
          `codex (${this.key}) disconnected (code=${code}); will reconnect on next action`,
          `codex (${this.key}) 已断开 (code=${code})，下次操作将自动重连`,
        );
      }
    });

    await this.rpc(
      'initialize',
      {
        clientInfo: {
          name: 'deskpilot',
          title: 'DeskPilot',
          version: '0.1.0',
        },
        capabilities: null,
      },
      this.remoteHost ? 18_000 : 15_000,
    );
    if (this.proc !== child) throw new Error('Codex connection replaced');
    this.writeJson({ method: 'initialized' });
    this.connected = true;
    this.lastError = undefined;
    if (this.models.length === 0) {
      await this.fetchAvailableModels();
    }
  }

  private async fetchAvailableModels(): Promise<void> {
    try {
      const res = (await this.rpc('model/list', { limit: 30 }, 8_000)) as {
        data?: CodexModelRaw[];
      };
      const mapped: ProviderModelOption[] = [];
      for (const m of res?.data || []) {
        if (m.hidden) continue;
        const id = (m.model || m.id || '').trim();
        if (!id) continue;
        const efforts = (m.supportedReasoningEfforts || [])
          .map((e) => e.reasoningEffort)
          .filter((e): e is string => Boolean(e));
        mapped.push({
          id,
          displayName: m.displayName || id,
          supportedEfforts: efforts.length > 0 ? efforts : undefined,
          defaultEffort: m.defaultReasoningEffort || undefined,
          isDefault: Boolean(m.isDefault),
        });
      }
      if (mapped.length > 0) {
        this.models = mapped;
      }
    } catch {
      // Non-fatal: older Codex servers may not implement model/list
    }
  }

  private rpc(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`codex app-server (${this.key}) is not running`));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Codex RPC timeout (${this.key}): ${method}`));
      }, timeoutMs);

      this.pendingRpc.set(id, { resolve, reject, timer });
      this.writeJson({ method, id, params });
    });
  }

  private writeJson(payload: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleIncoming(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const resp = msg as unknown as JsonRpcResponse;
      const numericId = Number(resp.id);
      const pending = this.pendingRpc.get(numericId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(numericId);
      if (resp.error) {
        pending.reject(new Error(resp.error.message || 'Codex RPC error'));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      this.handleServerRequest(msg as unknown as JsonRpcServerRequest);
      return;
    }

    if (hasMethod) {
      this.handleServerNotification(msg as unknown as JsonRpcNotification);
    }
  }

  private handleServerRequest(req: JsonRpcServerRequest): void {
    const params = req.params || {};
    const rawThreadId = String(params.threadId || '');
    const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
    const turnId = params.turnId ? String(params.turnId) : undefined;
    const interactionId = `codex-req-${this.instanceId}-${++this.interactionSequence}`;

    if (req.method === 'item/commandExecution/requestApproval') {
      const command = params.command ? String(params.command) : undefined;
      const cwd = params.cwd ? String(params.cwd) : undefined;
      const reason = params.reason ? String(params.reason) : undefined;
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'command_approval',
        title: this.remoteHost
          ? tr(`Command approval on SSH (${this.remoteHost})`, `请求在 SSH (${this.remoteHost}) 执行命令`)
          : tr('Command Execution Approval', '请求执行终端命令'),
        description: reason || tr('Codex wants to run a shell command', 'Codex 请求执行命令'),
        command,
        cwd,
        reason,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction);
      return;
    }

    if (req.method === 'item/fileChange/requestApproval') {
      const reason = params.reason ? String(params.reason) : undefined;
      const grantRoot = params.grantRoot ? String(params.grantRoot) : undefined;
      const itemId = params.itemId ? String(params.itemId) : '';
      const rawChanges = Array.isArray(params.changes)
        ? (params.changes as Array<{
            path?: string;
            kind?: { type?: string } | string;
            diff?: string;
          }>)
        : null;
      const filesFromParams: ToolFileChange[] | undefined = rawChanges?.length
        ? rawChanges.map((c) => ({
            path: c.path || 'unknown',
            kind: typeof c.kind === 'string' ? c.kind : c.kind?.type,
            diff: c.diff,
          }))
        : undefined;
      const files = filesFromParams ||
        this.fileChangesByTurn.get(JSON.stringify([rawThreadId, turnId]))?.get(itemId);
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'file_approval',
        title: this.remoteHost
          ? tr(`File edit approval on SSH (${this.remoteHost})`, `请求在 SSH (${this.remoteHost}) 修改文件`)
          : tr('File Change Approval', '请求修改文件'),
        description:
          reason ||
          (grantRoot
            ? tr(`Requesting write access to: ${grantRoot}`, `请求写入目录：${grantRoot}`)
            : tr('Codex wants to apply file changes', 'Codex 请求应用文件修改')),
        cwd: grantRoot,
        reason,
        files,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction, itemId);
      return;
    }

    if (req.method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(params.questions)
        ? (params.questions as Array<{
            id: string;
            header?: string;
            question: string;
            isOther?: boolean;
            isSecret?: boolean;
            options?: Array<{ label: string; description?: string }> | null;
          }>)
        : [];
      const questions: UserInputQuestion[] = rawQuestions.map((q) => ({
        id: q.id,
        header: q.header || tr('Question', '提问'),
        question: q.question,
        isOther: q.isOther,
        isSecret: q.isSecret,
        options: q.options || undefined,
      }));
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'user_input',
        title: questions[0]?.header || tr('Waiting for your answer', '等待你的回答'),
        description: questions[0]?.question,
        questions,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction);
      return;
    }

    this.writeJson({
      id: req.id,
      error: { code: -32601, message: `Unsupported DeskPilot client request: ${req.method}` },
    });
  }

  private registerPendingInteraction(
    rawThreadId: string,
    requestId: string | number,
    method: string,
    interaction: InteractionRequest,
    fileItemId?: string,
  ): void {
    this.resolveServerRequest(requestId);
    this.pendingInteractions.set(interaction.id, { requestId, method, interaction, fileItemId });
    this.events?.onInteractionRequested(interaction);
    this.refreshSessionStatus(rawThreadId);
    const sessionTitle = this.sessions.get(rawThreadId)?.title || tr('Codex Session', 'Codex 会话');
    this.events?.onNotification(
      'interaction_required',
      'codex',
      interaction.sessionId,
      tr(`Approval needed: ${sessionTitle}`, `需要确认：${sessionTitle}`),
      interaction.command || interaction.description || interaction.title,
    );
  }

  private handleServerNotification(notif: JsonRpcNotification): void {
    const p = notif.params || {};

    switch (notif.method) {
      case 'thread/started': {
        if (p.thread) {
          const summary = this.upsertThreadSummary(p.thread as CodexThreadRaw);
          this.events?.onSessionUpdated(summary);
        }
        break;
      }
      case 'thread/name/updated': {
        const rawThreadId = String(p.threadId || '');
        const existing = this.sessions.get(rawThreadId);
        if (existing && typeof p.threadName === 'string' && p.threadName.trim()) {
          const updated = { ...existing, title: p.threadName.trim(), updatedAt: Date.now() };
          this.sessions.set(rawThreadId, updated);
          this.events?.onSessionUpdated(updated);
        }
        break;
      }
      case 'thread/archived':
      case 'thread/deleted': {
        const rawThreadId = String(p.threadId || '');
        if (rawThreadId) {
          this.sessions.delete(rawThreadId);
          this.resumedThreads.delete(rawThreadId);
          this.threadsHoldingLock.delete(rawThreadId);
        }
        break;
      }
      case 'thread/closed': {
        const rawThreadId = String(p.threadId || '');
        if (rawThreadId) {
          this.resumedThreads.delete(rawThreadId);
          this.threadsHoldingLock.delete(rawThreadId);
        }
        break;
      }
      case 'thread/status/changed': {
        const rawThreadId = String(p.threadId || '');
        const rawStatus = p.status as { type?: string; activeFlags?: string[] } | undefined;
        if (rawThreadId && rawStatus?.type === 'notLoaded') {
          this.resumedThreads.delete(rawThreadId);
          this.threadsHoldingLock.delete(rawThreadId);
        }
        const existing = this.sessions.get(rawThreadId);
        if (existing && rawStatus) {
          const updated = {
            ...existing,
            status: this.mapThreadStatus(rawStatus, rawThreadId),
            updatedAt: Date.now(),
          };
          this.sessions.set(rawThreadId, updated);
          this.events?.onSessionUpdated(updated);
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        const rawThreadId = String(p.threadId || '');
        const usage = parseCodexTokenUsage(p.tokenUsage);
        if (rawThreadId && usage) {
          this.contextUsageByThread.set(rawThreadId, usage);
          const existing = this.sessions.get(rawThreadId);
          if (existing) {
            const updated: SessionSummary = {
              ...existing,
              contextUsage: usage,
            };
            this.sessions.set(rawThreadId, updated);
            this.events?.onSessionUpdated(updated);
          }
        }
        break;
      }
      case 'turn/started': {
        const rawThreadId = String(p.threadId || '');
        const turn = p.turn as CodexTurnRaw | undefined;
        if (turn?.id) {
          this.activeTurns.set(rawThreadId, turn.id);
        }
        const startedMs =
          typeof turn?.startedAt === 'number' && turn.startedAt > 0
            ? turn.startedAt * 1000
            : Date.now();
        this.activeTurnStartedAt.set(rawThreadId, startedMs);
        this.refreshSessionStatus(rawThreadId, 'running', turn?.id);
        break;
      }
      case 'turn/completed': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turn = p.turn as CodexTurnRaw | undefined;
        this.fileChangesByTurn.delete(JSON.stringify([rawThreadId, turn?.id]));
        for (const [id, { interaction }] of this.pendingInteractions) {
          if (turn?.id && interaction.sessionId === publicSessionId && interaction.turnId === turn.id) {
            this.pendingInteractions.delete(id);
            this.events?.onInteractionResolved('codex', publicSessionId, id);
          }
        }
        this.activeTurns.delete(rawThreadId);
        const prevStart = this.activeTurnStartedAt.get(rawThreadId);
        this.activeTurnStartedAt.delete(rawThreadId);
        const durMs =
          typeof turn?.durationMs === 'number' && turn.durationMs >= 0
            ? turn.durationMs
            : typeof turn?.startedAt === 'number' &&
                typeof turn?.completedAt === 'number' &&
                turn.completedAt >= turn.startedAt
              ? (turn.completedAt - turn.startedAt) * 1000
              : prevStart
                ? Math.max(0, Date.now() - prevStart)
                : undefined;
        if (durMs !== undefined) {
          this.lastTurnDurationMs.set(rawThreadId, durMs);
        }
        const failed = turn?.status === 'failed';
        const interrupted = turn?.status === 'interrupted';
        this.refreshSessionStatus(rawThreadId, failed ? 'error' : 'idle', undefined);
        const title = this.sessions.get(rawThreadId)?.title || tr('Codex Task', 'Codex 任务');
        if (failed) {
          const errMsg = this.recordFailedTurnError(rawThreadId, turn?.id, turn?.error);
          this.events?.onMessageUpsert('codex', publicSessionId, errMsg);
          this.events?.onNotification(
            'turn_failed',
            'codex',
            publicSessionId,
            tr(`Task failed: ${title}`, `任务失败：${title}`),
            turn?.error?.message || errMsg.content,
          );
        } else if (!interrupted) {
          this.events?.onNotification(
            'turn_completed',
            'codex',
            publicSessionId,
            tr(`Task completed: ${title}`, `任务完成：${title}`),
            tr('Codex finished replying', 'Codex 已完成当前回复'),
          );
        }
        this.scheduleThreadLockRelease(rawThreadId);
        break;
      }
      case 'item/started':
      case 'item/completed': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const item = p.item as CodexItemRaw | undefined;
        if (!item) break;
        if (item.type === 'fileChange' && Array.isArray(item.changes) && item.changes.length > 0) {
          const mappedFiles: ToolFileChange[] = item.changes.map((c) => ({
            path: c.path || 'unknown',
            kind: typeof c.kind === 'string' ? c.kind : c.kind?.type,
            diff: c.diff,
          }));
          if (rawThreadId && turnId && item.id) {
            const key = JSON.stringify([rawThreadId, turnId]);
            const items = this.fileChangesByTurn.get(key) ?? new Map<string, ToolFileChange[]>();
            items.set(item.id, mappedFiles);
            this.fileChangesByTurn.set(key, items);
            for (const pending of this.pendingInteractions.values()) {
              const approval = pending.interaction;
              if (pending.fileItemId === item.id && approval.sessionId === publicSessionId &&
                  approval.turnId === turnId && !approval.files?.some((file) => file.diff?.trim())) {
                pending.interaction = { ...pending.interaction, files: mappedFiles };
                this.events?.onInteractionRequested(pending.interaction);
              }
            }
          }
        }
        const msg = this.mapThreadItemToMessage(
          publicSessionId,
          turnId,
          item,
          notif.method === 'item/started',
        );
        if (msg) {
          this.events?.onMessageUpsert('codex', publicSessionId, msg);
        }
        break;
      }
      case 'item/agentMessage/delta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'assistant', delta, turnId);
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'reasoning', delta, turnId);
        }
        break;
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'tool', delta, turnId);
        }
        break;
      }
      case 'error': {
        const rawThreadId = String(p.threadId || '');
        const turnId =
          typeof p.turnId === 'string' && p.turnId
            ? p.turnId
            : this.activeTurns.get(rawThreadId);
        const willRetry = Boolean(p.willRetry);
        const errObj = p.error as CodexTurnErrorRaw | undefined;
        if (rawThreadId && !willRetry && hasCodexErrorDetail(errObj)) {
          const errMsg = this.recordFailedTurnError(rawThreadId, turnId, errObj);
          this.events?.onMessageUpsert('codex', errMsg.sessionId, errMsg);
        }
        break;
      }
      case 'serverRequest/resolved': {
        this.resolveServerRequest(p.requestId);
        break;
      }
    }
  }

  private recordFailedTurnError(
    rawThreadId: string,
    turnId: string | undefined,
    err?: CodexTurnErrorRaw | null,
    createdAt = Date.now(),
  ): ChatMessage {
    let perThread = this.failedTurnErrors.get(rawThreadId);
    if (!perThread) {
      perThread = new Map();
      this.failedTurnErrors.set(rawThreadId, perThread);
    }
    const key = turnId || `err-${createdAt}`;
    const existing = perThread.get(key);
    if (existing && !hasCodexErrorDetail(err)) {
      return existing;
    }
    const msg: ChatMessage = {
      id: `codex-err-${key}`,
      sessionId: encodeCodexSessionId(this.remoteHost, rawThreadId),
      role: 'system',
      content: formatCodexTurnErrorMessage(err),
      createdAt: existing?.createdAt ?? createdAt,
      turnId,
    };
    perThread.set(key, msg);
    if (perThread.size > 20) {
      const oldestKey = perThread.keys().next().value;
      if (oldestKey) perThread.delete(oldestKey);
    }
    return msg;
  }

  private resolveServerRequest(requestId: unknown): void {
    for (const [key, entry] of this.pendingInteractions) {
      if (entry.requestId !== requestId) continue;
      this.pendingInteractions.delete(key);
      this.events?.onInteractionResolved('codex', entry.interaction.sessionId, key);
      this.refreshSessionStatus(decodeCodexSessionId(entry.interaction.sessionId).rawThreadId);
      return;
    }
  }

  private upsertThreadSummary(t: CodexThreadRaw): SessionSummary {
    const prev = this.sessions.get(t.id);
    const createdAt = t.createdAt ? t.createdAt * 1000 : prev?.createdAt || Date.now();
    const updatedAt = t.updatedAt ? t.updatedAt * 1000 : prev?.updatedAt || createdAt;
    const rawTitle =
      t.name ||
      (t.preview ? cleanCodexUserPrompt(t.preview) : '') ||
      prev?.title ||
      tr('New Session', '新会话');
    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 80);
    const pendingCount = this.getPendingInteractionsForThread(t.id).length;

    const summary: SessionSummary = {
      id: encodeCodexSessionId(this.remoteHost, t.id),
      provider: 'codex',
      title: title || tr('New Session', '新会话'),
      cwd: t.cwd || prev?.cwd || (this.remoteHost ? '~' : process.cwd()),
      remoteHost: this.remoteHost,
      status: this.mapThreadStatus(t.status, t.id),
      createdAt,
      updatedAt,
      model: this.preferredModel.get(t.id) || t.model || prev?.model,
      reasoningEffort: this.preferredEffort.get(t.id) || t.reasoningEffort || prev?.reasoningEffort,
      activeTurnId: this.activeTurns.get(t.id) || prev?.activeTurnId,
      activeTurnStartedAt: this.activeTurnStartedAt.get(t.id) ?? prev?.activeTurnStartedAt,
      lastTurnDurationMs: this.lastTurnDurationMs.get(t.id) ?? prev?.lastTurnDurationMs,
      contextUsage: this.contextUsageByThread.get(t.id) ?? prev?.contextUsage,
      pendingInteractionCount: pendingCount,
      preview: t.preview || prev?.preview,
    };
    this.sessions.set(t.id, summary);
    return summary;
  }

  private mapThreadStatus(
    raw: { type?: string; activeFlags?: string[] } | undefined,
    rawThreadId: string,
  ): SessionStatus {
    const pending = this.getPendingInteractionsForThread(rawThreadId);
    if (pending.some((i) => i.kind === 'command_approval' || i.kind === 'file_approval')) {
      return 'waiting_approval';
    }
    if (pending.some((i) => i.kind === 'user_input')) {
      return 'waiting_input';
    }
    if (!raw) return this.activeTurns.has(rawThreadId) ? 'running' : 'idle';
    if (raw.type === 'active') {
      if (raw.activeFlags?.includes('waitingOnApproval')) return 'waiting_approval';
      if (raw.activeFlags?.includes('waitingOnUserInput')) return 'waiting_input';
      return 'running';
    }
    if (raw.type === 'systemError') return 'error';
    return 'idle';
  }

  private refreshSessionStatus(
    rawThreadId: string,
    explicitStatus?: SessionStatus,
    activeTurnId?: string,
  ): void {
    const existing = this.sessions.get(rawThreadId);
    if (!existing) return;
    const pending = this.getPendingInteractionsForThread(rawThreadId);
    let status: SessionStatus = explicitStatus || existing.status;
    if (pending.some((i) => i.kind !== 'user_input')) {
      status = 'waiting_approval';
    } else if (pending.some((i) => i.kind === 'user_input')) {
      status = 'waiting_input';
    } else if (!explicitStatus) {
      status = this.activeTurns.has(rawThreadId) ? 'running' : 'idle';
    }
    const updated: SessionSummary = {
      ...existing,
      status,
      activeTurnId: explicitStatus === 'idle' || explicitStatus === 'error' ? undefined : (activeTurnId ?? existing.activeTurnId),
      activeTurnStartedAt:
        explicitStatus === 'idle' || explicitStatus === 'error'
          ? undefined
          : (this.activeTurnStartedAt.get(rawThreadId) ?? existing.activeTurnStartedAt),
      lastTurnDurationMs: this.lastTurnDurationMs.get(rawThreadId) ?? existing.lastTurnDurationMs,
      contextUsage: this.contextUsageByThread.get(rawThreadId) ?? existing.contextUsage,
      pendingInteractionCount: pending.length,
      updatedAt: Date.now(),
    };
    this.sessions.set(rawThreadId, updated);
    this.events?.onSessionUpdated(updated);
  }

  private hasPendingApproval(rawThreadId: string): boolean {
    return this.getPendingInteractionsForThread(rawThreadId).length > 0;
  }

  private getPendingInteractionsForThread(rawThreadId: string): InteractionRequest[] {
    const publicId = encodeCodexSessionId(this.remoteHost, rawThreadId);
    return Array.from(this.pendingInteractions.values())
      .map((entry) => entry.interaction)
      .filter((i) => i.sessionId === publicId);
  }

  private mapThreadItemToMessage(
    publicSessionId: string,
    turnId: string,
    item: CodexItemRaw,
    isStarted = false,
  ): ChatMessage | null {
    const createdAt = item.startedAtMs || item.completedAtMs || Date.now();

    switch (item.type) {
      case 'userMessage': {
        const textParts: string[] = [];
        const attachments: MessageAttachment[] = [];
        (item.content || []).forEach((c, idx) => {
          if (c.type === 'text' && c.text) {
            textParts.push(c.text);
          } else if (c.type === 'localImage' && c.path) {
            const name = path.basename(c.path.replace(/\\/g, '/')) || `image-${idx + 1}.png`;
            attachments.push({
              id: `${item.id}-img-${idx}`,
              name,
              path: c.path,
              mimeType: inferMimeType(name, 'image/png'),
              kind: 'image',
              remoteHost: this.remoteHost,
            });
          } else if (c.type === 'image' && c.url) {
            const name = path.basename(c.url.split('?')[0]) || `image-${idx + 1}.png`;
            attachments.push({
              id: `${item.id}-img-${idx}`,
              name,
              path: c.url,
              mimeType: inferMimeType(name, 'image/png'),
              kind: 'image',
            });
          }
        });
        const cleanedRaw = cleanCodexUserPrompt(textParts.join('\n'));
        const extracted = extractDeskPilotAttachmentsFromText(cleanedRaw, this.remoteHost);
        for (const att of extracted.attachments) {
          if (!attachments.some((existing) => existing.path === att.path)) {
            attachments.push(att);
          }
        }
        if (!extracted.text && attachments.length === 0) return null;
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'user',
          content: extracted.text,
          createdAt,
          turnId,
          attachments: attachments.length > 0 ? attachments : undefined,
        };
      }
      case 'agentMessage':
      case 'plan': {
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'assistant',
          content: item.text || '',
          createdAt,
          streaming: isStarted,
          turnId,
        };
      }
      case 'reasoning': {
        const text = [...(item.summary || []), ...(item.content || []).map(String)]
          .filter(Boolean)
          .join('\n');
        if (!text && !isStarted) return null;
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'reasoning',
          content: text,
          createdAt,
          streaming: isStarted,
          turnId,
        };
      }
      case 'commandExecution': {
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : item.status === 'declined'
                ? 'declined'
                : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content: item.aggregatedOutput || '',
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: 'Shell Command',
            status,
            command: item.command,
            cwd: item.cwd,
            output: item.aggregatedOutput || undefined,
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
          },
        };
      }
      case 'fileChange': {
        const files: ToolFileChange[] = (item.changes || []).map((c) => ({
          path: c.path || 'unknown',
          kind: typeof c.kind === 'string' ? c.kind : c.kind?.type,
          diff: c.diff,
        }));
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : item.status === 'declined'
                ? 'declined'
                : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content: files.map((f) => `${f.kind || 'edit'} ${f.path}`).join('\n'),
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: 'File Change',
            status,
            files,
          },
        };
      }
      case 'mcpToolCall':
      case 'dynamicToolCall': {
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content:
            typeof item.result === 'string'
              ? item.result
              : item.result
                ? JSON.stringify(item.result, null, 2)
                : item.error?.message || '',
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: item.server ? `${item.server}.${item.tool}` : item.tool || 'Tool Call',
            status,
            input: item.arguments ? JSON.stringify(item.arguments, null, 2) : undefined,
            durationMs: item.durationMs ?? null,
          },
        };
      }
      default:
        return null;
    }
  }
}

export interface CodexAdapterOptions {
  extraSshHosts?: string[];
  disableSsh?: boolean;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';

  private readonly extraSshHosts: string[];
  private readonly disableSsh: boolean;
  private localBinary: ResolvedCli | null = null;
  private localVersion?: string;
  private localEndpoint: CodexEndpoint | null = null;
  private readonly sshEndpoints = new Map<string, CodexEndpoint>();
  private readonly sshHostSpecs = new Map<string, CodexSshHostSpec>();
  private events: AdapterEvents | null = null;
  private reason?: string;

  constructor(options?: CodexAdapterOptions) {
    this.extraSshHosts = options?.extraSshHosts || [];
    this.disableSsh = Boolean(options?.disableSsh);
  }

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.localBinary = resolveCliBinary('codex');

    const startTasks: Promise<void>[] = [];

    if (this.localBinary) {
      this.localVersion = getCliVersion(this.localBinary);
      const bin = this.localBinary;
      this.localEndpoint = new CodexEndpoint({
        spawnFactory: () =>
          spawnResolvedCli(bin, ['app-server'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
        events,
      });
      startTasks.push(
        this.localEndpoint.ensureStarted().catch((err) => {
          this.reason = err instanceof Error ? err.message : String(err);
        }),
      );
    }

    if (!this.disableSsh) {
      const sshBin = resolveCliBinary('ssh');
      const sshHosts = discoverCodexSshHosts(this.extraSshHosts);
      if (sshBin && sshHosts.length > 0) {
        for (const host of sshHosts) {
          this.sshHostSpecs.set(host.alias, host);
          const endpoint = new CodexEndpoint({
            remoteHost: host.alias,
            spawnFactory: () => {
              const sshArgs = [
                '-T',
                '-o',
                'BatchMode=yes',
                '-o',
                'ConnectTimeout=8',
                '-o',
                'ServerAliveInterval=30',
                ...(host.sshPort ? ['-p', String(host.sshPort)] : []),
                host.alias,
                'bash -lc \'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"; exec codex app-server\'',
              ];
              return spawnResolvedCli(sshBin, sshArgs, {
                stdio: ['pipe', 'pipe', 'pipe'],
              });
            },
            events,
          });
          this.sshEndpoints.set(host.alias, endpoint);
          startTasks.push(
            endpoint.ensureStarted().catch((err) => {
              console.warn(
                tr(
                  `[deskpilot] Codex SSH (${host.alias}) not connected yet: ${err instanceof Error ? err.message : String(err)}`,
                  `[deskpilot] Codex SSH (${host.alias}) 暂未连上: ${err instanceof Error ? err.message : String(err)}`,
                ),
              );
            }),
          );
        }
      }
    }

    if (!this.localEndpoint && this.sshEndpoints.size === 0) {
      this.reason = tr(
        'Codex CLI not detected locally, and no Codex SSH remote hosts configured.',
        '未检测到本机 codex CLI，也未配置 Codex SSH 远端主机',
      );
      return;
    }

    await Promise.allSettled(startTasks);
    this.events?.onStatusChange(this.getStatus());
  }

  async dispose(): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (this.localEndpoint) tasks.push(this.localEndpoint.dispose());
    for (const ep of this.sshEndpoints.values()) tasks.push(ep.dispose());
    await Promise.allSettled(tasks);
  }

  getStatus(): ProviderStatus {
    const connectedSsh = Array.from(this.sshEndpoints.entries())
      .filter(([, ep]) => ep.isConnected)
      .map(([alias]) => alias);
    const localConnected = Boolean(this.localEndpoint?.isConnected);
    const available = Boolean(this.localEndpoint || this.sshEndpoints.size > 0);
    const connected = localConnected || connectedSsh.length > 0;

    let versionStr = this.localVersion || '';
    if (connectedSsh.length > 0) {
      const sshNote = `SSH: ${connectedSsh.join(', ')}`;
      versionStr = versionStr ? `${versionStr} · ${sshNote}` : sshNote;
    } else if (this.sshEndpoints.size > 0 && localConnected) {
      versionStr = `${versionStr || 'local'} · ${tr(`SSH pending (${this.sshEndpoints.size})`, `SSH 待连 (${this.sshEndpoints.size})`)}`;
    }

    const models =
      this.localEndpoint?.availableModels.length
        ? this.localEndpoint.availableModels
        : Array.from(this.sshEndpoints.values()).find((ep) => ep.availableModels.length > 0)
            ?.availableModels;

    const sshHosts: ProviderSshHostStatus[] = Array.from(this.sshEndpoints.entries()).map(
      ([alias, ep]) => {
        const spec = this.sshHostSpecs.get(alias);
        return {
          alias,
          displayName: spec?.displayName || alias,
          connected: ep.isConnected,
          writable: true,
          reason: ep.isConnected ? undefined : ep.errorReason,
        };
      },
    );

    return {
      id: this.id,
      displayName: this.displayName,
      available,
      connected,
      version: versionStr || undefined,
      reason: connected
        ? undefined
        : !available
          ? tr(
              'Codex CLI not detected locally, and no Codex SSH remote hosts configured.',
              '未检测到本机 codex CLI，也未配置 Codex SSH 远端主机',
            )
          : this.reason || this.localEndpoint?.errorReason,
      models,
      sshHosts: sshHosts.length > 0 ? sshHosts : undefined,
      capabilities: {
        streaming: true,
        approvals: true,
        userInput: true,
        createSession: localConnected || connectedSsh.length > 0,
        createLocalSession: localConnected,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async reconnect(remoteHost?: string): Promise<void> {
    if (remoteHost) {
      const ep = this.sshEndpoints.get(remoteHost);
      if (!ep) {
        throw new Error(
          tr(
            `SSH Codex host "${remoteHost}" is not configured.`,
            `未配置 SSH Codex 主机 "${remoteHost}"。`,
          ),
        );
      }
      await ep.forceReconnect();
      this.events?.onStatusChange(this.getStatus());
      return;
    }

    const tasks: Promise<void>[] = [];
    if (this.localEndpoint && !this.localEndpoint.isConnected) {
      tasks.push(this.localEndpoint.forceReconnect().catch(() => {}));
    }
    for (const ep of this.sshEndpoints.values()) {
      if (!ep.isConnected) {
        tasks.push(ep.forceReconnect().catch(() => {}));
      }
    }
    if (tasks.length === 0) {
      for (const ep of this.sshEndpoints.values()) {
        tasks.push(ep.forceReconnect().catch(() => {}));
      }
    }
    await Promise.allSettled(tasks);
    this.events?.onStatusChange(this.getStatus());
  }

  async listSessions(limit = 100): Promise<SessionSummary[]> {
    const endpoints: CodexEndpoint[] = [];
    if (this.localEndpoint) endpoints.push(this.localEndpoint);
    for (const ep of this.sshEndpoints.values()) endpoints.push(ep);

    const results = await Promise.allSettled(
      endpoints.map((ep) => ep.listSessions(limit)),
    );

    const merged: SessionSummary[] = [];
    for (const res of results) {
      if (res.status === 'fulfilled') {
        merged.push(...res.value);
      }
    }

    return merged.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.getHistory(rawThreadId);
  }

  async createSession(options: {
    cwd?: string;
    remoteHost?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    if (options.remoteHost) {
      const sshEp = this.sshEndpoints.get(options.remoteHost);
      if (!sshEp) {
        throw new Error(
          tr(
            `No Codex SSH connection found for host "${options.remoteHost}".`,
            `未找到 SSH 主机 "${options.remoteHost}" 的 Codex 连接。`,
          ),
        );
      }
      return sshEp.createSession(options);
    }
    if (!this.localEndpoint) {
      throw new Error(tr('Select an SSH host. Local Codex is unavailable.', '本机 Codex 不可用，请选择 SSH 主机。'));
    }
    return this.localEndpoint.createSession({
      ...options, cwd: requireLocalDirectory(options.cwd || process.cwd()),
    });
  }

  async forkSession(
    sessionId: string,
    options?: { prompt?: string; attachments?: MessageAttachment[] },
  ): Promise<SessionSummary> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.forkSession(rawThreadId, options);
  }

  async updateSessionSettings(
    sessionId: string,
    settings: { model?: string; reasoningEffort?: string },
  ): Promise<SessionSummary> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.updateThreadSettings(rawThreadId, settings);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string; attachments?: MessageAttachment[] },
  ): Promise<void> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.sendPrompt(rawThreadId, prompt, options?.attachments);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.cancelTurn(rawThreadId);
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    const { endpoint } = this.resolveEndpointForSession(reply.sessionId);
    return endpoint.respondInteraction(reply);
  }

  watchSession(sessionId: string): void {
    try {
      const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
      endpoint.watchThread(rawThreadId);
    } catch {
      // ignore
    }
  }

  unwatchSession(sessionId: string): void {
    try {
      const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
      endpoint.unwatchThread(rawThreadId);
    } catch {
      // ignore
    }
  }

  private resolveEndpointForSession(sessionId: string): {
    endpoint: CodexEndpoint;
    rawThreadId: string;
  } {
    const { remoteHost, rawThreadId } = decodeCodexSessionId(sessionId);
    if (remoteHost) {
      const ep = this.sshEndpoints.get(remoteHost);
      if (!ep) {
        throw new Error(
          tr(
            `SSH Codex host "${remoteHost}" is currently unavailable.`,
            `SSH Codex 主机 "${remoteHost}" 当前不可用`,
          ),
        );
      }
      return { endpoint: ep, rawThreadId };
    }
    if (!this.localEndpoint) {
      throw new Error(
        tr('Local Codex CLI is not installed or unavailable.', '本机 Codex CLI 未安装或不可用'),
      );
    }
    return { endpoint: this.localEndpoint, rawThreadId };
  }
}

/**
 * Strips Codex IDE / CLI injected preamble blocks (`# Context from my IDE setup:`,
 * `# Files mentioned by the user:`, `<environment_context>`) so chat bubbles and
 * session titles show the user's actual request cleanly.
 */
export function formatCodexSendError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (/already has an active writer/i.test(raw)) {
    const wrapped = new Error(
      '会话被电脑端 Codex 占用，可关闭电脑端后重试，或点击「创建聊天分支」继续。',
    ) as Error & { code?: string };
    wrapped.code = 'codex_writer_locked';
    return wrapped;
  }
  if (/is archived/i.test(raw)) {
    const wrapped = new Error('该会话已归档，请取消归档或新建会话。') as Error & { code?: string };
    wrapped.code = 'codex_archived';
    return wrapped;
  }
  if (/already has an active turn/i.test(raw)) {
    const wrapped = new Error('当前会话仍在执行中，请稍候或先点击停止。') as Error & {
      code?: string;
    };
    wrapped.code = 'codex_active_turn';
    return wrapped;
  }
  return err instanceof Error ? err : new Error(raw);
}

export function cleanCodexUserPrompt(raw: string): string {
  let text = raw.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '').trim();
  const reqMarker = text.match(/##\s*My request for Codex:\s*([\s\S]*)$/i);
  if (reqMarker && reqMarker[1].trim()) {
    return reqMarker[1].trim();
  }
  if (text.startsWith('# Files mentioned by the user:')) {
    const parts = text.split(/\n{2,}/);
    const trailing = parts.filter(
      (p) =>
        !p.startsWith('# Files mentioned by the user:') &&
        !p.startsWith('## ') &&
        !/^[A-Za-z]:[/\\]/.test(p.trim()),
    );
    if (trailing.length > 0) {
      return trailing.join('\n\n').trim();
    }
  }
  return text;
}
