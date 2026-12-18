import type { ClientMessage, MessageAttachment, ServerMessage, SessionSummary } from '@deskpilot/protocol';

type Draft = { prompt: string; attachments?: MessageAttachment[] };
type Send = (msg: ClientMessage) => boolean;
type Session = Pick<SessionSummary, 'id' | 'provider' | 'cwd'>;

const keyOf = (s: Session) => s.provider + ':' + s.id;

// One tracker per bridge. Only a matching writer-lock failure enables an explicit resend.
export class PromptRequests {
  private sequence = 0;
  private pending = new Map<string, { requestId: string; draft: Draft }>();
  private locked = new Map<string, Draft>();

  send(session: Session, draft: Draft, send: Send): boolean {
    const requestId = 'prompt-' + ++this.sequence;
    if (!send({ type: 'prompt.send', requestId, provider: session.provider,
      sessionId: session.id, cwd: session.cwd, ...draft })) return false;
    this.pending.set(keyOf(session), { requestId, draft });
    this.locked.delete(keyOf(session));
    return true;
  }

  getPendingRequestId(session: Session): string | undefined {
    return this.pending.get(keyOf(session))?.requestId;
  }

  getLockedDraft(session: Session): Draft | undefined {
    return this.locked.get(keyOf(session));
  }

  settle(msg: Extract<ServerMessage, { type: 'ack' | 'error' }>): string | undefined {
    if (!msg.requestId) return;
    for (const [key, entry] of this.pending) {
      if (entry.requestId !== msg.requestId) continue;
      this.pending.delete(key);
      if (msg.type === 'error' && msg.code === 'codex_writer_locked' &&
          msg.provider === 'codex' && key === 'codex:' + msg.sessionId) {
        this.locked.set(key, entry.draft);
        return key;
      }
      return;
    }
  }

  dismiss(key: string) {
    this.locked.delete(key);
  }

  retry(session: Session, send: Send): boolean {
    const draft = this.locked.get(keyOf(session));
    return Boolean(draft && this.send(session, draft, send));
  }

  fork(session: Session, send: Send, resend = false): boolean {
    const draft = resend ? this.locked.get(keyOf(session)) : undefined;
    if (resend && !draft) return false;
    const sent = send({ type: 'session.fork', provider: session.provider, sessionId: session.id, ...draft });
    if (sent && resend) this.locked.delete(keyOf(session));
    return sent;
  }
}
