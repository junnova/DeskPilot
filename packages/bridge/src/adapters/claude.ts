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
  MessageAttachment,
  ProviderModelOption,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';
import {
  buildPromptWithAttachments,
  extractDeskPilotAttachmentsFromText,
  getAttachmentUploadDirs,
} from '../media.js';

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
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import { getCliVersion, resolveCliBinary, spawnResolvedCli, type ResolvedCli } from '../utils/cliSpawn.js';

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
  lastSize: number;
  lastMtimeMs: number;
  signatures: Map<string, string>;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';

  private resolved: ResolvedCli | null = null;
  private version?: string;
  private reason?: string;
  private events: AdapterEvents | null = null;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly sessionFiles = new Map<string, string>();
  private readonly preferredSettings = new Map<
    string,
    { model?: string; reasoningEffort?: string; permissionMode?: ClaudePermissionMode }
  >();
  private readonly sessionPermissionModes = new Map<string, ClaudePermissionMode>();
  private readonly memoryMessages = new Map<string, ChatMessage[]>();
  private readonly activeProcs = new Map<string, ChildProcess>();
  private readonly watchers = new Map<string, ClaudeWatcherState>();

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.resolved = resolveCliBinary('claude');
    if (!this.resolved) {
      this.reason = '未检测到 claude CLI，安装 @anthropic-ai/claude-code 并登录后即可自动启用';
      return;
    }
    this.version = getCliVersion(this.resolved);
  }

  async dispose(): Promise<void> {
    for (const id of Array.from(this.watchers.keys())) {
      this.unwatchSession(id);
    }
    for (const proc of this.activeProcs.values()) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.activeProcs.clear();
  }

  getStatus(): ProviderStatus {
    return {
      id: this.id,
      displayName: this.displayName,
      available: Boolean(this.resolved),
      connected: Boolean(this.resolved),
      version: this.version,
      reason: this.reason,
      models: this.resolved ? CLAUDE_MODELS : undefined,
      capabilities: {
        streaming: true,
        approvals: false,
        userInput: false,
        createSession: true,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async listSessions(limit = 20): Promise<SessionSummary[]> {
    this.scanLocalSessions(limit * 2);
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    this.scanLocalSessions(50);
    const filePath = this.sessionFiles.get(sessionId);
    const diskMessages = filePath ? parseClaudeJsonlMessages(filePath, sessionId) : [];
    const memMessages = this.memoryMessages.get(sessionId) || [];

    // Merge disk messages with any in-flight memory messages not yet flushed
    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title: messages.find((m) => m.role === 'user')?.content.slice(0, 60) || 'Claude 会话',
      cwd: process.cwd(),
      status: this.activeProcs.has(sessionId) ? 'running' : 'idle',
      createdAt: messages[0]?.createdAt || Date.now(),
      updatedAt: messages[messages.length - 1]?.createdAt || Date.now(),
      pendingInteractionCount: 0,
    };

    return {
      session: summary,
      messages,
      pendingInteractions: [],
    };
  }

  async createSession(options: {
    cwd?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    if (!this.resolved) {
      throw new Error(this.reason || 'Claude Code CLI is not installed.');
    }
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title: options.prompt?.trim().slice(0, 60) || '新 Claude 会话',
      cwd: options.cwd || process.cwd(),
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

  async updateSessionSettings(
    sessionId: string,
    settings: {
      model?: string;
      reasoningEffort?: string;
      permissionMode?: ClaudePermissionMode;
    },
  ): Promise<SessionSummary> {
    const existing = this.sessions.get(sessionId);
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
          title: 'Claude 会话',
          cwd: process.cwd(),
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
    options?: { cwd?: string; isNew?: boolean; attachments?: MessageAttachment[] },
  ): Promise<void> {
    if (!this.resolved) {
      throw new Error(this.reason || 'Claude Code CLI is not installed.');
    }
    if (this.activeProcs.has(sessionId)) {
      throw new Error('该 Claude 会话正在执行中，请等待完成或先停止当前任务。');
    }

    const existing = this.sessions.get(sessionId);
    const cwd = options?.cwd || existing?.cwd || process.cwd();
    const now = Date.now();
    const attachments = options?.attachments?.length ? options.attachments : undefined;
    const displayText = prompt.trim();
    const promptForCli = buildPromptWithAttachments(prompt, attachments);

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

    const titleFallback = displayText || attachments?.[0]?.name || '附件消息';
    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title:
        !existing || existing.title === '新 Claude 会话'
          ? titleFallback.slice(0, 60)
          : existing.title,
      cwd,
      status: 'running',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      model: existing?.model,
      reasoningEffort: existing?.reasoningEffort,
      permissionMode: existing?.permissionMode || this.sessionPermissionModes.get(sessionId),
      pendingInteractionCount: 0,
    };
    this.sessions.set(sessionId, summary);
    this.events?.onSessionUpdated(summary);

    const args = ['-p', promptForCli, '--output-format', 'stream-json', '--verbose'];
    const isExistingSession = !options?.isNew && this.sessionFiles.has(sessionId);
    if (isExistingSession) {
      args.push('--resume', sessionId);
    } else {
      args.push('--session-id', sessionId);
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

    const child = spawnResolvedCli(this.resolved, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activeProcs.set(sessionId, child);

    const assistantMsgId = `claude-asst-${crypto.randomUUID()}`;
    let assistantText = '';
    let stderrText = '';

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
          } else if (block.type === 'tool_use') {
            const toolMsg: ChatMessage = {
              id: String(block.id || `tool-${crypto.randomUUID()}`),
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
            this.appendMemoryMessage(sessionId, toolMsg);
            this.events?.onMessageUpsert(this.id, sessionId, toolMsg);
          }
        }
      } else if (ev.type === 'result') {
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
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    child.on('exit', (code, signal) => {
      this.activeProcs.delete(sessionId);
      const isError = code !== 0 && !signal;
      if (isError && stderrText.trim()) {
        const errMsg: ChatMessage = {
          id: `err-${crypto.randomUUID()}`,
          sessionId,
          role: 'system',
          content: `Claude Code 执行失败 (exit ${code}): ${stderrText.trim().slice(0, 600)}`,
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
          updatedAt: Date.now(),
        };
        this.sessions.set(sessionId, updated);
        this.events?.onSessionUpdated(updated);
        if (!signal) {
          this.events?.onNotification(
            isError ? 'turn_failed' : 'turn_completed',
            this.id,
            sessionId,
            `${isError ? '任务失败' : '任务完成'}：${updated.title}`,
            isError ? stderrText.trim().slice(0, 120) || '执行出错' : 'Claude Code 已完成回复',
          );
        }
      }
      this.scanLocalSessions(30);
      this.reseedLocalWatcher(sessionId);
    });
  }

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

  async cancelTurn(sessionId: string): Promise<void> {
    const proc = this.activeProcs.get(sessionId);
    if (proc) {
      proc.kill();
      this.activeProcs.delete(sessionId);
    }
  }

  async respondInteraction(_reply: InteractionReply): Promise<void> {
    throw new Error('Claude Code CLI stream-json 模式暂不支持交互式审批回传。');
  }

  watchSession(sessionId: string): void {
    if (this.watchers.has(sessionId)) return;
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
      this.sessions.set(parsed.id, {
        ...parsed,
        model: preferred?.model ?? parsed.model,
        reasoningEffort: preferred?.reasoningEffort ?? parsed.reasoningEffort,
        permissionMode:
          preferred?.permissionMode ??
          this.sessionPermissionModes.get(parsed.id) ??
          existing?.permissionMode,
        status: this.activeProcs.has(parsed.id) ? 'running' : existing?.status === 'running' ? 'running' : 'idle',
      });
    }
  }
}

export function readClaudeSessionSummary(filePath: string, mtimeMs: number): SessionSummary | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const sessionId = path.basename(filePath, '.jsonl');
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
      cwd: cwd || process.cwd(),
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

export function parseClaudeJsonlMessages(filePath: string, sessionId: string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return messages;
  }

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
      const rawText = extractClaudeContentText(entry.message.content);
      const { text, attachments } = extractDeskPilotAttachmentsFromText(rawText);
      const imageBlocks: MessageAttachment[] = [...attachments];
      if (Array.isArray(entry.message.content)) {
        entry.message.content.forEach((block, idx) => {
          if (block.type === 'image' && block.source && typeof block.source === 'object') {
            const src = block.source as { type?: string; media_type?: string; data?: string; url?: string };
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
            messages.push({
              id: String(block.id || `${baseId}-tool${blockIndex}`),
              sessionId,
              role: 'tool',
              content: '',
              createdAt: ts,
              tool: {
                name: String(block.name || 'Tool'),
                status: 'completed',
                input: block.input ? JSON.stringify(block.input, null, 2) : undefined,
              },
            });
          }
        }
      }
    }
  }
  return messages;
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
