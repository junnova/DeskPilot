import crypto from 'node:crypto';
import type {
  ChatMessage,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import { getBridgeLocale, tr, type BridgeLocale } from '../i18n.js';

function resolvePromptLocale(prompt?: string): BridgeLocale {
  if (prompt && /[\u4e00-\u9fff]/.test(prompt)) return 'zh';
  if (prompt && /[A-Za-z]{3,}/.test(prompt)) return 'en';
  return getBridgeLocale();
}

/**
 * Optional local simulation adapter (enabled via `--demo`) so developers can test
 * streaming Markdown, tool calls, interactive command approvals, and voice controls
 * without consuming LLM quota.
 */
export class DemoAdapter implements AgentAdapter {
  readonly id = 'demo' as const;
  readonly displayName = 'Demo Sandbox';

  private events: AdapterEvents | null = null;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly messages = new Map<string, ChatMessage[]>();
  private readonly pending = new Map<string, InteractionRequest>();
  private readonly timers = new Map<string, NodeJS.Timeout[]>();

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    const now = Date.now();
    const id = 'demo-welcome-session';
    this.sessions.set(id, {
      id,
      provider: 'demo',
      title: tr(
        'DeskPilot Interactive Demo (type "deploy" to test approval card)',
        'DeskPilot 交互演示会话（输入“部署”可触发审批卡片）',
      ),
      cwd: process.cwd(),
      status: 'idle',
      createdAt: now - 60_000,
      updatedAt: now - 5_000,
      model: 'deskpilot-sandbox',
      pendingInteractionCount: 0,
      preview: tr(
        'Send a prompt or type "deploy" to test streaming Markdown and remote approvals.',
        '随时通过文字或语音发送消息体验流式回复与远程审批。',
      ),
    });
    this.messages.set(id, [
      {
        id: 'demo-msg-1',
        sessionId: id,
        role: 'assistant',
        content: tr(
          'Welcome to **DeskPilot**! This is a local sandbox session:\n\n- Type a message below to experience streaming Markdown replies\n- Send **"deploy"** or **"run command"** to trigger an interactive **approval card**\n- In real use, switch to **Antigravity / Codex / Claude Code** in the sidebar to control projects on your computer',
          '欢迎使用 **DeskPilot**！这是一个本地演示会话：\n\n- 直接打字或按住底部麦克风语音发送消息，可体验流式 Markdown 回复\n- 发送包含 **「部署」** 或 **「运行命令」** 的消息，将触发 **远程权限审批卡片**\n- 真实环境中请直接选择 **Antigravity / Codex / Claude Code** 会话操作本机项目',
        ),
        createdAt: now - 5_000,
      },
    ]);
  }

  async dispose(): Promise<void> {
    for (const list of this.timers.values()) {
      for (const t of list) clearTimeout(t);
    }
    this.timers.clear();
  }

  getStatus(): ProviderStatus {
    return {
      id: this.id,
      displayName: this.displayName,
      available: true,
      connected: true,
      version: '0.1.0',
      capabilities: {
        streaming: true,
        approvals: true,
        userInput: false,
        createSession: true,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async listSessions(limit = 20): Promise<SessionSummary[]> {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Demo session not found: ${sessionId}`);
    const pendingInteractions = Array.from(this.pending.values()).filter(
      (i) => i.sessionId === sessionId,
    );
    return {
      session,
      messages: this.messages.get(sessionId) || [],
      pendingInteractions,
    };
  }

  async createSession(options: { cwd?: string; prompt?: string }): Promise<SessionSummary> {
    const id = `demo-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const summary: SessionSummary = {
      id,
      provider: 'demo',
      title: options.prompt?.trim().slice(0, 60) || tr('New Demo Session', '新演示会话'),
      cwd: options.cwd || process.cwd(),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      pendingInteractionCount: 0,
    };
    this.sessions.set(id, summary);
    this.messages.set(id, []);
    if (options.prompt?.trim()) {
      await this.sendPrompt(id, options.prompt.trim());
    }
    return this.sessions.get(id)!;
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string; attachments?: MessageAttachment[] },
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Demo session not found');

    const attachments = options?.attachments?.length ? options.attachments : undefined;
    const userMsg: ChatMessage = {
      id: `user-${crypto.randomUUID()}`,
      sessionId,
      role: 'user',
      content: prompt,
      createdAt: Date.now(),
      attachments,
    };
    this.pushMessage(sessionId, userMsg);
    this.events?.onMessageUpsert('demo', sessionId, userMsg);

    this.updateSession(sessionId, { status: 'running', updatedAt: Date.now() });

    const locale = resolvePromptLocale(prompt);
    if (/部署|deploy|运行命令|run command|exec/i.test(prompt)) {
      const interaction: InteractionRequest = {
        id: `demo-approval-${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        provider: 'demo',
        kind: 'command_approval',
        title: tr('Command Execution Approval', '请求执行终端命令', locale),
        description: tr(
          'Demo Sandbox wants to run the build and test suite',
          'Demo Sandbox 请求运行构建与检查脚本',
          locale,
        ),
        command: 'pnpm build && pnpm test',
        cwd: session.cwd,
        createdAt: Date.now(),
      };
      this.pending.set(interaction.id, interaction);
      this.updateSession(sessionId, {
        status: 'waiting_approval',
        pendingInteractionCount: 1,
      });
      this.events?.onInteractionRequested(interaction);
      this.events?.onNotification(
        'interaction_required',
        'demo',
        sessionId,
        tr(`Approval needed: ${session.title}`, `需要确认：${session.title}`, locale),
        interaction.command || interaction.title,
      );
      return;
    }

    const attSummary = attachments?.length
      ? tr(
          `\n\nReceived **${attachments.length}** attachment(s): ${attachments.map((a) => `\`${a.name}\``).join(', ')}`,
          `\n\n已收到 **${attachments.length}** 个附件：${attachments.map((a) => `\`${a.name}\``).join('、')}`,
          locale,
        )
      : '';
    this.streamReply(
      sessionId,
      tr(
        `Received your remote prompt:\n\n> ${prompt || '(attachment only)'}${attSummary}\n\nThis is a simulated **Demo Sandbox** response. Open the sidebar to switch to **Antigravity / Codex / Claude Code** sessions on your computer.`,
        `已收到你的远程指令：\n\n> ${prompt || '（仅附件）'}${attSummary}\n\n当前为 **Demo Sandbox** 模拟响应。你也可以点击顶部切换到 **Codex / Claude Code / Antigravity** 会话，直接操控本机代码仓库。`,
        locale,
      ),
      locale,
    );
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const list = this.timers.get(sessionId) || [];
    for (const t of list) clearTimeout(t);
    this.timers.delete(sessionId);
    this.updateSession(sessionId, { status: 'idle', updatedAt: Date.now() });
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    const req = this.pending.get(reply.interactionId);
    if (!req) return;
    this.pending.delete(reply.interactionId);
    this.events?.onInteractionResolved('demo', req.sessionId, req.id);
    this.updateSession(req.sessionId, { status: 'running', pendingInteractionCount: 0 });

    const accepted = reply.decision === 'accept' || reply.decision === 'acceptForSession';
    const locale = resolvePromptLocale(req.title);
    const toolMsg: ChatMessage = {
      id: `demo-tool-${crypto.randomUUID()}`,
      sessionId: req.sessionId,
      role: 'tool',
      content: accepted
        ? '✓ All packages built and tests passed in 1.2s'
        : tr('Command declined by user', '用户已拒绝执行命令', locale),
      createdAt: Date.now(),
      tool: {
        name: 'Shell Command',
        status: accepted ? 'completed' : 'declined',
        command: req.command,
        cwd: req.cwd,
        exitCode: accepted ? 0 : null,
      },
    };
    this.pushMessage(req.sessionId, toolMsg);
    this.events?.onMessageUpsert('demo', req.sessionId, toolMsg);

    this.streamReply(
      req.sessionId,
      accepted
        ? tr(
            'Command approved and executed remotely — build and all tests passed!',
            '命令已获得你的远程授权并执行完成，构建与测试全部通过！',
            locale,
          )
        : tr(
            'Understood — canceled the command without modifying your local environment.',
            '收到，已取消该命令执行，不会修改本机环境。',
            locale,
          ),
      locale,
    );
  }

  private streamReply(
    sessionId: string,
    fullText: string,
    locale: BridgeLocale = getBridgeLocale(),
  ): void {
    const msgId = `demo-asst-${crypto.randomUUID()}`;
    const chunks = fullText.match(/.{1,12}/gs) || [fullText];
    const timers: NodeJS.Timeout[] = [];
    let acc = '';

    chunks.forEach((chunk, index) => {
      const t = setTimeout(() => {
        acc += chunk;
        this.events?.onMessageDelta('demo', sessionId, msgId, 'assistant', chunk);
        if (index === chunks.length - 1) {
          const finalMsg: ChatMessage = {
            id: msgId,
            sessionId,
            role: 'assistant',
            content: acc,
            createdAt: Date.now(),
            streaming: false,
          };
          this.pushMessage(sessionId, finalMsg);
          this.events?.onMessageUpsert('demo', sessionId, finalMsg);
          this.updateSession(sessionId, { status: 'idle', updatedAt: Date.now() });
          this.events?.onNotification(
            'turn_completed',
            'demo',
            sessionId,
            tr('Demo task completed', 'Demo 任务完成', locale),
            tr('Sandbox assistant finished replying', '模拟助手已完成回复', locale),
          );
        }
      }, (index + 1) * 45);
      timers.push(t);
    });
    this.timers.set(sessionId, timers);
  }

  private pushMessage(sessionId: string, msg: ChatMessage): void {
    const list = this.messages.get(sessionId) || [];
    list.push(msg);
    this.messages.set(sessionId, list);
  }

  private updateSession(sessionId: string, patch: Partial<SessionSummary>): void {
    const cur = this.sessions.get(sessionId);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.sessions.set(sessionId, next);
    this.events?.onSessionUpdated(next);
  }
}
