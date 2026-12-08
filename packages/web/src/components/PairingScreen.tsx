import React, { useState } from 'react';
import { Laptop, Link2, ShieldCheck, Trash2, ArrowRight } from 'lucide-react';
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
          <div>
            <h1>DeskPilot</h1>
            <p>随时通过手机文字或语音遥控桌面 AI Agent</p>
          </div>
        </div>

        {errorMessage && <div className="alert-error">{errorMessage}</div>}

        {isInAppWebView && (
          <div className="pairing-tip">
            <ShieldCheck size={16} />
            <span>
              检测到应用内置浏览器（如飞书/微信）：在此配对一次即可长期记住，或点右上角 <strong>···</strong> 用系统浏览器打开以复用已有登录态。
            </span>
          </div>
        )}

        <div className="pairing-tip">
          <ShieldCheck size={16} />
          <span>
            推荐在电脑终端运行 <code>deskpilot start</code> 后，直接用手机相机扫描终端二维码一键连接。
          </span>
        </div>

        <form className="pairing-form" onSubmit={handleSubmit}>
          <label>
            <span>Bridge 地址（局域网或 Tailscale IP）</span>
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
            <span>访问令牌（Token）</span>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="粘贴终端打印的访问令牌"
              autoComplete="off"
              required
            />
          </label>

          <label>
            <span>主机备注名（可选）</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：公司台式机 / MacBook Pro"
            />
          </label>

          <button type="submit" className="btn-primary btn-full">
            <span>立即连接</span>
            <ArrowRight size={16} />
          </button>
        </form>

        {savedHosts.length > 0 && (
          <div className="saved-hosts">
            <div className="section-label">已保存的电脑</div>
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
                    aria-label="删除主机"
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
