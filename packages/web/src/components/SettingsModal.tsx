import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  BellRing,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  EyeOff,
  Laptop,
  LogOut,
  Mic,
  Plus,
  QrCode,
  RefreshCw,
  Send,
  Shield,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ExternalPushChannel,
  NotificationPushConfig,
  ProviderId,
  ProviderStatus,
} from '@deskpilot/protocol';
import { tr, useI18n, type LocaleSetting, type UiLocale } from '../lib/i18n';
import {
  cleanupUploadsCache,
  fetchUploadsStats,
  formatFileSize,
  type UploadsCacheStats,
} from '../lib/media';
import {
  canUseBrowserNotifications,
  fetchExternalPushConfig,
  requestNotificationPermission,
  saveExternalPushConfig,
  sendTestExternalPush,
} from '../lib/notifications';
import type {
  FontScale,
  GroupMode,
  SessionLimit,
  ThemeMode,
  UserPreferences,
  VoiceLang,
} from '../lib/preferences';
import { normalizeBaseUrl, type ConnectionPhase, type SavedHost } from '../lib/wsClient';

interface PairInfo {
  hostName: string;
  pairUrl: string;
  wsUrl: string;
  ip: string;
  port: number;
  networkMode: string;
  tailscaleIp?: string;
  qrSvg: string;
}

interface SettingsModalProps {
  activeHost: SavedHost;
  hostName: string;
  savedHosts: SavedHost[];
  phase: ConnectionPhase;
  latencyMs: number | null;
  providers: ProviderStatus[];
  cloudAsrProvider: string;
  prefs: UserPreferences;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onReconnect: () => void;
  onReconnectProvider?: (provider: ProviderId, remoteHost?: string) => void;
  onSwitchHost: (host: SavedHost) => void;
  onAddNewHost: () => void;
  onClose: () => void;
  onDisconnect: () => void;
}

function formatNetworkMode(mode: string | undefined, lang: UiLocale): string {
  if (!mode) return tr('Direct', '直连', lang);
  const lower = mode.toLowerCase();
  if (lower === 'tunnel:named') return tr('Cloudflare Custom Domain', 'Cloudflare 固定域名', lang);
  if (lower === 'tunnel:pinggy') return tr('Encrypted Tunnel · Pinggy', '公网加密隧道 · Pinggy', lang);
  if (lower === 'tunnel:cloudflare') return tr('Encrypted Tunnel · Cloudflare', '公网加密隧道 · Cloudflare', lang);
  if (lower === 'tunnel:ngrok') return tr('Encrypted Tunnel · ngrok', '公网加密隧道 · ngrok', lang);
  if (lower === 'tailscale') return tr('Tailscale Private Network', 'Tailscale 私有网', lang);
  if (lower === 'lan') return tr('LAN Wi-Fi', '局域网 Wi-Fi', lang);
  if (lower === 'localhost') return tr('Localhost', '本机回环', lang);
  return mode.toUpperCase();
}

function maskPairUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.has('token')) {
      u.searchParams.set('token', '••••••••••••');
    }
    return decodeURIComponent(u.toString());
  } catch {
    return rawUrl.replace(/token=[^&]+/i, 'token=••••••••••••');
  }
}

const DEFAULT_PUSH_FORM: NotificationPushConfig = {
  enabled: false,
  channel: 'none',
  endpoint: '',
  authToken: '',
  chatId: '',
  onInteractionRequired: true,
  onTurnCompleted: true,
  onTurnFailed: true,
  onlyWhenDisconnected: false,
};

function getPushChannelMeta(
  lang: UiLocale,
): Record<
  ExternalPushChannel,
  { label: string; endpointLabel?: string; placeholder?: string; hint: string }
