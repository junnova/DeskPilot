import { useEffect, useState } from 'react';
import type { SessionPreview } from '@deskpilot/protocol';
import { useI18n } from '../lib/i18n';

export interface PreviewGrant {
  previewToken: string;
  sessionKey: string;
  expiresAt: number;
}

export async function redeemPreview(ticket: string): Promise<PreviewGrant> {
  const response = await fetch('/api/auth/redeem-ticket', {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const data = await response.json();
  if (!response.ok || !data.previewToken || !data.sessionKey || !Number.isFinite(data.expiresAt)) {
    throw new Error('Preview unavailable');
  }
  return data;
}

export function revokePreview(grant: PreviewGrant) {
  void fetch('/api/session-preview/close', {
    method: 'POST', credentials: 'omit', keepalive: true,
    headers: { Authorization: 'Bearer ' + grant.previewToken },
  }).catch(() => {});
}

export function TicketPreview({ grant, onPair }: { grant: PreviewGrant; onPair: () => void }) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<SessionPreview>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (expired) return;
    const controller = new AbortController();
    const expire = () => {
      controller.abort();
      setPreview(undefined);
      setExpired(true);
    };
    const timer = window.setTimeout(expire, Math.max(0, grant.expiresAt - Date.now()));
    setFailed(false);
    fetch('/api/session-preview', {
      credentials: 'omit', signal: controller.signal,
      headers: { Authorization: 'Bearer ' + grant.previewToken },
    }).then(async (res) => {
      if (res.status === 401) return expire();
      if (!res.ok) throw new Error('Unavailable');
      const data = await res.json();
      if (!controller.signal.aborted) setPreview(data);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [grant, refresh, expired]);

  return (
    <main className="pairing-page ticket-preview">
      <section className="pairing-card">
        <div className="pairing-brand">
          <div>
            <h1>{preview?.title || 'DeskPilot'}</h1>
            <p>{expired ? t('Preview expired', '预览已过期') :
              t('Read-only preview · Pair to reply or approve', '只读预览 · 配对后可回复和审批')}</p>
          </div>
        </div>
        {!expired && (
          <>
            {failed && <div role="alert">{t('Preview unavailable', '暂时无法获取预览')}</div>}
            {!failed && !preview && <span>{t('Loading…', '加载中…')}</span>}
            {preview?.messages.map((msg, index) => (
              <article key={index}>
                <strong>{msg.role === 'user' ? t('User', '用户') : t('Assistant', '助手')}</strong>
                <div>{msg.content}</div>
              </article>
            ))}
            <button className="btn-secondary" onClick={() => setRefresh((n) => n + 1)}>
              {t('Refresh preview', '刷新预览')}
            </button>
          </>
        )}
        <button className="btn-primary" onClick={() => { revokePreview(grant); onPair(); }}>
          {t('Go to pairing', '前往配对')}
        </button>
      </section>
    </main>
  );
}
