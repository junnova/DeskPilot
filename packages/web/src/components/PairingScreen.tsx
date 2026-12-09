import React, { useState } from 'react';
import { Laptop, Link2, ShieldCheck, Trash2, ArrowRight } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import type { SavedHost } from '../lib/wsClient';

interface PairingScreenProps {
  savedHosts: SavedHost[];
  initialUrl?: string;
  errorMessage?: string;
  onConnect: (baseUrl: string, token: string, name?: string) => void;
  onSelectSaved: (host: SavedHost) => void;
  onRemoveSaved: (id: string) => void;
}

export const PairingScreen: React.FC<PairingScreenProps> = ({
  savedHosts,
  initialUrl,
  errorMessage,
  onConnect,
  onSelectSaved,
  onRemoveSaved,
}) => {
  const { t, lang, setLocaleSetting } = useI18n();
  const [baseUrl, setBaseUrl] = useState(initialUrl || window.location.origin);
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const isInAppWebView = /Lark|Feishu|MicroMessenger/i.test(navigator.userAgent || '');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!baseUrl.trim() || !token.trim()) return;
    onConnect(baseUrl.trim(), token.trim(), name.trim() || undefined);
  };

  return (
    <div className="pairing-page">
      <div className="pairing-card">
        <div className="pairing-brand">
          <div className="brand-logo">
            <span>&gt;_</span>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1>DeskPilot</h1>
            <p>{t('Control your desktop AI agents from your phone', '随时通过手机文字或语音遥控桌面 AI Agent')}</p>
          </div>
          <button
            type="button"
            className="btn-secondary small"
            onClick={() => setLocaleSetting(lang === 'zh' ? 'en' : 'zh')}
            title={t('Switch language', '切换语言')}
            style={{ flexShrink: 0 }}
          >
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
        </div>

        {errorMessage && <div className="alert-error">{errorMessage}</div>}

        {isInAppWebView && (
          <div className="pairing-tip">
            <ShieldCheck size={16} />
            <span>
              {lang === 'zh' ? (
                <>
                  检测到应用内置浏览器（如飞书/微信）：在此配对一次即可长期记住，或点右上角 <strong>···</strong> 用系统浏览器打开以复用已有登录态。
                </>
              ) : (
                <>
                  In-app browser detected: pair once here to stay signed in, or tap <strong>···</strong> to open in your system browser.
                </>
              )}
            </span>
          </div>
        )}

        <div className="pairing-tip">
          <ShieldCheck size={16} />
          <span>
            {lang === 'zh' ? (
              <>
                推荐在电脑终端运行 <code>deskpilot --tunnel</code> 后，直接用手机相机扫描终端二维码一键连接。
              </>
            ) : (
              <>
                Run <code>deskpilot --tunnel</code> on your computer and scan the QR code with your phone camera to connect instantly.
              </>
            )}
          </span>
        </div>

        <form className="pairing-form" onSubmit={handleSubmit}>
          <label>
            <span>{t('Bridge URL (Tunnel, LAN, or Tailscale)', 'Bridge 地址（公网隧道、局域网或 Tailscale）')}</span>
            <div className="input-wrap">
              <Link2 size={16} />
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://192.168.1.10:3890"
                required
              />
            </div>
          </label>

          <label>
            <span>{t('Access Token', '访问令牌（Token）')}</span>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={t('Paste the access token shown in your terminal', '粘贴终端打印的访问令牌')}
              autoComplete="off"
              required
            />
          </label>

          <label>
            <span>{t('Host Nickname (Optional)', '主机备注名（可选）')}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('e.g. Work Desktop / MacBook Pro', '例如：公司台式机 / MacBook Pro')}
            />
          </label>

          <button type="submit" className="btn-primary btn-full">
            <span>{t('Connect', '立即连接')}</span>
            <ArrowRight size={16} />
          </button>
        </form>

        {savedHosts.length > 0 && (
          <div className="saved-hosts">
            <div className="section-label">{t('Saved Computers', '已保存的电脑')}</div>
            <div className="saved-host-list">
              {savedHosts.map((host) => (
                <div key={host.id} className="saved-host-row">
                  <button
                    type="button"
                    className="saved-host-btn"
                    onClick={() => onSelectSaved(host)}
                  >
                    <Laptop size={16} />
                    <div className="saved-host-meta">
                      <strong>{host.name}</strong>
                      <span>{host.baseUrl}</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    onClick={() => onRemoveSaved(host.id)}
                    aria-label={t('Remove host', '删除主机')}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