> {
  if (lang === 'zh') {
    return {
      none: {
        label: '关闭',
        hint: '配置 Bark / ntfy / 飞书 / Telegram / Webhook 后，手机锁屏或关掉浏览器也能收到审批与完成通知',
      },
      bark: {
        label: 'Bark (iOS)',
        endpointLabel: 'Bark 推送地址',
        placeholder: 'https://api.day.app/你的设备Key',
        hint: 'iOS 安装 Bark App 后复制推送 URL 粘贴即可，点击推送直达会话，审批提醒自动走时效性通知',
      },
      ntfy: {
        label: 'ntfy',
        endpointLabel: 'ntfy 主题地址',
        placeholder: 'https://ntfy.sh/你的私密主题名',
        hint: '支持 Android / iOS / 桌面端，请使用不易被猜到的随机主题名，可按需填写访问令牌',
      },
      feishu: {
        label: '飞书机器人',
        endpointLabel: '自定义机器人 Webhook',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
        hint: '在飞书群添加自定义机器人，复制 Webhook 地址粘贴即可（消息附带一键打开链接）',
      },
      telegram: {
        label: 'Telegram Bot',
        endpointLabel: '自定义 API 代理（可选）',
        placeholder: '留空默认 https://api.telegram.org',
        hint: '填写 BotFather 颁发的 Bot Token 和目标 Chat ID，推送附带直达会话按钮',
      },
      webhook: {
        label: '通用 Webhook',
        endpointLabel: 'Webhook URL',
        placeholder: 'https://your-server.example.com/hook',
        hint: '将以 POST JSON 发送 { event, kind, title, body, provider, sessionId, url }',
      },
    };
  }
  return {
    none: {
      label: 'Off',
      hint: 'Configure ntfy, Telegram, Bark, Feishu, or Webhook to receive approval & completion alerts even while locked.',
    },
    ntfy: {
      label: 'ntfy',
      endpointLabel: 'ntfy Topic URL',
      placeholder: 'https://ntfy.sh/your-secret-topic',
      hint: 'Works on Android, iOS, and desktop. Use a hard-to-guess topic name and optional auth token.',
    },
    telegram: {
      label: 'Telegram Bot',
      endpointLabel: 'Custom API Proxy (Optional)',
      placeholder: 'Defaults to https://api.telegram.org',
      hint: 'Enter your BotFather token and target Chat ID. Alerts include a one-tap button to jump into the session.',
    },
    bark: {
      label: 'Bark (iOS)',
      endpointLabel: 'Bark Push URL',
      placeholder: 'https://api.day.app/your-device-key',
      hint: 'Install Bark on iOS and paste your push URL. Approval alerts use time-sensitive priority.',
    },
    feishu: {
      label: 'Feishu / Lark',
      endpointLabel: 'Custom Bot Webhook URL',
      placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
      hint: 'Add a custom bot to a Feishu/Lark group and paste its webhook URL (includes a direct session link).',
    },
    webhook: {
      label: 'Webhook',
      endpointLabel: 'Webhook URL',
      placeholder: 'https://your-server.example.com/hook',
      hint: 'Sends POST JSON with { event, kind, title, body, provider, sessionId, url }.',
    },
  };
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  activeHost,
  hostName,
  savedHosts,
  phase,
  latencyMs,
  providers,
  cloudAsrProvider,
  prefs,
  onUpdatePrefs,
  onReconnect,
  onReconnectProvider,
  onSwitchHost,
  onAddNewHost,
  onClose,
  onDisconnect,
}) => {
  const { t, lang } = useI18n();
  const pushChannelMeta = getPushChannelMeta(lang);
  const [pairInfo, setPairInfo] = useState<PairInfo | null>(null);
  const [qrExpanded, setQrExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notifPerm, setNotifPerm] = useState<string>(
    canUseBrowserNotifications() ? Notification.permission : 'unsupported',
  );
  const [pushExpanded, setPushExpanded] = useState(false);
  const [pushConfig, setPushConfig] = useState<NotificationPushConfig>(DEFAULT_PUSH_FORM);
  const [pushSaving, setPushSaving] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [uploadsStats, setUploadsStats] = useState<UploadsCacheStats | null>(null);
  const [cleaningUploads, setCleaningUploads] = useState(false);
  const [uploadsFeedback, setUploadsFeedback] = useState<string | null>(null);
  const [reconnectingSshKey, setReconnectingSshKey] = useState<string | null>(null);

  const handleReconnectSsh = (provider: ProviderId, remoteHost: string) => {
    if (!onReconnectProvider) return;
    const key = `${provider}:${remoteHost}`;
    setReconnectingSshKey(key);
    onReconnectProvider(provider, remoteHost);
    window.setTimeout(() => {
      setReconnectingSshKey((cur) => (cur === key ? null : cur));
    }, 3000);
  };

  useEffect(() => {
    let active = true;
    fetch(`${normalizeBaseUrl(activeHost.baseUrl)}/api/pair-info`, {
      headers: { Authorization: `Bearer ${activeHost.token}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PairInfo | null) => {
        if (active && data) setPairInfo(data);
      })
      .catch(() => {});

    fetchExternalPushConfig(activeHost.baseUrl, activeHost.token)
      .then((cfg) => {
        if (active && cfg) {
          setPushConfig(cfg);
          if (cfg.enabled) setPushExpanded(true);
        }
      })
      .catch(() => {});

    fetchUploadsStats(activeHost.baseUrl, activeHost.token)
      .then((stats) => {
        if (active && stats) setUploadsStats(stats);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [activeHost.baseUrl, activeHost.token]);

  const handleCleanupUploads = async (maxAgeDays: number) => {
    setCleaningUploads(true);
    setUploadsFeedback(null);
    try {
      const res = await cleanupUploadsCache(activeHost.baseUrl, activeHost.token, maxAgeDays);
      setUploadsStats((prev) => ({
        fileCount: res.remainingFiles,
        totalBytes: res.remainingBytes,
        retentionDays: prev?.retentionDays ?? 14,
      }));
      setUploadsFeedback(
        res.deletedFiles > 0
          ? t(
              `Cleaned ${res.deletedFiles} files, freed ${formatFileSize(res.freedBytes) || '0 B'}`,
              `已清理 ${res.deletedFiles} 个附件，释放 ${formatFileSize(res.freedBytes) || '0 B'}`,
            )
          : t('No cached attachments to clean', '没有需要清理的附件'),
      );
    } catch (err) {
      setUploadsFeedback(err instanceof Error ? err.message : t('Cleanup failed', '清理失败'));
    } finally {
      setCleaningUploads(false);
    }
  };

  const handleSavePush = async () => {
    setPushSaving(true);
    setPushFeedback(null);
    try {
      const payload: NotificationPushConfig = {
        ...pushConfig,
        enabled: pushConfig.channel !== 'none',
      };
      const saved = await saveExternalPushConfig(activeHost.baseUrl, activeHost.token, payload);
      setPushConfig(saved);
      setPushFeedback({
        kind: 'ok',
        text: saved.enabled
          ? t('Off-screen push settings saved', '离屏推送配置已保存并生效')
          : t('External push alerts disabled', '已关闭外部离屏推送'),
      });
    } catch (err) {
      setPushFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : t('Failed to save', '保存失败'),
      });
    } finally {
      setPushSaving(false);
    }
  };

  const handleTestPush = async () => {
    setPushTesting(true);
    setPushFeedback(null);
    try {
      await sendTestExternalPush(activeHost.baseUrl, activeHost.token, {
        ...pushConfig,
        enabled: true,
      });
      setPushFeedback({
        kind: 'ok',
        text: t('Test push sent — check your phone notifications', '测试推送已发出，请留意手机通知'),
      });
    } catch (err) {
      setPushFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : t('Test push failed', '测试推送失败'),
      });
    } finally {
      setPushTesting(false);
    }
  };

  const handleEnableNotif = async () => {
    const res = await requestNotificationPermission();
    setNotifPerm(res);
  };

  const handleCopyUrl = async () => {
    if (!pairInfo?.pairUrl) return;
    try {
      await navigator.clipboard.writeText(pairInfo.pairUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const otherHosts = savedHosts.filter((h) => h.id !== activeHost.id);

  return (
    <div className="modal-backdrop settings-backdrop" onClick={onClose}>
      <div className="settings-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" aria-hidden="true" />

        <div className="settings-sticky-header">
          <h3>
            <Sliders size={17} /> {t('Settings & Connection', '设置与连接')}
          </h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('Close settings', '关闭设置')}>
            <X size={18} />
          </button>
        </div>

        <div className="settings-scroll">
          {/* 1. Connection Overview Card */}
          <div className="conn-overview-card">
            <div className="conn-overview-top">
              <div className="conn-overview-title">
                <span className={`conn-dot ${phase}`} />
                <div>
                  <strong>{hostName || activeHost.name}</strong>
                  <span>{formatNetworkMode(pairInfo?.networkMode, lang)}</span>
                </div>
              </div>
              <button
                type="button"
                className="btn-reconnect"
                onClick={onReconnect}
                title={t('Reconnect WebSocket now', '立即重新建立 WebSocket 连接')}
              >
                <RefreshCw size={13} className={phase === 'connecting' ? 'spin' : ''} />
                <span>{t('Reconnect', '重连')}</span>
              </button>
            </div>
            <div className="conn-overview-metrics">
              <span className="metric-pill">
                <Activity size={12} />
                {phase === 'connected'
                  ? latencyMs !== null
                    ? t(`Latency ${latencyMs} ms`, `延迟 ${latencyMs} ms`)
                    : t('Connected', '已连接')
                  : phase === 'connecting'
                    ? t('Reconnecting...', '重连中...')
                    : t('Disconnected', '未连接')}
              </span>
              <span className="metric-pill muted">{activeHost.baseUrl.replace(/^https?:\/\//, '')}</span>
            </div>
          </div>

          {/* 2. Multi-Host Quick Switcher */}
          <div className="settings-group">
            <div className="settings-group-title">
              <Laptop size={13} /> {t('Saved Computers', '已保存的电脑')}
            </div>
            <div className="settings-card">
              <div className="host-switch-row current">
                <div className="host-switch-meta">
                  <strong>{hostName || activeHost.name}</strong>
                  <span>{activeHost.baseUrl}</span>
                </div>
                <span className="status-chip status-online">{t('Current', '当前')}</span>
              </div>
              {otherHosts.map((host) => (
                <button
                  key={host.id}
                  type="button"
                  className="host-switch-row clickable"
                  onClick={() => {
                    onSwitchHost(host);
                    onClose();
                  }}
                >
                  <div className="host-switch-meta">
                    <strong>{host.name}</strong>
                    <span>{host.baseUrl}</span>
                  </div>
                  <span className="switch-hint">{t('Switch', '切换')}</span>
                </button>
              ))}
              <button type="button" className="host-add-row" onClick={onAddNewHost}>
                <Plus size={14} />
                <span>{t('Connect another computer', '连接另一台电脑')}</span>
              </button>
            </div>
          </div>

          {/* 3. Voice & Notifications */}
          <div className="settings-group">
            <div className="settings-group-title">
              <Mic size={13} /> {t('Voice & Notifications', '语音与提醒')}
            </div>
            <div className="settings-card">
              {cloudAsrProvider !== 'none' ? (
                <>
                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>{t('Auto-send voice', '说完自动发送')}</strong>
                      <span>
                        {t(
                          'Send immediately after recording; turn off to review in the input box first',
                          '开启后语音结束直接发给电脑；关闭则先填入输入框',
                        )}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.voiceMode === 'direct'}
                      className={`toggle-switch ${prefs.voiceMode === 'direct' ? 'on' : ''}`}
                      onClick={() =>
                        onUpdatePrefs({
                          voiceMode: prefs.voiceMode === 'direct' ? 'preview' : 'direct',
                        })
                      }
                    >
                      <span />
                    </button>
                  </div>

                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>{t('Voice commands', '口令控制')}</strong>
                      <span>
                        {t(
                          'Execute commands like "stop task / new session / switch to..." directly',
                          '语音说“停止任务 / 新建会话 / 切换到xxx”直接执行动作',
                        )}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.voiceCommandRouting}
                      className={`toggle-switch ${prefs.voiceCommandRouting ? 'on' : ''}`}
                      onClick={() =>
                        onUpdatePrefs({ voiceCommandRouting: !prefs.voiceCommandRouting })
                      }
                    >
                      <span />
                    </button>
                  </div>

                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>{t('Recognition language', '语音识别语言')}</strong>
                      <span>
                        {t(`Engine: Cloud ASR (${cloudAsrProvider})`, `引擎：云端转写 (${cloudAsrProvider})`)}
                      </span>
                    </div>
                    <div className="seg-control">
                      {(
                        [
                          ['zh-CN', '中文'],
                          ['en-US', 'EN'],
                        ] as Array<[VoiceLang, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={prefs.voiceLang === val ? 'active' : ''}
                          onClick={() => onUpdatePrefs({ voiceLang: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <div className="pref-row">
                  <div className="pref-copy">
                    <strong>{t('Voice Input', '语音输入')}</strong>
                    <span>
                      {t(
                        'Use your phone keyboard dictation key directly. Set OPENAI_API_KEY or GEMINI_API_KEY on your computer to unlock in-app recording.',
                        '推荐直接使用手机键盘自带语音键；如需应用内直录，可在电脑端配置 OPENAI_API_KEY 或 GEMINI_API_KEY 自动解锁',
                      )}
                    </span>
                  </div>
                  <span className="status-chip status-idle">{t('Keyboard', '键盘语音')}</span>
                </div>
              )}

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Browser notifications', '后台任务/审批系统通知')}</strong>
                  <span>
                    {notifPerm === 'granted'
                      ? t('Enabled — alerts when a task finishes or needs approval', '已开启，任务完成或需要审批时第一时间通知')
                      : notifPerm === 'denied'
                        ? t('Blocked by browser — allow notifications in site or OS settings', '已被浏览器禁止，请在浏览器地址栏或系统设置中手动允许')
                        : notifPerm === 'unsupported'
                          ? t('Unsupported in this browser (in-app banners still work)', '当前浏览器不支持系统通知（页内横幅提醒仍正常）')
                          : t('Receive background alerts for approvals and completed tasks', '开启后切到后台也能及时收到审批提醒')}
                  </span>
                </div>
                {notifPerm === 'default' ? (
                  <button type="button" className="btn-secondary small" onClick={handleEnableNotif}>
                    <Bell size={13} /> {t('Enable', '开启')}
                  </button>
                ) : (
                  <span
                    className={`status-chip ${
                      notifPerm === 'granted' ? 'status-online' : 'status-idle'
                    }`}
                  >
                    {notifPerm === 'granted'
                      ? t('On', '已开启')
                      : notifPerm === 'denied'
                        ? t('Blocked', '已禁止')
                        : t('In-app', '仅页内')}
                  </span>
                )}
              </div>

              <div className="push-accordion">
                <button
                  type="button"
                  className="qr-accordion-head push-accordion-head"
                  onClick={() => setPushExpanded((v) => !v)}
                >
                  <div className="qr-accordion-title">
                    <BellRing size={15} />
                    <div>
                      <strong>{t('Off-Screen Push Alerts', '离屏推送提醒（锁屏可达）')}</strong>
                      <span>
                        {pushConfig.enabled && pushConfig.channel !== 'none'
                          ? t(
                              `Active: ${pushChannelMeta[pushConfig.channel].label}`,
                              `已启用：${pushChannelMeta[pushConfig.channel].label}`,
                            )
                          : t(
                              'ntfy / Telegram / Bark / Feishu / Webhook',
                              'Bark / ntfy / 飞书 / Telegram / Webhook',
                            )}
                      </span>
                    </div>
                  </div>
                  {pushExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                </button>

                {pushExpanded && (
                  <div className="push-config-body">
                    <div className="push-channel-pills" role="radiogroup" aria-label={t('Push channel', '推送渠道')}>
                      {(Object.keys(pushChannelMeta) as ExternalPushChannel[]).map((ch) => (
                        <button
                          key={ch}
                          type="button"
                          role="radio"
                          aria-checked={pushConfig.channel === ch}
                          className={`push-channel-pill ${pushConfig.channel === ch ? 'active' : ''}`}
                          onClick={() => {
                            setPushFeedback(null);
                            setPushConfig((prev) => ({
                              ...prev,
                              channel: ch,
                              enabled: ch !== 'none',
                            }));
                          }}
                        >
                          {pushChannelMeta[ch].label}
                        </button>
                      ))}
                    </div>

                    <p className="push-channel-hint">{pushChannelMeta[pushConfig.channel].hint}</p>

                    {pushConfig.channel !== 'none' && (
                      <>
                        {pushConfig.channel === 'telegram' && (
                          <div className="push-field-grid">
                            <label className="push-field">
                              <span>Bot Token</span>
                              <input
                                type="password"
                                value={pushConfig.authToken || ''}
                                onChange={(e) =>
                                  setPushConfig((prev) => ({ ...prev, authToken: e.target.value }))
                                }
                                placeholder="123456:ABC-DEF..."
                                autoComplete="off"
                              />
                            </label>
                            <label className="push-field">
                              <span>Chat ID</span>
                              <input
                                type="text"
                                value={pushConfig.chatId || ''}
                                onChange={(e) =>
                                  setPushConfig((prev) => ({ ...prev, chatId: e.target.value }))
                                }
                                placeholder={t('e.g. 987654321', '例如 987654321')}
                              />
                            </label>
                          </div>
                        )}

                        <label className="push-field">
                          <span>{pushChannelMeta[pushConfig.channel].endpointLabel}</span>
                          <input
                            type="url"
                            value={pushConfig.endpoint}
                            onChange={(e) =>
                              setPushConfig((prev) => ({ ...prev, endpoint: e.target.value }))
                            }
                            placeholder={pushChannelMeta[pushConfig.channel].placeholder}
                          />
                        </label>

                        {(pushConfig.channel === 'ntfy' || pushConfig.channel === 'webhook') && (
                          <label className="push-field">
                            <span>{t('Auth Token / Authorization (Optional)', '访问令牌 / Authorization（可选）')}</span>
                            <input
                              type="password"
                              value={pushConfig.authToken || ''}
                              onChange={(e) =>
                                setPushConfig((prev) => ({ ...prev, authToken: e.target.value }))
                              }
                              placeholder={t('Leave blank for no auth header', '留空则不带认证头')}
                              autoComplete="off"
                            />
                          </label>
                        )}

                        <div className="push-toggles">
                          <label className="push-check">
                            <input
                              type="checkbox"
                              checked={pushConfig.onInteractionRequired}
                              onChange={(e) =>
                                setPushConfig((prev) => ({
                                  ...prev,
                                  onInteractionRequired: e.target.checked,
                                }))
                              }
                            />
                            <span>{t('Alert on approval / input required', '等待审批 / 提问时提醒')}</span>
                          </label>
                          <label className="push-check">
                            <input
                              type="checkbox"
                              checked={pushConfig.onTurnCompleted}
                              onChange={(e) =>
                                setPushConfig((prev) => ({
                                  ...prev,
                                  onTurnCompleted: e.target.checked,
                                }))
                              }
                            />
                            <span>{t('Alert when task completes', '任务完成时提醒')}</span>
                          </label>
                          <label className="push-check">
                            <input
                              type="checkbox"
                              checked={pushConfig.onTurnFailed}
                              onChange={(e) =>
                                setPushConfig((prev) => ({
                                  ...prev,
                                  onTurnFailed: e.target.checked,
                                }))
                              }
                            />
                            <span>{t('Alert on task error', '任务出错时提醒')}</span>
                          </label>
                          <label className="push-check">
                            <input
                              type="checkbox"
                              checked={pushConfig.onlyWhenDisconnected}
                              onChange={(e) =>
                                setPushConfig((prev) => ({
                                  ...prev,
                                  onlyWhenDisconnected: e.target.checked,
                                }))
                              }
                            />
                            <span>{t('Only push when phone is disconnected', '仅手机未连接时推送')}</span>
                          </label>
                        </div>
                      </>
                    )}

                    {pushFeedback && (
                      <div className={`push-feedback ${pushFeedback.kind}`}>
                        {pushFeedback.text}
                      </div>
                    )}

                    <div className="push-actions">
                      <button
                        type="button"
                        className="btn-primary small"
                        onClick={() => void handleSavePush()}
                        disabled={pushSaving}
                      >
                        {pushSaving ? t('Saving...', '保存中...') : t('Save', '保存配置')}
                      </button>
                      {pushConfig.channel !== 'none' && (
                        <button
                          type="button"
                          className="btn-secondary small"
                          onClick={() => void handleTestPush()}
                          disabled={pushTesting}
                        >
                          <Send size={13} />
                          <span>{pushTesting ? t('Sending...', '发送中...') : t('Send Test', '测试推送')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 4. Display & Sessions */}
          <div className="settings-group">
            <div className="settings-group-title">{t('Appearance, Display & Sessions', '外观、显示与会话')}</div>
            <div className="settings-card">
              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Language', '界面语言')}</strong>
                  <span>{t('Follow browser language or switch manually', '默认跟随浏览器语言，可随时手动切换')}</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['auto', t('Auto', '自动')],
                      ['en', 'EN'],
                      ['zh', '中文'],
                    ] as Array<[LocaleSetting, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.locale === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ locale: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Theme', '外观主题')}</strong>
                  <span>{t('Graphite Dark / Outdoor Light, or follow OS', '深色石墨黑 / 户外清晰浅色，支持跟随系统自动切换')}</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['system', t('Auto', '自动')],
                      ['dark', t('Dark', '深色')],
                      ['light', t('Light', '浅色')],
                    ] as Array<[ThemeMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.theme === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ theme: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Session List View', '会话列表视图')}</strong>
                  <span>{t('Group by project folder or sort by recent activity', '按项目文件夹归类，或按最近活跃时间平铺')}</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['project', t('Project', '按项目')],
                      ['recent', t('Recent', '按时间')],
                    ] as Array<[GroupMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.groupMode === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ groupMode: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Session Sync Limit', '拉取会话数量')}</strong>
                  <span>{t('Maximum historical sessions loaded per sync', '调整单次同步的历史会话上限')}</span>
                </div>
                <div className="seg-control">
                  {([50, 150, 300] as SessionLimit[]).map((num) => (
                    <button
                      key={num}
                      type="button"
                      className={prefs.sessionLimit === num ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ sessionLimit: num })}
                    >
                      {num}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Chat Font Size', '聊天字号')}</strong>
                  <span>{t('Comfortable reading for long replies and code', '适配手机阅读长回复与代码块')}</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['compact', t('Small', '紧凑')],
                      ['normal', t('Normal', '标准')],
                      ['large', t('Large', '偏大')],
                    ] as Array<[FontScale, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.fontScale === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ fontScale: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>{t('Auto-expand steps', '默认展开执行步骤')}</strong>
                  <span>{t('Collapse thinking and tool calls into one line when off', '关闭时将思考与工具调用折叠为单行摘要')}</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.autoExpandSteps}
                  className={`toggle-switch ${prefs.autoExpandSteps ? 'on' : ''}`}
                  onClick={() => onUpdatePrefs({ autoExpandSteps: !prefs.autoExpandSteps })}
                >
                  <span />
                </button>
              </div>

              {uploadsStats && (
                <div className="pref-row">
                  <div className="pref-copy">
                    <strong>{t('Uploaded Attachments Cache', '上传附件缓存')}</strong>
                    <span>
                      {uploadsStats.fileCount > 0
                        ? t(
                            `${uploadsStats.fileCount} files · ${formatFileSize(uploadsStats.totalBytes) || '0 B'} (auto-pruned after ${uploadsStats.retentionDays}d)`,
                            `共 ${uploadsStats.fileCount} 个文件 · ${formatFileSize(uploadsStats.totalBytes) || '0 B'}（启动自动清理 ${uploadsStats.retentionDays} 天前文件）`,
                          )
                        : t(
                            `No cached files (auto-pruned after ${uploadsStats.retentionDays}d)`,
                            `当前无缓存附件（启动自动清理 ${uploadsStats.retentionDays} 天前文件）`,
                          )}
                      {uploadsFeedback ? ` · ${uploadsFeedback}` : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary small"
                    disabled={cleaningUploads || uploadsStats.fileCount === 0}
                    onClick={() => void handleCleanupUploads(0)}
                    title={t('Clear local upload cache in ~/.deskpilot/uploads/', '清空 ~/.deskpilot/uploads/ 中的本地上传缓存')}
                  >
                    <Trash2 size={13} />
                    <span>{cleaningUploads ? t('Clearing...', '清理中...') : t('Clear', '清空')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 5. Local Agent Adapters */}
          <div className="settings-group">
            <div className="settings-group-title">{t('Connected Local Agents', '本机已接入 Agent')}</div>
            <div className="settings-card">
              {providers.map((p) => (
                <div key={p.id} className="provider-status-block">
                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>{p.displayName}</strong>
                      <span>
                        {p.available
                          ? p.version || t('Ready', '已就绪')
                          : p.reason || t('Not installed', '未安装')}
                      </span>
                    </div>
                    <span
                      className={`status-chip ${
                        p.available && p.connected
                          ? 'status-online'
                          : p.available
                            ? 'status-running'
                            : 'status-error'
                      }`}
                    >
                      {p.available
                        ? p.connected
                          ? t('Online', '在线')
                          : t('Ready', '就绪')
                        : t('N/A', '未安装')}
                    </span>
                  </div>
                  {p.sshHosts && p.sshHosts.length > 0 && (
                    <div className="provider-ssh-list">
                      {p.sshHosts.map((host) => {
                        const sshKey = `${p.id}:${host.alias}`;
                        const busy = reconnectingSshKey === sshKey;
                        return (
                          <div key={host.alias} className="provider-ssh-row">
                            <div className="provider-ssh-info">
                              <span
                                className={`ssh-status-dot ${host.connected ? 'online' : 'offline'}`}
                              />
                              <span className="provider-ssh-name">
                                SSH · {host.displayName}
                              </span>
                              {host.connected && host.writable === false && (
                                <span className="provider-ssh-note">
                                  {t('Read-only', '只读')}
                                </span>
                              )}
                              {!host.connected && host.reason && (
                                <span className="provider-ssh-note" title={host.reason}>
                                  {host.reason}
                                </span>
                              )}
                            </div>
                            {onReconnectProvider && (
                              <button
                                type="button"
                                className="ssh-reconnect-btn"
                                disabled={busy}
                                onClick={() => handleReconnectSsh(p.id, host.alias)}
                                title={t('Reconnect SSH host', '重连该 SSH 主机')}
                              >
                                <RefreshCw size={11} className={busy ? 'spin' : ''} />
                                <span>{busy ? t('Connecting...', '重连中...') : t('Reconnect', '重连')}</span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* 6. Privacy-First Collapsible Pairing QR */}
          {pairInfo && (
            <div className="settings-group">
              <div className="settings-card">
                <button
                  type="button"
                  className="qr-accordion-head"
                  onClick={() => setQrExpanded((v) => !v)}
                >
                  <div className="qr-accordion-title">
                    <QrCode size={16} />
                    <div>
                      <strong>{t('Pair Another Phone / View QR', '添加其他手机 / 查看配对码')}</strong>
                      <span>{t('Collapsed for privacy — contains your access token', '默认防窥折叠，包含本机访问令牌')}</span>
                    </div>
                  </div>
                  {qrExpanded ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                </button>

                {qrExpanded && (
                  <div className="qr-accordion-body">
                    <div className="qr-privacy-warn">
                      <Shield size={13} />
                      <span>
                        {t(
                          'Never share this QR code or link — the token grants execution access on your computer',
                          '请勿公开截图或转发二维码，令牌等同本机执行权限',
                        )}
                      </span>
                    </div>
                    <div className="qr-box clean">
                      <div
                        className="qr-svg"
                        dangerouslySetInnerHTML={{ __html: pairInfo.qrSvg }}
                      />
                      <div className="qr-meta">
                        <div className="masked-url">
                          <EyeOff size={12} />
                          <code>{maskPairUrl(pairInfo.pairUrl)}</code>
                        </div>
                        <button type="button" className="btn-secondary" onClick={handleCopyUrl}>
                          {copied ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copied ? t('Link Copied', '已复制完整链接') : t('Copy Pairing Link', '复制完整配对链接')}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 7. Disconnect Footer */}
          <div className="settings-footer">
            <button type="button" className="btn-decline btn-full" onClick={onDisconnect}>
              <LogOut size={15} /> {t('Disconnect', '退出当前连接')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
