import { type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ChatMessage,
  ClaudePermissionMode,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderModelOption,
  ProviderSshHostStatus,
  ProviderStatus,
  SessionSummary,
  ToolFileChange,
  UserInputQuestion,
} from '@deskpilot/protocol';
import { tr } from '../i18n.js';
import {
  buildPromptWithAttachments,
  extractDeskPilotAttachmentsFromText,
  getAttachmentUploadDirs,
} from '../media.js';
import { discoverCodexSshHosts, type CodexSshHostSpec } from './codex.js';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import {
  getCliVersion,
  resolveCliBinary,
  spawnResolvedCli,
  requireLocalDirectory,
  REMOTE_CWD_CHECK,
  type ResolvedCli,
} from '../utils/cliSpawn.js';

const CLAUDE_MODELS: ProviderModelOption[] = [
  {
    id: 'sonnet',
    displayName: 'Claude Sonnet',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    isDefault: true,
  },
  {
    id: 'opus',
    displayName: 'Claude Opus',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'haiku',
    displayName: 'Claude Haiku',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
];

const REMOTE_SCAN_TTL_MS = 15_000;

interface ClaudeJsonlEntry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  cwd?: string;
  timestamp?: string;
  isSidechain?: boolean;
  message?: {
    role?: string;
    content?: string | Array<Record<string, unknown>>;
    model?: string;
  };
}

interface ClaudeWatcherState {
  fsWatcher?: fs.FSWatcher;
  timer: NodeJS.Timeout;
  inFlight?: boolean;
  lastSize: number;
  lastMtimeMs: number;
  signatures: Map<string, string>;
}

interface RemoteClaudeHostState {
  spec: CodexSshHostSpec;
  reachable: boolean;
  hasProjects: boolean;
  claudePath?: string;
  claudeVersion?: string;
  lastScanAt: number;
}

interface RemoteClaudeSessionMeta {
  remoteHost: string;
  rawSessionId: string;
  remoteFilePath: string;
  size: number;
  mtimeMs: number;
}

export interface ClaudeControlRequestPayload {
  subtype?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
  permission_suggestions?: unknown[];
  blocked_path?: string;
  decision_reason?: string;
}

export interface PendingClaudeInteraction {
  controlRequestId: string;
  sessionId: string;
  toolName: string;
  originalInput: Record<string, unknown>;
  permissionSuggestions?: unknown[];
  questionTextById?: Map<string, string>;
  interaction: InteractionRequest;
}

export interface ClaudeAdapterOptions {
  extraSshHosts?: string[];
}

export function encodeClaudeSessionId(
  remoteHost: string | undefined,
  rawSessionId: string,
): string {
  return remoteHost ? `ssh::${remoteHost}::${rawSessionId}` : rawSessionId;
}

export function decodeClaudeSessionId(sessionId: string): {
  remoteHost?: string;
  rawSessionId: string;
} {
  if (sessionId.startsWith('ssh::')) {
    const rest = sessionId.slice(5);
    const sep = rest.indexOf('::');
    if (sep > 0) {
      return {
        remoteHost: rest.slice(0, sep),
        rawSessionId: rest.slice(sep + 2),
      };
    }
  }
  return { rawSessionId: sessionId };
}

function buildSshBaseArgs(spec: CodexSshHostSpec, remoteCommand = 'sh -s'): string[] {
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=30',
  ];
  if (spec.sshPort) {
    args.push('-p', String(spec.sshPort));
  }
  args.push(spec.alias, remoteCommand);
  return args;
}

function runSshScript(
  sshBin: ResolvedCli,
  spec: CodexSshHostSpec,
  script: string,
  timeoutMs = 15_000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawnResolvedCli(sshBin, buildSshBaseArgs(spec, 'sh -s'), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`SSH timeout (${spec.alias})`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });

    child.stdin?.end(script, 'utf8');
  });
}

function extractLastJsonLine<T>(stdout: string): T | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(line) as T;
    } catch {
      // continue searching backwards
    }
  }
  return null;
}

export function synthesizeClaudeEditDiff(
  filePath: string,
  oldStr: string,
  newStr: string,
): string {
  const oldLines = oldStr ? oldStr.split(/\r?\n/) : [];
  const newLines = newStr ? newStr.split(/\r?\n/) : [];
  const header = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
  ];
  const body = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  const joined = [...header, ...body].join('\n');
  return joined.length > 24_000 ? `${joined.slice(0, 24_000)}\n... (truncated)` : joined;
}

export function buildClaudeApprovalInteraction(params: {
  controlRequestId: string;
  sessionId: string;
  remoteHost?: string;
  cwd?: string;
  request: ClaudeControlRequestPayload;
}): PendingClaudeInteraction {
  const { controlRequestId, sessionId, remoteHost, cwd, request } = params;
  const toolName = String(request.tool_name || 'Tool');
  const input =
    request.input && typeof request.input === 'object' ? request.input : {};
  const interactionId = `claude-req-${controlRequestId}`;
  const reason = request.decision_reason || undefined;

  // 1. AskUserQuestion -> interactive user_input card
  if (toolName === 'AskUserQuestion') {
    const rawQuestions = Array.isArray(input.questions)
      ? (input.questions as Array<{
          question?: string;
          header?: string;
          options?: Array<{ label?: string; description?: string }>;
          multiSelect?: boolean;
        }>)
      : [];
    const questionTextById = new Map<string, string>();
    const questions: UserInputQuestion[] = rawQuestions
      .filter((q) => typeof q?.question === 'string' && q.question.trim())
      .map((q, idx) => {
        const qId = `q-${idx + 1}`;
        const qText = String(q.question).trim();
        questionTextById.set(qId, qText);
        const options = Array.isArray(q.options)
          ? q.options
              .filter((o) => typeof o?.label === 'string' && o.label.trim())
              .map((o) => ({
                label: String(o.label).trim(),
                description: typeof o.description === 'string' ? o.description : undefined,
              }))
          : undefined;
        return {
          id: qId,
          header: (typeof q.header === 'string' && q.header.trim()) || tr('Question', '提问'),
          question: qText,
          isOther: true,
          options: options && options.length > 0 ? options : undefined,
        };
      });

    const interaction: InteractionRequest = {
      id: interactionId,
      sessionId,
      provider: 'claude',
      kind: 'user_input',
      title: questions[0]?.header || tr('Waiting for your answer', '等待你的回答'),
      description: questions[0]?.question || reason,
      questions,
      createdAt: Date.now(),
    };
    return {
      controlRequestId,
      sessionId,
      toolName,
      originalInput: input,
      permissionSuggestions: Array.isArray(request.permission_suggestions)
        ? request.permission_suggestions
        : undefined,
      questionTextById,
      interaction,
    };
  }

  // 2. File edit/write tools -> file_approval with synthesized diff
  if (
    toolName === 'Edit' ||
    toolName === 'MultiEdit' ||
    toolName === 'Write' ||
    toolName === 'NotebookEdit'
  ) {
    const filePath = String(
      input.file_path || input.notebook_path || input.path || request.blocked_path || 'file',
    );
    const files: ToolFileChange[] = [];

    if (toolName === 'Edit') {
      const oldStr = typeof input.old_string === 'string' ? input.old_string : '';
      const newStr = typeof input.new_string === 'string' ? input.new_string : '';
      files.push({
        path: filePath,
        kind: 'update',
        diff: synthesizeClaudeEditDiff(filePath, oldStr, newStr),
      });
    } else if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
      const edits = input.edits as Array<{ old_string?: string; new_string?: string }>;
      const combinedDiff = edits
        .map((e) =>
          synthesizeClaudeEditDiff(
            filePath,
            typeof e.old_string === 'string' ? e.old_string : '',
            typeof e.new_string === 'string' ? e.new_string : '',
          ),
        )
        .join('\n');
      files.push({
        path: filePath,
        kind: 'update',
        diff: combinedDiff || undefined,
      });
    } else if (toolName === 'Write') {
      const content = typeof input.content === 'string' ? input.content : '';
      files.push({
        path: filePath,
        kind: 'add',
        diff: content ? synthesizeClaudeEditDiff(filePath, '', content) : undefined,
      });
    } else {
      const newSource = typeof input.new_source === 'string' ? input.new_source : '';
      files.push({
        path: filePath,
        kind: 'update',
        diff: newSource ? synthesizeClaudeEditDiff(filePath, '', newSource) : undefined,
      });
    }

    const interaction: InteractionRequest = {
      id: interactionId,
      sessionId,
      provider: 'claude',
      kind: 'file_approval',
      title: remoteHost
        ? tr(`File edit approval on SSH (${remoteHost})`, `请求在 SSH (${remoteHost}) 修改文件`)
        : tr('File Change Approval', '请求修改文件'),
      description:
        reason ||
        tr(`Claude Code wants to run ${toolName} on ${filePath}`, `Claude Code 请求使用 ${toolName} 修改 ${filePath}`),
      cwd,
      reason,
      files,
      createdAt: Date.now(),
    };
    return {
      controlRequestId,
      sessionId,
      toolName,
      originalInput: input,
      permissionSuggestions: Array.isArray(request.permission_suggestions)
        ? request.permission_suggestions
        : undefined,
      interaction,
    };
  }

  // 3. Shell / general tool -> command_approval
  const command =
    typeof input.command === 'string'
      ? input.command
      : `${toolName}(${JSON.stringify(input).slice(0, 400)})`;
  const toolDesc =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim()
      : undefined;

  const interaction: InteractionRequest = {
    id: interactionId,
    sessionId,
    provider: 'claude',
    kind: 'command_approval',
    title:
      toolName === 'Bash' || toolName === 'PowerShell'
        ? remoteHost
          ? tr(`Command approval on SSH (${remoteHost})`, `请求在 SSH (${remoteHost}) 执行命令`)
          : tr('Command Execution Approval', '请求执行终端命令')
        : remoteHost
          ? tr(`Tool approval on SSH (${remoteHost}): ${toolName}`, `请求在 SSH (${remoteHost}) 调用工具：${toolName}`)
          : tr(`Tool Approval: ${toolName}`, `请求调用工具：${toolName}`),
    description:
      reason ||
      toolDesc ||
      tr(`Claude Code wants to run ${toolName}`, `Claude Code 请求执行 ${toolName}`),
    command,
    cwd: typeof input.cwd === 'string' ? input.cwd : cwd,
    reason,
    createdAt: Date.now(),
  };

  return {
    controlRequestId,
    sessionId,
    toolName,
    originalInput: input,
    permissionSuggestions: Array.isArray(request.permission_suggestions)
      ? request.permission_suggestions
      : undefined,
    interaction,
  };
}

export function buildClaudeControlResponse(
  pending: PendingClaudeInteraction,
  reply: InteractionReply,
): Record<string, unknown> {
  if (pending.interaction.kind === 'user_input') {
    if (reply.decision === 'decline' || reply.decision === 'cancel') {
      return {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: pending.controlRequestId,
          response: {
            behavior: 'deny',
            message: tr('User dismissed the question in DeskPilot.', '用户在 DeskPilot 中取消了提问。'),
            interrupt: reply.decision === 'cancel',
          },
        },
      };
    }

    const answersByQuestion: Record<string, string> = {};
    for (const [qId, vals] of Object.entries(reply.answers || {})) {
      const qText = pending.questionTextById?.get(qId) || qId;
      answersByQuestion[qText] = (vals || []).filter(Boolean).join(', ');
    }
    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: pending.controlRequestId,
        response: {
          behavior: 'allow',
          updatedInput: {
            ...pending.originalInput,
            answers: answersByQuestion,
          },
        },
      },
    };
  }

  const decision = reply.decision || 'decline';
  if (decision === 'accept' || decision === 'acceptForSession') {
    const inner: Record<string, unknown> = {
      behavior: 'allow',
      updatedInput: pending.originalInput,
    };
    if (decision === 'acceptForSession' && pending.permissionSuggestions?.length) {
      inner.updatedPermissions = pending.permissionSuggestions;
    }
    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: pending.controlRequestId,
        response: inner,
      },
    };
  }

  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: pending.controlRequestId,
      response: {
        behavior: 'deny',
        message:
          decision === 'cancel'
            ? tr('User cancelled this turn in DeskPilot.', '用户在 DeskPilot 中终止了本次任务。')
            : tr('User declined this action in DeskPilot.', '用户在 DeskPilot 中拒绝了此操作。'),
        interrupt: decision === 'cancel',
      },
    },
  };
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';

  private readonly extraSshHosts: string[];
  private resolved: ResolvedCli | null = null;
  private sshBin: ResolvedCli | null = null;
  private version?: string;
  private reason?: string;
  private events: AdapterEvents | null = null;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly sessionFiles = new Map<string, string>();
  private readonly remoteHosts = new Map<string, RemoteClaudeHostState>();
  private readonly remoteSessionMeta = new Map<string, RemoteClaudeSessionMeta>();
  private readonly preferredSettings = new Map<
    string,
    { model?: string; reasoningEffort?: string; permissionMode?: ClaudePermissionMode }
  >();
  private readonly sessionPermissionModes = new Map<string, ClaudePermissionMode>();
  private readonly memoryMessages = new Map<string, ChatMessage[]>();
  private readonly activeProcs = new Map<string, ChildProcess>();
  private readonly pendingForkFrom = new Map<string, string>();
  private readonly legacySingleTurnHosts = new Set<string>();
  private readonly activeTurnStartedAt = new Map<string, number>();
  private readonly lastTurnDurationMs = new Map<string, number>();
  private readonly pendingInteractions = new Map<string, PendingClaudeInteraction>();
  private readonly watchers = new Map<string, ClaudeWatcherState>();

  constructor(options?: ClaudeAdapterOptions) {
    this.extraSshHosts = options?.extraSshHosts || [];
  }

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.resolved = resolveCliBinary('claude');
    this.sshBin = resolveCliBinary('ssh');

    if (this.resolved) {
      this.version = getCliVersion(this.resolved);
      this.scanLocalSessions(60);
    } else {
      this.reason = tr(
        'claude CLI not found. Install @anthropic-ai/claude-code and sign in to enable automatically.',
        '未检测到 claude CLI，安装 @anthropic-ai/claude-code 并登录后即可自动启用',
      );
    }

    const sshSpecs = discoverCodexSshHosts(this.extraSshHosts);
    if (this.sshBin && sshSpecs.length > 0) {
      for (const spec of sshSpecs) {
        this.remoteHosts.set(spec.alias, {
          spec,
          reachable: false,
          hasProjects: false,
          lastScanAt: 0,
        });
      }
      await Promise.all(
        Array.from(this.remoteHosts.values()).map(async (hostState) => {
          await this.probeRemoteHost(hostState);
          if (hostState.reachable && hostState.hasProjects) {
            await this.scanRemoteHostSessions(hostState, 60, true);
          }
        }),
      );
    }

    this.events?.onStatusChange(this.getStatus());
  }

  async dispose(): Promise<void> {
    for (const id of Array.from(this.watchers.keys())) {
      this.unwatchSession(id);
    }
    for (const proc of this.activeProcs.values()) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.activeProcs.clear();
    this.pendingInteractions.clear();
  }

  getStatus(): ProviderStatus {
    const reachableRemotes = Array.from(this.remoteHosts.values()).filter(
      (h) => h.reachable && (h.hasProjects || Boolean(h.claudePath)),
    );
    const localAvailable = Boolean(this.resolved);
    const anyAvailable = localAvailable || reachableRemotes.length > 0;

    const versionParts: string[] = [];
    if (this.version) {
      versionParts.push(this.version);
    } else if (localAvailable) {
      versionParts.push('claude');
    }
    if (reachableRemotes.length > 0) {
      const labels = reachableRemotes.map((h) =>
        h.claudePath
          ? h.spec.displayName
          : `${h.spec.displayName}(${tr('read-only', '只读')})`,
      );
      versionParts.push(`SSH: ${labels.join(', ')}`);
    }

    const sshHosts: ProviderSshHostStatus[] = Array.from(this.remoteHosts.values()).map((h) => ({
      alias: h.spec.alias,
      displayName: h.spec.displayName,
      connected: h.reachable,
      writable: Boolean(h.claudePath),
      reason: !h.reachable
        ? tr('SSH unreachable', 'SSH 暂不可达')
        : !h.claudePath
          ? tr('claude CLI not installed (read-only)', '未安装 claude CLI（只读）')
          : undefined,
    }));

    return {
      id: this.id,
      displayName: this.displayName,
      available: anyAvailable,
      connected: anyAvailable,
      version: versionParts.length > 0 ? versionParts.join(' · ') : undefined,
      reason: anyAvailable
        ? undefined
        : tr(
            'claude CLI not found. Install @anthropic-ai/claude-code and sign in to enable automatically.',
            '未检测到 claude CLI，安装 @anthropic-ai/claude-code 并登录后即可自动启用',
          ),
      models: anyAvailable ? CLAUDE_MODELS : undefined,
      sshHosts: sshHosts.length > 0 ? sshHosts : undefined,
      capabilities: {
        streaming: true,
        approvals: true,
        userInput: true,
        createSession: localAvailable || reachableRemotes.some((h) => Boolean(h.claudePath)),
        createLocalSession: localAvailable,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async reconnect(remoteHost?: string): Promise<void> {
    if (!this.sshBin || this.remoteHosts.size === 0) {
      this.events?.onStatusChange(this.getStatus());
      return;
    }
    const targets = remoteHost
      ? [this.remoteHosts.get(remoteHost)].filter((h): h is RemoteClaudeHostState => Boolean(h))
      : Array.from(this.remoteHosts.values());
    await Promise.all(
      targets.map(async (hostState) => {
        await this.probeRemoteHost(hostState);
        if (hostState.reachable && (hostState.hasProjects || hostState.claudePath)) {
          await this.scanRemoteHostSessions(hostState, 60, true);
        }
      }),
    );
    this.events?.onStatusChange(this.getStatus());
  }

  async listSessions(
    limit = 40,
    options?: { forceRemote?: boolean },
  ): Promise<SessionSummary[]> {
    this.scanLocalSessions(Math.max(limit * 2, 60));
    await this.scanAllRemoteHosts(Math.max(limit, 60), Boolean(options?.forceRemote));
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    const { remoteHost } = decodeClaudeSessionId(sessionId);
    if (remoteHost) {
      return this.getRemoteHistory(sessionId, remoteHost);
    }

    this.scanLocalSessions(60);
    const filePath = this.sessionFiles.get(sessionId);
    const diskMessages = filePath ? parseClaudeJsonlMessages(filePath, sessionId) : [];
    const memMessages = this.memoryMessages.get(sessionId) || [];

    // Merge disk messages with any in-flight memory messages not yet flushed
    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const pendingInteractions = this.getPendingInteractionsForSession(sessionId);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title:
        messages.find((m) => m.role === 'user')?.content.slice(0, 60) ||
        tr('Claude Session', 'Claude 会话'),
      cwd: process.cwd(),
      status: this.computeSessionStatus(sessionId),
      createdAt: messages[0]?.createdAt || Date.now(),
      updatedAt: messages[messages.length - 1]?.createdAt || Date.now(),
      pendingInteractionCount: pendingInteractions.length,
    };

    return {
      session: { ...summary, pendingInteractionCount: pendingInteractions.length },
      messages,
      pendingInteractions,
    };
  }

  async createSession(options: {
    cwd?: string;
    remoteHost?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    const remoteHost = options.remoteHost?.trim() || undefined;
    if (remoteHost) {
      const hostState = await this.ensureRemoteClaudeReady(remoteHost);
      const rawId = crypto.randomUUID();
      const publicId = encodeClaudeSessionId(hostState.spec.alias, rawId);
      const now = Date.now();
      const summary: SessionSummary = {
        id: publicId,
        provider: this.id,
        title: options.prompt?.trim().slice(0, 60) || tr('New Claude Session', '新 Claude 会话'),
        cwd: options.cwd || '~',
        remoteHost: hostState.spec.alias,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        pendingInteractionCount: 0,
      };
      this.sessions.set(publicId, summary);
      this.memoryMessages.set(publicId, []);

      if (options.prompt?.trim()) {
        await this.sendPrompt(publicId, options.prompt.trim(), { cwd: summary.cwd, isNew: true });
      }
      return this.sessions.get(publicId) || summary;
    }

    if (!this.resolved) {
      throw new Error(this.reason || 'Claude Code CLI is not installed.');
    }
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title: options.prompt?.trim().slice(0, 60) || tr('New Claude Session', '新 Claude 会话'),
      cwd: requireLocalDirectory(options.cwd || process.cwd()),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      pendingInteractionCount: 0,
    };
    this.sessions.set(sessionId, summary);
    this.memoryMessages.set(sessionId, []);

    if (options.prompt?.trim()) {
      await this.sendPrompt(sessionId, options.prompt.trim(), { cwd: summary.cwd, isNew: true });
    }
    return this.sessions.get(sessionId) || summary;
  }

  async forkSession(
    sessionId: string,
    options?: { prompt?: string; attachments?: MessageAttachment[] },
  ): Promise<SessionSummary> {
    const { remoteHost, rawSessionId } = decodeClaudeSessionId(sessionId);
    if (remoteHost) {
      await this.ensureRemoteClaudeReady(remoteHost);
    } else if (!this.resolved) {
      throw new Error(this.reason || 'Claude Code CLI is not installed.');
    }

    const source = this.sessions.get(sessionId);
    const newRawId = crypto.randomUUID();
    const newPublicId = encodeClaudeSessionId(remoteHost, newRawId);
    const now = Date.now();
    const forkedTitle =
      options?.prompt?.trim().slice(0, 60) ||
      (source?.title ? `${source.title} (fork)` : tr('Forked Claude Session', '分支 Claude 会话'));

    const summary: SessionSummary = {
      id: newPublicId,
      provider: this.id,
      title: forkedTitle,
      cwd: source?.cwd || (remoteHost ? '~' : process.cwd()),
      remoteHost,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      model: source?.model,
      reasoningEffort: source?.reasoningEffort,
      permissionMode: source?.permissionMode || this.sessionPermissionModes.get(sessionId),
      pendingInteractionCount: 0,
    };
    this.sessions.set(newPublicId, summary);
    this.pendingForkFrom.set(newPublicId, rawSessionId);
    if (summary.permissionMode) {
      this.sessionPermissionModes.set(newPublicId, summary.permissionMode);
    }

    if (options?.prompt?.trim() || options?.attachments?.length) {
      await this.sendPrompt(newPublicId, options.prompt?.trim() || '', {
        cwd: summary.cwd,
        attachments: options.attachments,
      });
    }
    return this.sessions.get(newPublicId) || summary;
  }

  async updateSessionSettings(
    sessionId: string,
    settings: {
      model?: string;
      reasoningEffort?: string;
      permissionMode?: ClaudePermissionMode;
    },
  ): Promise<SessionSummary> {
    const existing = this.sessions.get(sessionId);
    const { remoteHost } = decodeClaudeSessionId(sessionId);
    const now = Date.now();
    const nextModel =
      settings.model !== undefined ? settings.model.trim() || undefined : existing?.model;
    const nextEffort =
      settings.reasoningEffort !== undefined
        ? settings.reasoningEffort.trim() || undefined
        : existing?.reasoningEffort;
    const nextPerm =
      settings.permissionMode !== undefined
        ? settings.permissionMode
        : existing?.permissionMode || this.sessionPermissionModes.get(sessionId) || 'default';
    this.sessionPermissionModes.set(sessionId, nextPerm);
    this.preferredSettings.set(sessionId, {
      model: nextModel,
      reasoningEffort: nextEffort,
      permissionMode: nextPerm,
    });

    const updated: SessionSummary = existing
      ? {
          ...existing,
          model: nextModel,
          reasoningEffort: nextEffort,
          permissionMode: nextPerm,
        }
      : {
          id: sessionId,
          provider: this.id,
          title: tr('Claude Session', 'Claude 会话'),
          cwd: remoteHost ? '~' : process.cwd(),
          remoteHost,
          status: 'idle',
          createdAt: now,
          updatedAt: now,
          model: nextModel,
          reasoningEffort: nextEffort,
          permissionMode: nextPerm,
          pendingInteractionCount: 0,
        };
    this.sessions.set(sessionId, updated);
    this.events?.onSessionUpdated(updated);
    return updated;
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: {
      cwd?: string;
      isNew?: boolean;
      attachments?: MessageAttachment[];
      skipUserMessage?: boolean;
      forceLegacyMode?: boolean;
    },
  ): Promise<void> {
    const { remoteHost, rawSessionId } = decodeClaudeSessionId(sessionId);
    const hostModeKey = remoteHost || '__local__';
    if (this.activeProcs.has(sessionId)) {
      throw new Error(
        tr(
          'This Claude session is already running. Wait for it to finish or cancel the current turn first.',
          '该 Claude 会话正在执行中，请等待完成或先停止当前任务。',
        ),
      );
    }

    let remoteHostState: RemoteClaudeHostState | null = null;
    if (remoteHost) {
      remoteHostState = await this.ensureRemoteClaudeReady(remoteHost);
    } else if (!this.resolved) {
      throw new Error(this.reason || 'Claude Code CLI is not installed.');
    }

    const existing = this.sessions.get(sessionId);
    const requestedCwd = options?.cwd || existing?.cwd || (remoteHost ? '~' : process.cwd());
    const cwd = remoteHost ? requestedCwd : requireLocalDirectory(requestedCwd);
    const now = Date.now();
    const attachments = options?.attachments?.length ? options.attachments : undefined;
    const displayText = prompt.trim();
    const promptForCli = buildPromptWithAttachments(prompt, attachments);

    if (!options?.skipUserMessage) {
      const userMsg: ChatMessage = {
        id: `user-${crypto.randomUUID()}`,
        sessionId,
        role: 'user',
        content: displayText,
        createdAt: now,
        attachments,
      };
      this.appendMemoryMessage(sessionId, userMsg);
      this.events?.onMessageUpsert(this.id, sessionId, userMsg);
    }

    const turnStartedAt = now;
    this.activeTurnStartedAt.set(sessionId, turnStartedAt);
    const titleFallback = displayText || attachments?.[0]?.name || tr('Attachment message', '附件消息');
    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title:
        !existing ||
        existing.title === '新 Claude 会话' ||
        existing.title === 'New Claude Session'
          ? titleFallback.slice(0, 60)
          : existing.title,
      cwd,
      remoteHost,
      status: 'running',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      model: existing?.model,
      reasoningEffort: existing?.reasoningEffort,
      permissionMode: existing?.permissionMode || this.sessionPermissionModes.get(sessionId),
      activeTurnStartedAt: turnStartedAt,
      lastTurnDurationMs: this.lastTurnDurationMs.get(sessionId) ?? existing?.lastTurnDurationMs,
      pendingInteractionCount: 0,
    };
    this.sessions.set(sessionId, summary);
    this.events?.onSessionUpdated(summary);

    const useLegacyMode =
      Boolean(options?.forceLegacyMode) || this.legacySingleTurnHosts.has(hostModeKey);
    const args = useLegacyMode
      ? ['-p', promptForCli, '--output-format', 'stream-json', '--verbose']
      : [
          '--print',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--permission-prompt-tool',
          'stdio',
        ];
    const forkParentRawId = this.pendingForkFrom.get(sessionId);
    const isExistingSession =
      !options?.isNew &&
      (remoteHost ? this.remoteSessionMeta.has(sessionId) : this.sessionFiles.has(sessionId));
    if (forkParentRawId) {
      this.pendingForkFrom.delete(sessionId);
      args.push('--resume', forkParentRawId, '--fork-session', '--session-id', rawSessionId);
    } else if (isExistingSession) {
      args.push('--resume', rawSessionId);
    } else {
      args.push('--session-id', rawSessionId);
    }
    if (existing?.model) {
      args.push('--model', existing.model);
    }
    if (existing?.reasoningEffort) {
      args.push('--effort', existing.reasoningEffort);
    }
    const permMode = existing?.permissionMode || this.sessionPermissionModes.get(sessionId);
    if (permMode && permMode !== 'default') {
      args.push('--permission-mode', permMode);
    }
    for (const dir of getAttachmentUploadDirs(attachments)) {
      args.push('--add-dir', dir);
    }

    const child = remoteHostState
      ? this.spawnRemoteClaude(remoteHostState, cwd, args)
      : spawnResolvedCli(this.resolved!, args, {
          cwd,
          stdio: [useLegacyMode ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        });
    this.activeProcs.set(sessionId, child);

    // In bidirectional stream-json mode, send user prompt via NDJSON stdin and keep stdin open until `result`.
    if (!useLegacyMode) {
      child.stdin?.on('error', () => {
        // handled by exit/error
      });
      const initialInput = JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: promptForCli,
        },
      });
      child.stdin?.write(`${initialInput}\n`, 'utf8');
    } else if (remoteHostState) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    }

    const assistantMsgId = `claude-asst-${crypto.randomUUID()}`;
    const reasoningMsgId = `claude-think-${crypto.randomUUID()}`;
    const toolMessagesById = new Map<string, ChatMessage>();
    let assistantText = '';
    let reasoningText = '';
    let stderrText = '';
    let stdinClosed = false;

    const closeStdinSafely = () => {
      if (stdinClosed) return;
      stdinClosed = true;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    };

    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.type === 'control_request') {
        const requestId = String(ev.request_id || '');
        const reqPayload =
          ev.request && typeof ev.request === 'object'
            ? (ev.request as ClaudeControlRequestPayload)
            : null;
        if (requestId && reqPayload?.subtype === 'can_use_tool') {
          const pending = buildClaudeApprovalInteraction({
            controlRequestId: requestId,
            sessionId,
            remoteHost,
            cwd,
            request: reqPayload,
          });
          this.pendingInteractions.set(pending.interaction.id, pending);
          this.events?.onInteractionRequested(pending.interaction);
          this.refreshSessionStatus(sessionId);
          const sessionTitle =
            this.sessions.get(sessionId)?.title || tr('Claude Session', 'Claude 会话');
          this.events?.onNotification(
            'interaction_required',
            this.id,
            sessionId,
            tr(`Approval needed: ${sessionTitle}`, `需要确认：${sessionTitle}`),
            pending.interaction.command ||
              pending.interaction.description ||
              pending.interaction.title,
          );
        } else if (requestId) {
          // Acknowledge unknown control subtypes gracefully so the CLI doesn't hang.
          const fallback = JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: requestId,
              error: `Unsupported control request subtype: ${String(reqPayload?.subtype || 'unknown')}`,
            },
          });
          try {
            child.stdin?.write(`${fallback}\n`, 'utf8');
          } catch {
            // ignore
          }
        }
        return;
      }

      if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
        const message = ev.message as { content?: Array<Record<string, unknown>> };
        for (const block of message.content || []) {
          if (block.type === 'text' && typeof block.text === 'string') {
            const nextText = block.text;
            if (nextText.startsWith(assistantText) && nextText.length > assistantText.length) {
              const delta = nextText.slice(assistantText.length);
              assistantText = nextText;
              this.events?.onMessageDelta(this.id, sessionId, assistantMsgId, 'assistant', delta);
            } else if (nextText !== assistantText) {
              assistantText = nextText;
              const msg: ChatMessage = {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                content: assistantText,
                createdAt: Date.now(),
                streaming: true,
              };
              this.appendMemoryMessage(sessionId, msg);
              this.events?.onMessageUpsert(this.id, sessionId, msg);
            }
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            const nextThink = block.thinking;
            if (nextThink.startsWith(reasoningText) && nextThink.length > reasoningText.length) {
              const delta = nextThink.slice(reasoningText.length);
              reasoningText = nextThink;
              this.events?.onMessageDelta(this.id, sessionId, reasoningMsgId, 'reasoning', delta);
            } else if (nextThink && nextThink !== reasoningText) {
              reasoningText = nextThink;
              const msg: ChatMessage = {
                id: reasoningMsgId,
                sessionId,
                role: 'reasoning',
                content: reasoningText,
                createdAt: Date.now(),
                streaming: true,
              };
              this.appendMemoryMessage(sessionId, msg);
              this.events?.onMessageUpsert(this.id, sessionId, msg);
            }
          } else if (block.type === 'tool_use') {
            const toolId = String(block.id || `tool-${crypto.randomUUID()}`);
            const toolMsg: ChatMessage = {
              id: toolId,
              sessionId,
              role: 'tool',
              content: '',
              createdAt: Date.now(),
              streaming: true,
              tool: {
                name: String(block.name || 'Tool'),
                status: 'running',
                input: block.input ? JSON.stringify(block.input, null, 2) : undefined,
              },
            };
            toolMessagesById.set(toolId, toolMsg);
            this.appendMemoryMessage(sessionId, toolMsg);
            this.events?.onMessageUpsert(this.id, sessionId, toolMsg);
          }
        }
      } else if (ev.type === 'user' && ev.message && typeof ev.message === 'object') {
        const message = ev.message as { content?: Array<Record<string, unknown>> };
        if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              const toolId = String(block.tool_use_id);
              const existingTool = toolMessagesById.get(toolId);
              if (existingTool && existingTool.tool) {
                const outputText = extractToolResultText(block.content);
                const updatedTool: ChatMessage = {
                  ...existingTool,
                  content: outputText,
                  streaming: false,
                  tool: {
                    ...existingTool.tool,
                    status: block.is_error ? 'failed' : 'completed',
                    output: outputText || undefined,
                  },
                };
                toolMessagesById.set(toolId, updatedTool);
                this.appendMemoryMessage(sessionId, updatedTool);
                this.events?.onMessageUpsert(this.id, sessionId, updatedTool);
              }
            }
          }
        }
      } else if (ev.type === 'result') {
        if (typeof ev.duration_ms === 'number' && ev.duration_ms >= 0) {
          this.lastTurnDurationMs.set(sessionId, ev.duration_ms);
        }
        if (typeof ev.result === 'string' && ev.result && !assistantText) {
          assistantText = ev.result;
        }
        if (assistantText) {
          const finalMsg: ChatMessage = {
            id: assistantMsgId,
            sessionId,
            role: 'assistant',
            content: assistantText,
            createdAt: Date.now(),
            streaming: false,
          };
          this.appendMemoryMessage(sessionId, finalMsg);
          this.events?.onMessageUpsert(this.id, sessionId, finalMsg);
        }
        closeStdinSafely();
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    // SSH can still be flushing the remote directory error when it exits.
    child.on('close', (code, signal) => {
      this.activeProcs.delete(sessionId);
      const isError = code !== 0 && !signal;
      if (
        isError &&
        !useLegacyMode &&
        /unknown option.*(permission-prompt-tool|input-format)/i.test(stderrText)
      ) {
        this.legacySingleTurnHosts.add(hostModeKey);
        if (forkParentRawId) {
          this.pendingForkFrom.set(sessionId, forkParentRawId);
        }
        void this.sendPrompt(sessionId, prompt, {
          ...options,
          skipUserMessage: true,
          forceLegacyMode: true,
        }).catch(() => {});
        return;
      }

      const startedMs = this.activeTurnStartedAt.get(sessionId);
      this.activeTurnStartedAt.delete(sessionId);
      if (startedMs && !this.lastTurnDurationMs.has(sessionId)) {
        this.lastTurnDurationMs.set(sessionId, Math.max(0, Date.now() - startedMs));
      } else if (startedMs) {
        const computed = Math.max(0, Date.now() - startedMs);
        if (computed > 0 && !this.lastTurnDurationMs.get(sessionId)) {
          this.lastTurnDurationMs.set(sessionId, computed);
        }
      }
      this.clearPendingInteractionsForSession(sessionId);
      if (isError && stderrText.trim()) {
        const errMsg: ChatMessage = {
          id: `err-${crypto.randomUUID()}`,
          sessionId,
          role: 'system',
          content: tr(
            `Claude Code${remoteHost ? ` (${remoteHost})` : ''} failed (exit ${code}): ${stderrText.trim().slice(0, 600)}`,
            `Claude Code${remoteHost ? ` (${remoteHost})` : ''} 执行失败 (exit ${code}): ${stderrText.trim().slice(0, 600)}`,
          ),
          createdAt: Date.now(),
        };
        this.appendMemoryMessage(sessionId, errMsg);
        this.events?.onMessageUpsert(this.id, sessionId, errMsg);
      } else if (assistantText) {
        const finalMsg: ChatMessage = {
          id: assistantMsgId,
          sessionId,
          role: 'assistant',
          content: assistantText,
          createdAt: Date.now(),
          streaming: false,
        };
        this.appendMemoryMessage(sessionId, finalMsg);
        this.events?.onMessageUpsert(this.id, sessionId, finalMsg);
      }

      const curr = this.sessions.get(sessionId);
      if (curr) {
        const updated: SessionSummary = {
          ...curr,
          status: isError ? 'error' : 'idle',
          activeTurnStartedAt: undefined,
          lastTurnDurationMs: this.lastTurnDurationMs.get(sessionId) ?? curr.lastTurnDurationMs,
          pendingInteractionCount: 0,
          updatedAt: Date.now(),
        };
        this.sessions.set(sessionId, updated);
        this.events?.onSessionUpdated(updated);
        if (!signal) {
          this.events?.onNotification(
            isError ? 'turn_failed' : 'turn_completed',
            this.id,
            sessionId,
            tr(
              `${isError ? 'Task failed' : 'Task completed'}: ${updated.title}`,
              `${isError ? '任务失败' : '任务完成'}：${updated.title}`,
            ),
            isError
              ? stderrText.trim().slice(0, 120) || tr('Execution failed', '执行出错')
              : tr('Claude Code finished replying', 'Claude Code 已完成回复'),
          );
        }
      }

      if (remoteHostState) {
        void this.scanRemoteHostSessions(remoteHostState, 40, true).then(() =>
          this.reseedRemoteWatcher(sessionId, remoteHostState!),
        );
      } else {
        this.scanLocalSessions(30);
        this.reseedLocalWatcher(sessionId);
      }
    });
  }

  private getPendingInteractionsForSession(sessionId: string): InteractionRequest[] {
    const list: InteractionRequest[] = [];
    for (const p of this.pendingInteractions.values()) {
      if (p.sessionId === sessionId) {
        list.push(p.interaction);
      }
    }
    return list;
  }

  private clearPendingInteractionsForSession(sessionId: string): void {
    for (const [id, p] of Array.from(this.pendingInteractions.entries())) {
      if (p.sessionId === sessionId) {
        this.pendingInteractions.delete(id);
        this.events?.onInteractionResolved(this.id, sessionId, id);
      }
    }
  }

  private computeSessionStatus(sessionId: string): SessionSummary['status'] {
    const pending = this.getPendingInteractionsForSession(sessionId);
    if (pending.some((p) => p.kind === 'user_input')) return 'waiting_input';
    if (pending.length > 0) return 'waiting_approval';
    return this.activeProcs.has(sessionId) ? 'running' : 'idle';
  }

  private refreshSessionStatus(sessionId: string): void {
    const curr = this.sessions.get(sessionId);
    if (!curr) return;
    const pending = this.getPendingInteractionsForSession(sessionId);
    const updated: SessionSummary = {
      ...curr,
      status: this.computeSessionStatus(sessionId),
      pendingInteractionCount: pending.length,
      updatedAt: Date.now(),
    };
    this.sessions.set(sessionId, updated);
    this.events?.onSessionUpdated(updated);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.clearPendingInteractionsForSession(sessionId);
    const proc = this.activeProcs.get(sessionId);
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      proc.kill();
      this.activeProcs.delete(sessionId);
    }
    this.refreshSessionStatus(sessionId);
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    const pending = this.pendingInteractions.get(reply.interactionId);
    if (!pending) {
      throw new Error(
        tr(
          'This approval request has already been handled or expired.',
          '该审批请求已处理或已过期。',
        ),
      );
    }
    const proc = this.activeProcs.get(pending.sessionId);
    if (!proc?.stdin?.writable) {
      this.pendingInteractions.delete(reply.interactionId);
      this.events?.onInteractionResolved(this.id, pending.sessionId, reply.interactionId);
      this.refreshSessionStatus(pending.sessionId);
      throw new Error(
        tr(
          'Claude Code session is no longer running; cannot deliver approval.',
          'Claude Code 进程已退出，无法回传审批结果。',
        ),
      );
    }

    const payload = buildClaudeControlResponse(pending, reply);
    proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
    this.pendingInteractions.delete(reply.interactionId);
    this.events?.onInteractionResolved(this.id, pending.sessionId, reply.interactionId);
    this.refreshSessionStatus(pending.sessionId);
  }

  watchSession(sessionId: string): void {
    if (this.watchers.has(sessionId)) return;
    const { remoteHost } = decodeClaudeSessionId(sessionId);
    if (remoteHost) {
      this.watchRemoteSession(sessionId, remoteHost);
      return;
    }

    if (!this.sessionFiles.has(sessionId)) {
      this.scanLocalSessions(60);
    }
    const filePath = this.sessionFiles.get(sessionId);
    if (!filePath || !fs.existsSync(filePath)) return;

    const stat = fs.statSync(filePath);
    const initial = parseClaudeJsonlMessages(filePath, sessionId);
    const signatures = new Map<string, string>();
    for (const m of initial) {
      signatures.set(m.id, `${m.role}:${m.content.length}:${m.content.slice(-48)}`);
    }

    const state: ClaudeWatcherState = {
      timer: setInterval(() => this.syncWatchedFile(sessionId), 1500),
      lastSize: stat.size,
      lastMtimeMs: stat.mtimeMs,
      signatures,
    };

    try {
      state.fsWatcher = fs.watch(path.dirname(filePath), (_ev, filename) => {
        if (!filename || filename === path.basename(filePath)) {
          this.syncWatchedFile(sessionId);
        }
      });
      state.fsWatcher.on('error', () => {});
    } catch {
      // fallback polling remains active
    }
    this.watchers.set(sessionId, state);
  }

  unwatchSession(sessionId: string): void {
    const state = this.watchers.get(sessionId);
    if (!state) return;
    clearInterval(state.timer);
    try {
      state.fsWatcher?.close();
    } catch {
      // ignore
    }
    this.watchers.delete(sessionId);
  }

  // ==================== Remote SSH helpers ====================

  private async probeRemoteHost(hostState: RemoteClaudeHostState): Promise<void> {
    if (!this.sshBin) return;
    const script = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      'HAS_PROJECTS=false',
      'if [ -d "$HOME/.claude/projects" ]; then HAS_PROJECTS=true; fi',
      'CLAUDE_BIN=$(command -v claude 2>/dev/null || true)',
      'CLAUDE_VER=""',
      'if [ -n "$CLAUDE_BIN" ]; then CLAUDE_VER=$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 | tr -d "\\r" || true); fi',
      'node -e "console.log(JSON.stringify({hasProjects:process.argv[1]===\'true\',claudePath:process.argv[2]||undefined,claudeVersion:process.argv[3]||undefined}))" "$HAS_PROJECTS" "$CLAUDE_BIN" "$CLAUDE_VER"',
      '',
    ].join('\n');

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, script, 10_000);
      if (res.code !== 0) {
        hostState.reachable = false;
        return;
      }
      const parsed = extractLastJsonLine<{
        hasProjects?: boolean;
        claudePath?: string;
        claudeVersion?: string;
      }>(res.stdout);
      if (!parsed) {
        hostState.reachable = false;
        return;
      }
      hostState.reachable = true;
      hostState.hasProjects = Boolean(parsed.hasProjects);
      hostState.claudePath = parsed.claudePath || undefined;
      hostState.claudeVersion = parsed.claudeVersion || undefined;
    } catch {
      hostState.reachable = false;
    }
  }

  private async ensureRemoteClaudeReady(remoteHost: string): Promise<RemoteClaudeHostState> {
    if (!this.sshBin) {
      throw new Error(
        tr(
          'ssh command not found on this machine; cannot connect to remote Claude host.',
          '本机未找到 ssh 命令，无法连接远端 Claude 主机。',
        ),
      );
    }
    let hostState = this.remoteHosts.get(remoteHost);
    if (!hostState) {
      hostState = {
        spec: { alias: remoteHost, displayName: remoteHost },
        reachable: false,
        hasProjects: false,
        lastScanAt: 0,
      };
      this.remoteHosts.set(remoteHost, hostState);
    }
    if (!hostState.reachable || !hostState.claudePath) {
      await this.probeRemoteHost(hostState);
      this.events?.onStatusChange(this.getStatus());
    }
    if (!hostState.reachable) {
      throw new Error(
        tr(
          `Cannot connect to remote host ${remoteHost} via passwordless SSH.`,
          `无法通过免密 SSH 连接到远端主机 ${remoteHost}。`,
        ),
      );
    }
    if (!hostState.claudePath) {
      throw new Error(
        tr(
          `Claude Code CLI is not installed on ${remoteHost} (currently read-only for history). Install @anthropic-ai/claude-code and sign in on that host to enable remote chat.`,
          `远端主机 ${remoteHost} 尚未安装 Claude Code CLI，当前仅支持查看历史。在远端安装 @anthropic-ai/claude-code 并登录后即可直接远程对话。`,
        ),
      );
    }
    return hostState;
  }

  private async scanAllRemoteHosts(limit: number, force: boolean): Promise<void> {
    if (!this.sshBin || this.remoteHosts.size === 0) return;
    await Promise.all(
      Array.from(this.remoteHosts.values()).map(async (hostState) => {
        if (!force && Date.now() - hostState.lastScanAt < REMOTE_SCAN_TTL_MS) {
          return;
        }
        if (!hostState.reachable) {
          await this.probeRemoteHost(hostState);
          if (!hostState.reachable) return;
        }
        if (hostState.hasProjects || hostState.claudePath) {
          await this.scanRemoteHostSessions(hostState, limit, force);
        }
      }),
    );
  }

  private async scanRemoteHostSessions(
    hostState: RemoteClaudeHostState,
    limit: number,
    _force: boolean,
  ): Promise<void> {
    if (!this.sshBin) return;
    const nodeScript = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const limit = Number(process.argv[1] || 40);
const root = path.join(os.homedir(), '.claude', 'projects');
if (!fs.existsSync(root)) { console.log('[]'); process.exit(0); }
const files = [];
for (const dirEntry of fs.readdirSync(root, { withFileTypes: true })) {
  if (!dirEntry.isDirectory()) continue;
  const dirPath = path.join(root, dirEntry.name);
  try {
    for (const f of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const full = path.join(dirPath, f.name);
      try {
        const st = fs.statSync(full);
        files.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size, id: f.name.slice(0, -6) });
      } catch {}
    }
  } catch {}
}
files.sort((a, b) => b.mtimeMs - a.mtimeMs);
const out = [];
for (const item of files.slice(0, limit)) {
  try {
    const fd = fs.openSync(item.filePath, 'r');
    const buf = Buffer.alloc(Math.min(item.size, 65536));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    out.push({
      id: item.id,
      filePath: item.filePath,
      mtimeMs: item.mtimeMs,
      size: item.size,
      head: buf.subarray(0, n).toString('utf8'),
    });
  } catch {}
}
console.log(JSON.stringify(out));
`;
    const b64 = Buffer.from(nodeScript, 'utf8').toString('base64');
    const cmd = `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))" ${Math.max(1, limit)}\n`;

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, cmd, 15_000);
      hostState.lastScanAt = Date.now();
      if (res.code !== 0) return;
      const items = extractLastJsonLine<
        Array<{
          id: string;
          filePath: string;
          mtimeMs: number;
          size: number;
          head: string;
        }>
      >(res.stdout);
      if (!Array.isArray(items)) return;
      hostState.hasProjects = items.length > 0 || hostState.hasProjects;

      for (const item of items) {
        const publicId = encodeClaudeSessionId(hostState.spec.alias, item.id);
        const parsed = readClaudeSessionSummaryFromContent(
          item.head,
          publicId,
          item.mtimeMs,
          hostState.spec.alias,
        );
        if (!parsed) continue;
        this.remoteSessionMeta.set(publicId, {
          remoteHost: hostState.spec.alias,
          rawSessionId: item.id,
          remoteFilePath: item.filePath,
          size: item.size,
          mtimeMs: item.mtimeMs,
        });
        const existing = this.sessions.get(publicId);
        const preferred = this.preferredSettings.get(publicId);
        const pendingCount = this.getPendingInteractionsForSession(publicId).length;
        this.sessions.set(publicId, {
          ...parsed,
          model: preferred?.model ?? parsed.model,
          reasoningEffort: preferred?.reasoningEffort ?? parsed.reasoningEffort,
          permissionMode:
            preferred?.permissionMode ??
            this.sessionPermissionModes.get(publicId) ??
            existing?.permissionMode,
          status:
            this.activeProcs.has(publicId) || pendingCount > 0
              ? this.computeSessionStatus(publicId)
              : existing?.status === 'running'
                ? 'running'
                : 'idle',
          activeTurnStartedAt: this.activeTurnStartedAt.get(publicId),
          lastTurnDurationMs: this.lastTurnDurationMs.get(publicId) ?? existing?.lastTurnDurationMs,
          pendingInteractionCount: pendingCount,
        });
      }
    } catch {
      hostState.lastScanAt = Date.now();
    }
  }

  private async fetchRemoteJsonl(
    hostState: RemoteClaudeHostState,
    remoteFilePath: string,
  ): Promise<{ content: string; size: number; mtimeMs: number } | null> {
    if (!this.sshBin) return null;
    const pB64 = Buffer.from(remoteFilePath, 'utf8').toString('base64');
    const script = `node -e "const fs=require('fs');const p=Buffer.from('${pB64}','base64').toString('utf8');if(!fs.existsSync(p)){process.exit(44)}const st=fs.statSync(p);const raw=fs.readFileSync(p,'utf8');console.log(JSON.stringify({size:st.size,mtimeMs:st.mtimeMs,content:raw}))"\n`;
    try {
      const res = await runSshScript(this.sshBin, hostState.spec, script, 15_000);
      if (res.code !== 0) return null;
      return extractLastJsonLine<{ content: string; size: number; mtimeMs: number }>(res.stdout);
    } catch {
      return null;
    }
  }

  private async statRemoteFile(
    hostState: RemoteClaudeHostState,
    remoteFilePath: string,
  ): Promise<{ size: number; mtimeMs: number } | null> {
    if (!this.sshBin) return null;
    const pB64 = Buffer.from(remoteFilePath, 'utf8').toString('base64');
    const script = `node -e "const fs=require('fs');const p=Buffer.from('${pB64}','base64').toString('utf8');if(!fs.existsSync(p)){process.exit(44)}const st=fs.statSync(p);console.log(JSON.stringify({size:st.size,mtimeMs:st.mtimeMs}))"\n`;
    try {
      const res = await runSshScript(this.sshBin, hostState.spec, script, 8_000);
      if (res.code !== 0) return null;
      return extractLastJsonLine<{ size: number; mtimeMs: number }>(res.stdout);
    } catch {
      return null;
    }
  }

  private async getRemoteHistory(
    sessionId: string,
    remoteHost: string,
  ): Promise<AdapterSessionHistory> {
    const hostState = this.remoteHosts.get(remoteHost);
    let meta = this.remoteSessionMeta.get(sessionId);
    if (hostState && !meta) {
      await this.scanRemoteHostSessions(hostState, 60, true);
      meta = this.remoteSessionMeta.get(sessionId);
    }

    let diskMessages: ChatMessage[] = [];
    if (hostState && meta) {
      const fetched = await this.fetchRemoteJsonl(hostState, meta.remoteFilePath);
      if (fetched) {
        meta.size = fetched.size;
        meta.mtimeMs = fetched.mtimeMs;
        diskMessages = parseClaudeJsonlContent(fetched.content, sessionId, remoteHost);
      }
    }

    const memMessages = this.memoryMessages.get(sessionId) || [];
    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const pendingInteractions = this.getPendingInteractionsForSession(sessionId);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title:
        messages.find((m) => m.role === 'user')?.content.slice(0, 60) ||
        tr('Claude Session', 'Claude 会话'),
      cwd: '~',
      remoteHost,
      status: this.computeSessionStatus(sessionId),
      createdAt: messages[0]?.createdAt || Date.now(),
      updatedAt: messages[messages.length - 1]?.createdAt || Date.now(),
      pendingInteractionCount: pendingInteractions.length,
    };

    return {
      session: { ...summary, pendingInteractionCount: pendingInteractions.length },
      messages,
      pendingInteractions,
    };
  }

  private watchRemoteSession(sessionId: string, remoteHost: string): void {
    const hostState = this.remoteHosts.get(remoteHost);
    const meta = this.remoteSessionMeta.get(sessionId);
    if (!hostState || !meta) return;

    const state: ClaudeWatcherState = {
      timer: setInterval(() => void this.syncRemoteWatchedFile(sessionId, hostState), 2500),
      inFlight: false,
      lastSize: meta.size,
      lastMtimeMs: meta.mtimeMs,
      signatures: new Map<string, string>(),
    };
    this.watchers.set(sessionId, state);
  }

  private async syncRemoteWatchedFile(
    sessionId: string,
    hostState: RemoteClaudeHostState,
  ): Promise<void> {
    const state = this.watchers.get(sessionId);
    const meta = this.remoteSessionMeta.get(sessionId);
    if (!state || !meta || state.inFlight || this.activeProcs.has(sessionId)) return;

    state.inFlight = true;
    try {
      const stat = await this.statRemoteFile(hostState, meta.remoteFilePath);
      if (!stat) return;
      if (stat.size === state.lastSize && stat.mtimeMs === state.lastMtimeMs) return;

      const fetched = await this.fetchRemoteJsonl(hostState, meta.remoteFilePath);
      if (!fetched) return;
      const isInitialSeed = state.signatures.size === 0;
      state.lastSize = fetched.size;
      state.lastMtimeMs = fetched.mtimeMs;
      meta.size = fetched.size;
      meta.mtimeMs = fetched.mtimeMs;

      const latest = parseClaudeJsonlContent(fetched.content, sessionId, hostState.spec.alias);
      for (const msg of latest) {
        const sig = `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}`;
        if (state.signatures.get(msg.id) !== sig) {
          state.signatures.set(msg.id, sig);
          if (!isInitialSeed) {
            this.events?.onMessageUpsert(this.id, sessionId, msg);
          }
        }
      }
      const cur = this.sessions.get(sessionId);
      if (cur) {
        const updated = { ...cur, updatedAt: Math.max(cur.updatedAt, fetched.mtimeMs) };
        this.sessions.set(sessionId, updated);
        this.events?.onSessionUpdated(updated);
      }
    } catch {
      // ignore transient poll errors
    } finally {
      state.inFlight = false;
    }
  }

  private async reseedRemoteWatcher(
    sessionId: string,
    hostState: RemoteClaudeHostState,
  ): Promise<void> {
    const state = this.watchers.get(sessionId);
    const meta = this.remoteSessionMeta.get(sessionId);
    if (!state || !meta) return;
    try {
      const fetched = await this.fetchRemoteJsonl(hostState, meta.remoteFilePath);
      if (!fetched) return;
      state.lastSize = fetched.size;
      state.lastMtimeMs = fetched.mtimeMs;
      const latest = parseClaudeJsonlContent(fetched.content, sessionId, hostState.spec.alias);
      state.signatures.clear();
      for (const m of latest) {
        state.signatures.set(m.id, `${m.role}:${m.content.length}:${m.content.slice(-48)}`);
      }
    } catch {
      // ignore
    }
  }

  private spawnRemoteClaude(
    hostState: RemoteClaudeHostState,
    cwd: string,
    args: string[],
  ): ChildProcess {
    const payloadB64 = Buffer.from(
      JSON.stringify({
        bin: hostState.claudePath || 'claude',
        cwd,
        args,
      }),
      'utf8',
    ).toString('base64');

    // Run remote node directly as SSH remote command so stdin/stdout pipe cleanly 1:1 to remote `claude`
    const remoteCmd = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      `exec node -e "const fs=require('fs'),os=require('os'),cp=require('child_process');const cfg=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));${REMOTE_CWD_CHECK};const p=cp.spawn(cfg.bin,cfg.args,{cwd,stdio:['inherit','inherit','inherit']});p.on('error',(e)=>{console.error(e.message);process.exit(1)});p.on('exit',(c,s)=>{process.exit(c??(s?1:0))});" "${payloadB64}"`,
    ].join('; ');

    return spawnResolvedCli(this.sshBin!, buildSshBaseArgs(hostState.spec, remoteCmd), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // ==================== Local helpers ====================

  private reseedLocalWatcher(sessionId: string): void {
    const state = this.watchers.get(sessionId);
    const filePath = this.sessionFiles.get(sessionId);
    if (!state || !filePath || !fs.existsSync(filePath)) return;
    try {
      const stat = fs.statSync(filePath);
      state.lastSize = stat.size;
      state.lastMtimeMs = stat.mtimeMs;
      const latest = parseClaudeJsonlMessages(filePath, sessionId);
      state.signatures.clear();
      for (const m of latest) {
        state.signatures.set(m.id, `${m.role}:${m.content.length}:${m.content.slice(-48)}`);
      }
    } catch {
      // ignore
    }
  }

  private syncWatchedFile(sessionId: string): void {
    const state = this.watchers.get(sessionId);
    const filePath = this.sessionFiles.get(sessionId);
    if (!state || !filePath || this.activeProcs.has(sessionId)) return;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (stat.size === state.lastSize && stat.mtimeMs === state.lastMtimeMs) return;
    state.lastSize = stat.size;
    state.lastMtimeMs = stat.mtimeMs;

    const latest = parseClaudeJsonlMessages(filePath, sessionId);
    for (const msg of latest) {
      const sig = `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}`;
      if (state.signatures.get(msg.id) !== sig) {
        state.signatures.set(msg.id, sig);
        this.events?.onMessageUpsert(this.id, sessionId, msg);
      }
    }
    const cur = this.sessions.get(sessionId);
    if (cur) {
      const updated = { ...cur, updatedAt: Math.max(cur.updatedAt, stat.mtimeMs) };
      this.sessions.set(sessionId, updated);
      this.events?.onSessionUpdated(updated);
    }
  }

  private appendMemoryMessage(sessionId: string, msg: ChatMessage): void {
    const list = this.memoryMessages.get(sessionId) || [];
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      list[idx] = msg;
    } else {
      list.push(msg);
    }
    this.memoryMessages.set(sessionId, list);
  }

  private scanLocalSessions(limit: number): void {
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsRoot)) return;

    const files: Array<{ filePath: string; mtimeMs: number }> = [];
    try {
      for (const dirEntry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!dirEntry.isDirectory()) continue;
        const dirPath = path.join(projectsRoot, dirEntry.name);
        for (const f of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const full = path.join(dirPath, f.name);
          const stat = fs.statSync(full);
          files.push({ filePath: full, mtimeMs: stat.mtimeMs });
        }
      }
    } catch {
      return;
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of files.slice(0, limit)) {
      const parsed = readClaudeSessionSummary(item.filePath, item.mtimeMs);
      if (!parsed) continue;
      this.sessionFiles.set(parsed.id, item.filePath);
      const existing = this.sessions.get(parsed.id);
      const preferred = this.preferredSettings.get(parsed.id);
      const pendingCount = this.getPendingInteractionsForSession(parsed.id).length;
      this.sessions.set(parsed.id, {
        ...parsed,
        model: preferred?.model ?? parsed.model,
        reasoningEffort: preferred?.reasoningEffort ?? parsed.reasoningEffort,
        permissionMode:
          preferred?.permissionMode ??
          this.sessionPermissionModes.get(parsed.id) ??
          existing?.permissionMode,
        status:
          this.activeProcs.has(parsed.id) || pendingCount > 0
            ? this.computeSessionStatus(parsed.id)
            : existing?.status === 'running'
              ? 'running'
              : 'idle',
        activeTurnStartedAt: this.activeTurnStartedAt.get(parsed.id),
        lastTurnDurationMs: this.lastTurnDurationMs.get(parsed.id) ?? existing?.lastTurnDurationMs,
        pendingInteractionCount: pendingCount,
      });
    }
  }
}

export function readClaudeSessionSummaryFromContent(
  raw: string,
  sessionId: string,
  mtimeMs: number,
  remoteHost?: string,
): SessionSummary | null {
  try {
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let cwd = '';
    let title = '';
    let createdAt = mtimeMs;
    let model: string | undefined;

    for (const line of lines) {
      let entry: ClaudeJsonlEntry;
      try {
        entry = JSON.parse(line) as ClaudeJsonlEntry;
      } catch {
        continue;
      }
      if (entry.isSidechain) continue;
      if (!cwd && entry.cwd) cwd = entry.cwd;
      if (entry.timestamp) {
        const ts = Date.parse(entry.timestamp);
        if (!Number.isNaN(ts) && ts < createdAt) createdAt = ts;
      }
      if (!model && entry.message?.model) model = entry.message.model;
      if (!title && entry.type === 'user' && entry.message) {
        const text = extractClaudeContentText(entry.message.content);
        if (text && !text.startsWith('<command-')) {
          title = text.replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      }
      if (cwd && title) break;
    }

    if (!title) return null;
    return {
      id: sessionId,
      provider: 'claude',
      title,
      cwd: cwd || (remoteHost ? '~' : process.cwd()),
      remoteHost,
      status: 'idle',
      createdAt,
      updatedAt: mtimeMs,
      model,
      pendingInteractionCount: 0,
      preview: title,
    };
  } catch {
    return null;
  }
}

export function readClaudeSessionSummary(filePath: string, mtimeMs: number): SessionSummary | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const sessionId = path.basename(filePath, '.jsonl');
    return readClaudeSessionSummaryFromContent(raw, sessionId, mtimeMs);
  } catch {
    return null;
  }
}

export function parseClaudeJsonlContent(
  raw: string,
  sessionId: string,
  remoteHost?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const toolById = new Map<string, ChatMessage>();
  let seq = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: ClaudeJsonlEntry;
    try {
      entry = JSON.parse(line) as ClaudeJsonlEntry;
    } catch {
      continue;
    }
    if (entry.isSidechain || !entry.message) continue;
    const ts = entry.timestamp ? Date.parse(entry.timestamp) || Date.now() : Date.now();
    const baseId = entry.uuid || `claude-${++seq}`;

    if (entry.type === 'user') {
      // Attach any tool_result blocks to their corresponding tool_use card
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            const target = toolById.get(String(block.tool_use_id));
            if (target && target.tool) {
              const out = extractToolResultText(block.content);
              target.content = out;
              target.tool.output = out || undefined;
              target.tool.status = block.is_error ? 'failed' : 'completed';
            }
          }
        }
      }

      const rawText = extractClaudeContentText(entry.message.content);
      const { text, attachments } = extractDeskPilotAttachmentsFromText(rawText, remoteHost);
      const imageBlocks: MessageAttachment[] = [...attachments];
      if (Array.isArray(entry.message.content)) {
        entry.message.content.forEach((block, idx) => {
          if (block.type === 'image' && block.source && typeof block.source === 'object') {
            const src = block.source as {
              type?: string;
              media_type?: string;
              data?: string;
              url?: string;
            };
            if (src.type === 'url' && typeof src.url === 'string' && src.url) {
              imageBlocks.push({
                id: `${baseId}-img-${idx}`,
                name: `image-${idx + 1}.png`,
                path: src.url,
                mimeType: src.media_type || 'image/png',
                kind: 'image',
              });
            } else if (
              src.type === 'base64' &&
              typeof src.data === 'string' &&
              src.data.length > 0 &&
              src.data.length < 4 * 1024 * 1024
            ) {
              const mediaType = src.media_type || 'image/png';
              imageBlocks.push({
                id: `${baseId}-img-${idx}`,
                name: `image-${idx + 1}.${mediaType.split('/')[1] || 'png'}`,
                path: `data:${mediaType};base64,${src.data}`,
                mimeType: mediaType,
                kind: 'image',
              });
            }
          }
        });
      }
      if (text || imageBlocks.length > 0) {
        messages.push({
          id: baseId,
          sessionId,
          role: 'user',
          content: text,
          createdAt: ts,
          attachments: imageBlocks.length > 0 ? imageBlocks : undefined,
        });
      }
    } else if (entry.type === 'assistant') {
      const content = entry.message.content;
      if (typeof content === 'string' && content.trim()) {
        messages.push({
          id: baseId,
          sessionId,
          role: 'assistant',
          content,
          createdAt: ts,
        });
      } else if (Array.isArray(content)) {
        let blockIndex = 0;
        for (const block of content) {
          blockIndex++;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            messages.push({
              id: `${baseId}-t${blockIndex}`,
              sessionId,
              role: 'assistant',
              content: block.text,
              createdAt: ts,
            });
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            messages.push({
              id: `${baseId}-r${blockIndex}`,
              sessionId,
              role: 'reasoning',
              content: block.thinking,
              createdAt: ts,
            });
          } else if (block.type === 'tool_use') {
            const toolId = String(block.id || `${baseId}-tool${blockIndex}`);
            const toolMsg: ChatMessage = {
              id: toolId,
              sessionId,
              role: 'tool',
              content: '',
              createdAt: ts,
              tool: {
                name: String(block.name || 'Tool'),
                status: 'completed',
                input: block.input ? JSON.stringify(block.input, null, 2) : undefined,
              },
            };
            toolById.set(toolId, toolMsg);
            messages.push(toolMsg);
          }
        }
      }
    }
  }
  return messages;
}

export function parseClaudeJsonlMessages(filePath: string, sessionId: string): ChatMessage[] {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return parseClaudeJsonlContent(raw, sessionId);
  } catch {
    return [];
  }
}

function extractClaudeContentText(
  content: string | Array<Record<string, unknown>> | undefined,
): string {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => String(b.text))
    .join('\n')
    .trim();
}

function extractToolResultText(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return String((part as { text: string }).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}
