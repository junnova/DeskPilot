import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileDiff,
  FileText,
  Folder,
  Gauge,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ChatMessage,
  ClaudePermissionMode,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderStatus,
  SessionSummary,
  ToolFileChange,
} from '@deskpilot/protocol';
import { useI18n } from '../lib/i18n';
import { MarkdownContent } from '../lib/markdown';
import {
  buildMediaPreviewUrl,
  fetchTextFilePreview,
  formatFileSize,
  isPreviewableTextFile,
  type TextFilePreviewResponse,
} from '../lib/media';
import type { UserPreferences } from '../lib/preferences';
import { ApprovalCard } from './ApprovalCard';
import { DiffView, summarizeDiff } from './DiffView';
import { GitChangesDrawer } from './GitChangesDrawer';
import { formatEffortLabel, formatModelMeta, providerBadgeLabel } from './SessionList';
import { VoiceComposer } from './VoiceComposer';

interface ChatViewProps {
  baseUrl: string;
  token: string;
  session: SessionSummary;
  providerStatus?: ProviderStatus;
  messages: ChatMessage[];
  pendingInteractions: InteractionRequest[];
  loadingHistory: boolean;
  refreshingHistory?: boolean;
  writerLocked?: boolean;
  forking?: boolean;
  cloudAsrAvailable: boolean;
  prefs: UserPreferences;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onBack: () => void;
  onRefreshHistory?: () => void;
  onRetryLocked?: () => void;
  onForkSession?: (resend?: boolean) => void;
  onDismissLock?: () => void;
  onSendText: (
    text: string,
    fromVoice: boolean,
    enableCommandRouting: boolean,
    attachments?: MessageAttachment[],
  ) => Promise<boolean> | boolean;
  restoredDraft?: { sessionId: string; text: string; nonce: number } | null;
  onConsumeRestoredDraft?: (nonce: number) => void;
  onCancelTurn: () => void;
  onReplyInteraction: (reply: InteractionReply) => void;
  onUpdateSessionSettings?: (settings: {
    model?: string;
    reasoningEffort?: string;
    permissionMode?: ClaudePermissionMode;
  }) => void;
  onOverlayOpenChange?: (open: boolean) => void;
  closeOverlayRef?: React.MutableRefObject<(() => void) | null>;
}

type RenderEntry =
  | { kind: 'message'; message: ChatMessage }
  | { kind: 'steps'; id: string; steps: ChatMessage[] };

const ToolFileRow: React.FC<{ file: ToolFileChange }> = ({ file }) => {
  const hasDiff = Boolean(file.diff && file.diff.trim());
  const [open, setOpen] = useState(false);
  const stats = hasDiff ? summarizeDiff(file.diff) : null;

  return (
    <li className="tool-file-li">
      {hasDiff ? (
        <button
          type="button"
          className="tool-file-row clickable"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className={`file-kind kind-${(file.kind || 'edit').toLowerCase()}`}>
            {file.kind || 'edit'}
          </span>
          <code className="tool-file-path" title={file.path}>
            {file.path}
          </code>
          {stats && (stats.additions > 0 || stats.deletions > 0) && (
            <span className="diff-stat-pair">
              {stats.additions > 0 && <span className="diff-stat-add">+{stats.additions}</span>}
              {stats.deletions > 0 && <span className="diff-stat-del">-{stats.deletions}</span>}
            </span>
          )}
        </button>
      ) : (
        <div className="tool-file-row">
          <span className={`file-kind kind-${(file.kind || 'edit').toLowerCase()}`}>
            {file.kind || 'edit'}
          </span>
          <code className="tool-file-path" title={file.path}>
            {file.path}
          </code>
        </div>
      )}
      {open && file.diff && <DiffView diff={file.diff} compact />}
    </li>
  );
};

const SingleStepItem: React.FC<{ message: ChatMessage }> = React.memo(({ message }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(message.tool?.status === 'running');

  if (message.role === 'reasoning') {
    return (
      <div className="step-item reasoning-item">
        <button type="button" className="collapse-head" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Brain size={13} />
          <span className="tool-title">
            {t('Thinking', '思考过程')}
            {message.streaming ? t(' (thinking...)', '（思考中...）') : ''}
          </span>
        </button>
        {open && <div className="collapse-body">{message.content}</div>}
      </div>
    );
  }

  const tool = message.tool;
  const outputText = tool?.output || message.content;
  const truncatedOutput =
    outputText && outputText.length > 4000
      ? `${outputText.slice(0, 4000)}\n\n${t('...(output truncated to first 4000 characters)', '...（输出较长，已截断显示前 4000 字符）')}`
      : outputText;

  return (
    <div className={`step-item tool-${tool?.status || 'completed'}`}>
      <button type="button" className="collapse-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {tool?.command ? <Terminal size={13} /> : <Wrench size={13} />}
        <span className="tool-title">
          {tool?.name || t('Tool call', '工具调用')}
          {tool?.command ? `: ${tool.command}` : ''}
        </span>
        <span className={`tool-badge ${tool?.status || 'completed'}`}>
          {tool?.status === 'running'
            ? t('Running', '执行中')
            : tool?.status === 'failed'
              ? t('Failed', '失败')
              : tool?.status === 'declined'
                ? t('Declined', '已拒绝')
                : t('Done', '完成')}
        </span>
      </button>
      {open && (
        <div className="collapse-body">
          {tool?.cwd && (
            <div className="tool-meta">
              {t('Directory:', '目录：')} {tool.cwd}
            </div>
          )}
          {tool?.input && (
            <pre className="tool-pre">
              <code>{tool.input}</code>
            </pre>
          )}
          {tool?.files && tool.files.length > 0 && (
            <ul className="tool-files">
              {tool.files.map((f, i) => (
                <ToolFileRow key={`${f.path}-${i}`} file={f} />
              ))}
            </ul>
          )}
          {truncatedOutput && (
            <pre className="tool-pre">
              <code>{truncatedOutput}</code>
            </pre>
          )}
        </div>
      )}
    </div>
  );
});

const StepGroupCard: React.FC<{ steps: ChatMessage[]; defaultExpanded: boolean }> = React.memo(
  ({ steps, defaultExpanded }) => {
    const { t, lang } = useI18n();
    const hasRunning = steps.some((s) => s.streaming || s.tool?.status === 'running');
    const [open, setOpen] = useState(hasRunning || defaultExpanded);

    useEffect(() => {
      if (hasRunning) setOpen(true);
    }, [hasRunning]);

    useEffect(() => {
      if (!hasRunning) setOpen(defaultExpanded);
    }, [defaultExpanded, hasRunning]);

    const toolCount = steps.filter((s) => s.role === 'tool').length;
    const thinkCount = steps.filter((s) => s.role === 'reasoning').length;

    const summaryParts: string[] = [];
    if (thinkCount > 0) {
      summaryParts.push(
        lang === 'zh'
          ? `${thinkCount} 段思考`
          : `${thinkCount} ${thinkCount === 1 ? 'thought' : 'thoughts'}`,
      );
    }
    if (toolCount > 0) {
      summaryParts.push(
        lang === 'zh'
          ? `${toolCount} 次工具调用`
          : `${toolCount} ${toolCount === 1 ? 'tool call' : 'tool calls'}`,
      );
    }

    return (
      <div className={`step-group-card ${hasRunning ? 'running' : ''}`}>
        <button type="button" className="step-group-head" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Layers size={14} />
          <span className="step-group-label">
            {hasRunning ? t('Running steps', '正在执行步骤') : t('Steps', '执行过程')} ·{' '}
            {summaryParts.join(' / ') ||
              (lang === 'zh'
                ? `${steps.length} 步`
                : `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`)}
          </span>
        </button>
        {open && (
          <div className="step-group-list">
            {steps.map((step) => (
              <SingleStepItem key={step.id} message={step} />
            ))}
          </div>
        )}
      </div>
    );
  },
);

const ChatMessageRow: React.FC<{
  message: ChatMessage;
  baseUrl: string;
  token: string;
  remoteHost?: string;
  resolveMediaUrl: (rawSrc: string) => string | null;
  onPreviewImage: (src: string, alt?: string) => void;
  onPreviewFile: (rawPath: string, label?: string, remoteHost?: string) => void;
}> = React.memo(
  ({ message, baseUrl, token, remoteHost, resolveMediaUrl, onPreviewImage, onPreviewFile }) => {
    if (message.role === 'system') {
      return <div className="msg-system">{message.content}</div>;
    }
    return (
      <div className={`msg-row msg-${message.role}`}>
        <div className="msg-bubble">
          {message.attachments && message.attachments.length > 0 && (
            <MessageAttachments
              attachments={message.attachments}
              baseUrl={baseUrl}
              token={token}
              defaultRemoteHost={remoteHost}
              onPreviewImage={onPreviewImage}
              onPreviewFile={onPreviewFile}
            />
          )}
          {message.role === 'user' ? (
            message.content ? <div className="msg-user-text">{message.content}</div> : null
          ) : (
            <MarkdownContent
              content={message.content}
              streaming={message.streaming}
              mediaResolver={resolveMediaUrl}
              onPreviewImage={onPreviewImage}
              onPreviewFile={(rawPath, label) => onPreviewFile(rawPath, label, remoteHost)}
              canPreviewFile={isPreviewableTextFile}
            />
          )}
        </div>
      </div>
    );
  },
);

const MessageAttachments: React.FC<{
  attachments: MessageAttachment[];
  baseUrl: string;
  token: string;
  defaultRemoteHost?: string;
  onPreviewImage: (src: string, alt?: string) => void;
  onPreviewFile: (rawPath: string, label?: string, remoteHost?: string) => void;
}> = ({ attachments, baseUrl, token, defaultRemoteHost, onPreviewImage, onPreviewFile }) => {
  const { t } = useI18n();
  const [brokenIds, setBrokenIds] = useState<Record<string, boolean>>({});
  const images = attachments.filter((a) => a.kind === 'image');
  const files = attachments.filter((a) => a.kind !== 'image');

  return (
    <div className="msg-attachments">
      {images.length > 0 && (
        <div className={`msg-image-grid count-${Math.min(images.length, 3)}`}>
          {images.map((att) => {
            const url = buildMediaPreviewUrl(
              baseUrl,
              token,
              att.path,
              att.remoteHost || defaultRemoteHost,
            );
            if (!url || brokenIds[att.id]) {
              return (
                <div key={att.id} className="msg-file-chip" title={att.path}>
                  <ImageIcon size={14} />
                  <span className="msg-file-name">{att.name}</span>
                </div>
              );
            }
            return (
              <button
                key={att.id}
                type="button"
                className="msg-image-thumb-btn"
                onClick={() => onPreviewImage(url, att.name)}
                title={t(`Tap to view full image · ${att.name}`, `点击查看大图 · ${att.name}`)}
              >
                <img
                  src={url}
                  alt={att.name}
                  className="msg-image-thumb"
                  loading="lazy"
                  onError={() => setBrokenIds((prev) => ({ ...prev, [att.id]: true }))}
                />
              </button>
            );
          })}
        </div>
      )}

      {files.length > 0 && (
        <div className="msg-file-list">
          {files.map((att) => {
            const canPreview = isPreviewableTextFile(att.path);
            if (canPreview) {
              return (
                <button
                  key={att.id}
                  type="button"
                  className="msg-file-chip clickable"
                  title={t(`Tap for read-only preview · ${att.path}`, `点击只读预览 · ${att.path}`)}
                  onClick={() =>
                    onPreviewFile(att.path, att.name, att.remoteHost || defaultRemoteHost)
                  }
                >
                  <FileText size={14} />
                  <span className="msg-file-name">{att.name}</span>
                  {att.size ? <span className="msg-file-size">{formatFileSize(att.size)}</span> : null}
                </button>
              );
            }
            return (
              <div key={att.id} className="msg-file-chip" title={att.path}>
                <FileText size={14} />
                <span className="msg-file-name">{att.name}</span>
                {att.size ? <span className="msg-file-size">{formatFileSize(att.size)}</span> : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const ChatView: React.FC<ChatViewProps> = ({
  baseUrl,
  token,
  session,
  providerStatus,
  messages,
  pendingInteractions,
  loadingHistory,
  refreshingHistory = false,
  writerLocked = false,
  forking = false,
  cloudAsrAvailable,
  prefs,
  onUpdatePrefs,
  onBack,
  onRefreshHistory,
  onRetryLocked,
  onForkSession,
  onDismissLock,
  onSendText,
  restoredDraft,
  onConsumeRestoredDraft,
  onCancelTurn,
  onReplyInteraction,
  onUpdateSessionSettings,
  onOverlayOpenChange,
  closeOverlayRef,
}) => {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastClientHeightRef = useRef<number>(0);
  const scrollRafRef = useRef<number | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [gitDrawerOpen, setGitDrawerOpen] = useState(false);
  const [showAgySyncNotice, setShowAgySyncNotice] = useState(false);
  const optionsMenuRef = useRef<HTMLDivElement | null>(null);
  const modelBadgeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setGitDrawerOpen(false);
  }, [session.id]);

  useEffect(() => {
    if (session.provider !== 'antigravity') {
      setShowAgySyncNotice(false);
      return;
    }
    setShowAgySyncNotice(true);
    const timer = window.setTimeout(() => setShowAgySyncNotice(false), 5000);
    return () => window.clearTimeout(timer);
  }, [session.id, session.provider]);

  useEffect(() => {
    if (!optionsOpen) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (optionsMenuRef.current?.contains(target)) return;
      if (modelBadgeRef.current?.contains(target)) return;
      setOptionsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOptionsOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  // Coalesce consecutive reasoning + tool items into sleek collapsible groups
  const entries = useMemo<RenderEntry[]>(() => {
    const result: RenderEntry[] = [];
    let currentSteps: ChatMessage[] = [];

    const flushSteps = () => {
      if (currentSteps.length === 0) return;
      result.push({
        kind: 'steps',
        id: `steps-${currentSteps[0].id}`,
        steps: currentSteps,
      });
      currentSteps = [];
    };

    for (const msg of messages) {
      if (msg.role === 'tool' || msg.role === 'reasoning') {
        currentSteps.push(msg);
      } else {
        if (msg.role === 'assistant' && !msg.content.trim() && !msg.streaming) {
          continue;
        }
        flushSteps();
        result.push({ kind: 'message', message: msg });
      }
    }
    flushSteps();
    return result;
  }, [messages]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
    setHasUnseenBelow(false);
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleComposerSend = useCallback(
    async (
      text: string,
      fromVoice: boolean,
      enableCommandRouting: boolean,
      attachments?: MessageAttachment[],
    ): Promise<boolean> => {
      const ok = await onSendText(text, fromVoice, enableCommandRouting, attachments);
      if (ok !== false) {
        stickToBottomRef.current = true;
        setShowScrollBottom(false);
        setHasUnseenBelow(false);
        requestAnimationFrame(() => scrollToBottom(false));
      }
      return ok;
    },
    [onSendText, scrollToBottom],
  );

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (lastClientHeightRef.current > 0 && Math.abs(el.clientHeight - lastClientHeightRef.current) > 2) {
      lastClientHeightRef.current = el.clientHeight;
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        return;
      }
    }
    lastClientHeightRef.current = el.clientHeight;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceToBottom < 120;
    stickToBottomRef.current = isNearBottom;
    setShowScrollBottom(distanceToBottom > 180);
    if (isNearBottom) {
      setHasUnseenBelow(false);
    }
  };

  // Re-pin to bottom when the chat scroll area shrinks (e.g. mobile soft keyboard opens)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    lastClientHeightRef.current = el.clientHeight;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      if (Math.abs(nextHeight - lastClientHeightRef.current) <= 2) return;
      lastClientHeightRef.current = nextHeight;
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [session.id]);

  // Always jump to bottom when switching sessions
  useEffect(() => {
    if (prevSessionIdRef.current !== session.id) {
      prevSessionIdRef.current = session.id;
      stickToBottomRef.current = true;
      setShowScrollBottom(false);
      setHasUnseenBelow(false);
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
  }, [session.id, messages.length]);

  // Keep pinned to bottom via rAF scrollTop (never fights user scroll like repeated smooth scrollIntoView)
  useEffect(() => {
    if (stickToBottomRef.current) {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const el = scrollRef.current;
        if (el && stickToBottomRef.current) {
          el.scrollTop = el.scrollHeight;
        }
      });
    } else if (messages.length > 0 || pendingInteractions.length > 0) {
      setHasUnseenBelow(true);
    }
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [messages.length, messages[messages.length - 1]?.content, pendingInteractions.length]);

  const isRunning = session.status === 'running';
  const [liveNow, setLiveNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!isRunning || !session.activeTurnStartedAt) return;
    setLiveNow(Date.now());
    const id = window.setInterval(() => setLiveNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning, session.activeTurnStartedAt]);

  const elapsedMs =
    isRunning && session.activeTurnStartedAt
      ? Math.max(0, liveNow - session.activeTurnStartedAt)
      : session.lastTurnDurationMs;

  const formatTurnDuration = (ms: number | undefined): string | null => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  };

  const formatCompactTokens = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return String(n);
  };

  const turnDurationLabel = formatTurnDuration(elapsedMs);
  const contextUsage = session.contextUsage;
  const contextTone =
    contextUsage?.percent !== undefined
      ? contextUsage.percent >= 90
        ? 'danger'
        : contextUsage.percent >= 75
          ? 'warn'
          : 'normal'
      : 'normal';

  const { modelLabel, effortLabel } = formatModelMeta(session.model, session.reasoningEffort);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
  const [filePreview, setFilePreview] = useState<{
    title: string;
    path: string;
    loading: boolean;
    data?: TextFilePreviewResponse;
    error?: string;
    rawMode?: boolean;
  } | null>(null);
  const [copiedPreview, setCopiedPreview] = useState(false);

  const availableModels = providerStatus?.models || [];
  const activeModelOption = useMemo(() => {
    if (availableModels.length === 0) return undefined;
    return (
      availableModels.find((m) => m.id === session.model) ||
      availableModels.find((m) => m.isDefault) ||
      availableModels[0]
    );
  }, [availableModels, session.model]);
  const supportedEfforts = activeModelOption?.supportedEfforts || [];
  const canSwitchSessionSettings = Boolean(
    onUpdateSessionSettings &&
      (availableModels.length > 0 || session.provider === 'claude'),
  );

  const resolveMediaUrl = useCallback(
    (rawSrc: string) => buildMediaPreviewUrl(baseUrl, token, rawSrc, session.remoteHost),
    [baseUrl, token, session.remoteHost],
  );

  const handlePreviewImage = useCallback((src: string, alt?: string) => {
    setLightbox({ src, alt });
  }, []);

  const handlePreviewFile = useCallback(
    (rawPath: string, label?: string, remoteHost?: string) => {
      if (!isPreviewableTextFile(rawPath)) return;
      const cleanPath = rawPath.split('#')[0];
      const fallbackTitle = label || cleanPath.split(/[\\/]/).pop() || cleanPath;
      setCopiedPreview(false);
      setFilePreview({
        title: fallbackTitle,
        path: cleanPath,
        loading: true,
        rawMode: false,
      });
      fetchTextFilePreview({
        baseUrl,
        token,
        rawPath: cleanPath,
        remoteHost: remoteHost || session.remoteHost,
      })
        .then((data) => {
          setFilePreview((cur) =>
            cur && cur.path === cleanPath ? { ...cur, loading: false, data } : cur,
          );
        })
        .catch((err) => {
          setFilePreview((cur) =>
            cur && cur.path === cleanPath
              ? {
                  ...cur,
                  loading: false,
                  error: err instanceof Error ? err.message : t('Failed to preview file', '预览文件失败'),
                }
              : cur,
          );
        });
    },
    [baseUrl, token, session.remoteHost, t],
  );

  useEffect(() => {
    if (!lightbox && !filePreview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightbox(null);
        setFilePreview(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox, filePreview]);

  useLayoutEffect(() => {
    onOverlayOpenChange?.(
      gitDrawerOpen || Boolean(filePreview) || Boolean(lightbox) || optionsOpen,
    );
  }, [gitDrawerOpen, filePreview, lightbox, optionsOpen, onOverlayOpenChange]);

  useEffect(() => {
    if (!closeOverlayRef) return;
    closeOverlayRef.current = () => {
      if (lightbox) {
        setLightbox(null);
      } else if (filePreview) {
        setFilePreview(null);
      } else if (gitDrawerOpen) {
        setGitDrawerOpen(false);
      } else if (optionsOpen) {
        setOptionsOpen(false);
      }
    };
    return () => {
      closeOverlayRef.current = null;
    };
  }, [closeOverlayRef, lightbox, filePreview, gitDrawerOpen, optionsOpen]);

  return (
    <section className="chat-pane">
      <header className="chat-header chat-header-stacked">
        <div className="chat-header-top">
          <button
            type="button"
            className="icon-btn mobile-only"
            onClick={onBack}
            aria-label={t('Back to list', '返回列表')}
          >
            <ArrowLeft size={19} />
          </button>

          <h2 className="chat-header-title" title={session.title}>
            {session.title}
          </h2>

          <div className="chat-header-right">
            <span className={`status-chip status-${session.status}`}>
              {session.status === 'running' && (
                <>
                  <span className="running-wave" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>{t('Running', '处理中')}</span>
                </>
              )}
              {session.status === 'waiting_approval' && t('Approve', '等你审批')}
              {session.status === 'waiting_input' && t('Input needed', '等你回答')}
              {session.status === 'error' && t('Error', '出错')}
              {session.status === 'idle' && t('Idle', '空闲')}
            </span>
            {session.cwd && (
              <button
                type="button"
                className={`icon-btn ${gitDrawerOpen ? 'active-subtle' : ''}`}
                onClick={() => setGitDrawerOpen(true)}
                title={t('View project Git changes (read-only)', '查看项目 Git 改动（只读）')}
                aria-label={t('View project Git changes', '查看项目 Git 改动')}
              >
                <FileDiff size={15} />
              </button>
            )}
            {onRefreshHistory && (
              <button
                type="button"
                className="icon-btn"
                onClick={onRefreshHistory}
                title={t('Refresh session', '刷新当前会话')}
                aria-label={t('Refresh session', '刷新当前会话')}
              >
                <RefreshCw size={15} className={refreshingHistory ? 'ptr-icon spinning' : undefined} />
              </button>
            )}
            <div className="chat-options-anchor" ref={optionsMenuRef}>
              <button
                type="button"
                className={`icon-btn ${optionsOpen ? 'active-subtle' : ''}`}
                onClick={() => setOptionsOpen((v) => !v)}
                title={t('Session & display options', '语音与显示开关')}
                aria-label={t('Session & display options', '语音与显示开关')}
                aria-expanded={optionsOpen}
              >
                <SlidersHorizontal size={15} />
              </button>
              {optionsOpen && (
                <div className="chat-options-popover" role="dialog" aria-label={t('Session settings & quick toggles', '会话设置与快捷开关')}>
                  {canSwitchSessionSettings && (
                    <div className="session-runtime-section">
                      <div className="mode-popover-header">
                        {t('Session Model & Mode (next turn)', '当前会话模型与模式（下轮生效）')}
                      </div>
                      {availableModels.length > 0 && (
                        <label className="runtime-select-row">
                          <span>{t('Model', '模型')}</span>
                          <select
                            value={session.model || activeModelOption?.id || ''}
                            disabled={isRunning}
                            onChange={(e) => {
                              const nextModel = e.target.value;
                              const opt = availableModels.find((m) => m.id === nextModel);
                              const nextEffort =
                                opt?.supportedEfforts &&
                                session.reasoningEffort &&
                                opt.supportedEfforts.includes(session.reasoningEffort)
                                  ? session.reasoningEffort
                                  : opt?.defaultEffort || '';
                              onUpdateSessionSettings?.({
                                model: nextModel,
                                reasoningEffort: nextEffort || undefined,
                              });
                            }}
                          >
                            {availableModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {supportedEfforts.length > 0 && (
                        <div className="runtime-effort-block">
                          <span>{t('Reasoning Effort', '推理强度')}</span>
                          <div className="runtime-chip-row">
                            {supportedEfforts.map((eff) => {
                              const active =
                                (session.reasoningEffort || activeModelOption?.defaultEffort) ===
                                eff;
                              return (
                                <button
                                  key={eff}
                                  type="button"
                                  disabled={isRunning}
                                  className={`runtime-chip ${active ? 'active' : ''}`}
                                  onClick={() =>
                                    onUpdateSessionSettings?.({
                                      model: session.model || activeModelOption?.id,
                                      reasoningEffort: eff,
                                    })
                                  }
                                >
                                  {formatEffortLabel(eff) || eff}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      {session.provider === 'claude' && (
                        <div className="runtime-effort-block">
                          <span>{t('Claude Permission Mode', 'Claude 权限模式')}</span>
                          <div className="runtime-chip-row">
                            {(
                              [
                                ['default', t('Default', '默认')],
                                ['auto', t('Auto', '智能自动')],
                                ['acceptEdits', t('Auto-Edit', '自动编辑')],
                                ['plan', t('Plan Only', '仅规划')],
                              ] as Array<[ClaudePermissionMode, string]>
                            ).map(([mode, label]) => {
                              const active = (session.permissionMode || 'default') === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  disabled={isRunning}
                                  className={`runtime-chip ${active ? 'active' : ''}`}
                                  onClick={() =>
                                    onUpdateSessionSettings?.({ permissionMode: mode })
                                  }
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="mode-popover-header">{t('Quick Toggles', '快捷开关')}</div>
                  {cloudAsrAvailable && (
                    <>
                      <div className="pref-row compact-pref-row">
                        <div className="pref-copy">
                          <strong>{t('Auto-send voice', '说完自动发送')}</strong>
                          <span>{t('Insert into input box when off', '关闭时先填入输入框预览')}</span>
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
                      <div className="pref-row compact-pref-row">
                        <div className="pref-copy">
                          <strong>{t('Voice commands', '口令控制')}</strong>
                          <span>{t('Say "stop task / new session / switch to..."', '支持“停止任务 / 新建会话 / 切换到…”')}</span>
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
                    </>
                  )}
                  <div className="pref-row compact-pref-row">
                    <div className="pref-copy">
                      <strong>{t('Auto-expand steps', '默认展开执行步骤')}</strong>
                      <span>{t('Show thinking & tool details', '显示思考与工具调用详情')}</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.autoExpandSteps}
                      className={`toggle-switch ${prefs.autoExpandSteps ? 'on' : ''}`}
                      onClick={() =>
                        onUpdatePrefs({ autoExpandSteps: !prefs.autoExpandSteps })
                      }
                    >
                      <span />
                    </button>
                  </div>
                  {onForkSession && (session.provider === 'codex' || session.provider === 'claude') && (
                    <button
                      type="button"
                      className="popover-action-btn"
                      disabled={forking || isRunning}
                      onClick={() => {
                        setOptionsOpen(false);
                        onForkSession();
                      }}
                    >
                      <GitBranch size={13} />
                      <span>
                        {forking
                          ? t('Forking session...', '正在创建分支...')
                          : t('Fork this session', '从当前会话创建分支')}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="chat-header-meta-strip">
          <span className={`provider-tag provider-${session.provider}`}>
            {providerBadgeLabel(session.provider)}
          </span>
          {session.remoteHost && <span className="ssh-badge">SSH</span>}
          {(modelLabel || effortLabel || canSwitchSessionSettings) && (
            <button
              ref={modelBadgeRef}
              type="button"
              className={`chat-model-badge ${canSwitchSessionSettings ? 'clickable' : ''}`}
              onClick={() => canSwitchSessionSettings && setOptionsOpen((v) => !v)}
              title={canSwitchSessionSettings ? t('Tap to switch model or reasoning effort', '点击切换模型或推理等级') : undefined}
            >
              <span>
                {modelLabel || t('Default model', '默认模型')}
                {effortLabel ? ` · ${effortLabel}` : ''}
                {session.provider === 'claude' &&
                session.permissionMode &&
                session.permissionMode !== 'default'
                  ? ` · ${
                      session.permissionMode === 'plan'
                        ? 'Plan'
                        : session.permissionMode === 'auto'
                          ? 'Auto'
                          : 'AutoEdit'
                    }`
                  : ''}
              </span>
              {canSwitchSessionSettings && <ChevronDown size={11} />}
            </button>
          )}
          {contextUsage && (
            <span
              className={`chat-metric-badge tone-${contextTone}`}
              title={
                contextUsage.contextWindow
                  ? t(
                      `Context: ${formatCompactTokens(contextUsage.usedTokens)} / ${formatCompactTokens(contextUsage.contextWindow)} tokens${contextUsage.totalTokens ? ` (total ${formatCompactTokens(contextUsage.totalTokens)})` : ''}`,
                      `上下文：${formatCompactTokens(contextUsage.usedTokens)} / ${formatCompactTokens(contextUsage.contextWindow)} tokens${contextUsage.totalTokens ? `（累计 ${formatCompactTokens(contextUsage.totalTokens)}）` : ''}`,
                    )
                  : t(
                      `Tokens used: ${formatCompactTokens(contextUsage.usedTokens)}`,
                      `已用 Token：${formatCompactTokens(contextUsage.usedTokens)}`,
                    )
              }
            >
              <Gauge size={11} />
              <span>
                {contextUsage.percent !== undefined
                  ? t(`Ctx ${contextUsage.percent}%`, `上下文 ${contextUsage.percent}%`)
                  : t(
                      `${formatCompactTokens(contextUsage.usedTokens)} tok`,
                      `已用 ${formatCompactTokens(contextUsage.usedTokens)}`,
                    )}
              </span>
            </span>
          )}
          {turnDurationLabel && (
            <span
              className={`chat-metric-badge ${isRunning ? 'tone-live' : 'tone-normal'}`}
              title={
                isRunning
                  ? t('Elapsed time for current turn', '当前轮次已运行耗时')
                  : t('Last turn duration', '上一轮执行耗时')
              }
            >
              <Clock size={11} />
              <span>{turnDurationLabel}</span>
            </span>
          )}
          <span className="chat-header-cwd" title={session.cwd}>
            <Folder size={12} />
            <span>
              {session.remoteHost ? `${session.remoteHost} · ${session.cwd}` : session.cwd}
            </span>
          </span>
        </div>
      </header>

      <div className="chat-messages" ref={scrollRef} onScroll={handleScroll}>
        {loadingHistory && entries.length === 0 ? (
          <div className="chat-loading">{t('Syncing session history from your computer...', '正在同步电脑端会话历史...')}</div>
        ) : entries.length === 0 ? (
          <div className="chat-empty">
            <p>{t('Session ready. Type a prompt or attach files below to get started.', '会话已就绪，直接输入文字或点击底部麦克风下发任务。')}</p>
            <span>{t('Locking your phone or switching apps will never interrupt tasks running on your computer.', '手机锁屏或切后台不会中断电脑上正在执行的 Agent 任务。')}</span>
          </div>
        ) : (
          entries.map((entry) => {
            if (entry.kind === 'steps') {
              return (
                <StepGroupCard
                  key={entry.id}
                  steps={entry.steps}
                  defaultExpanded={prefs.autoExpandSteps}
                />
              );
            }
            return (
              <ChatMessageRow
                key={entry.message.id}
                message={entry.message}
                baseUrl={baseUrl}
                token={token}
                remoteHost={session.remoteHost}
                resolveMediaUrl={resolveMediaUrl}
                onPreviewImage={handlePreviewImage}
                onPreviewFile={handlePreviewFile}
              />
            );
          })
        )}

        {isRunning &&
          pendingInteractions.length === 0 &&
          !messages[messages.length - 1]?.streaming &&
          (messages.length === 0 || messages[messages.length - 1]?.role === 'user') && (
            <div className="thinking-indicator" aria-live="polite">
              <span className="thinking-dots">
                <i />
                <i />
                <i />
              </span>
              <span>
                {t(`${providerBadgeLabel(session.provider)} is thinking...`, `${providerBadgeLabel(session.provider)} 正在思考...`)}
              </span>
            </div>
          )}

        {pendingInteractions.map((interaction) => (
          <ApprovalCard
            key={interaction.id}
            interaction={interaction}
            onReply={onReplyInteraction}
          />
        ))}

        <div ref={bottomRef} />
      </div>

      {showScrollBottom && (
        <button
          type="button"
          className={`scroll-bottom-fab ${hasUnseenBelow ? 'has-new' : ''}`}
          onClick={() => scrollToBottom(true)}
          aria-label={t('Scroll to bottom', '回到底部')}
        >
          <ArrowDown size={14} />
          <span>{hasUnseenBelow ? t('New messages', '有新内容') : t('Bottom', '回到底部')}</span>
        </button>
      )}

      {writerLocked && session.provider === 'codex' && (
        <div className="writer-lock-banner" role="alert">
          <div className="writer-lock-top">
            <div className="writer-lock-icon">
              <Lock size={15} />
            </div>
            <div className="writer-lock-copy">
              <strong>{t('Session open in desktop Codex', '已在电脑端 Codex 中打开')}</strong>
              <span>
                {t(
                  'Close it on your computer and retry, or fork a branch to continue immediately.',
                  '请先在电脑端关闭该会话后再重试，或直接创建聊天分支继续对话。',
                )}
              </span>
            </div>
            {onDismissLock && (
              <button
                type="button"
                className="icon-btn writer-lock-close"
                onClick={onDismissLock}
                aria-label={t('Dismiss notice', '关闭提示')}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="writer-lock-actions">
            {onRetryLocked && (
              <button type="button" className="writer-lock-btn ghost" onClick={onRetryLocked}>
                <RefreshCw size={13} />
                <span>{t('Retry Send', '重试发送')}</span>
              </button>
            )}
            {onForkSession && (
              <button
                type="button"
                className="writer-lock-btn primary"
                onClick={() => onForkSession(true)}
                disabled={forking}
              >
                <GitBranch size={13} />
                <span>
                  {forking
                    ? t('Forking...', '正在创建分支...')
                    : t('Fork & Send', '创建分支并发送')}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {showAgySyncNotice && session.provider === 'antigravity' && (
        <div className="composer-notice-bar" role="status">
          {session.remoteHost
            ? t(
                `Antigravity Desktop & CLI are isolated — follow-ups run via agy on ${session.remoteHost} and stay in DeskPilot.`,
                `Antigravity 桌面端与 CLI 会话隔离，追问由 ${session.remoteHost} 上的 agy 接力并保留在 DeskPilot 中`,
              )
            : t(
                'Antigravity Desktop & CLI are isolated — mobile follow-ups stay in DeskPilot and do not write back to Desktop.',
                'Antigravity 桌面端与 CLI 会话隔离，手机追问保留在 DeskPilot 中，不会回写桌面端窗口',
              )}
        </div>
      )}

      <VoiceComposer
        baseUrl={baseUrl}
        token={token}
        sessionId={session.id}
        remoteHost={session.remoteHost}
        isRunning={isRunning}
        cloudAsrAvailable={cloudAsrAvailable}
        prefs={prefs}
        restoredDraft={restoredDraft}
        onConsumeRestoredDraft={onConsumeRestoredDraft}
        onUpdatePrefs={onUpdatePrefs}
        onSendText={handleComposerSend}
        onCancelTurn={onCancelTurn}
      />

      {gitDrawerOpen && session.cwd && (
        <GitChangesDrawer
          baseUrl={baseUrl}
          token={token}
          cwd={session.cwd}
          remoteHost={session.remoteHost}
          onClose={() => setGitDrawerOpen(false)}
        />
      )}

      {filePreview && (
        <div
          className="git-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('Read-only file preview', '文件只读预览')}
          onClick={() => setFilePreview(null)}
        >
          <div className="git-drawer-panel file-preview-panel" onClick={(e) => e.stopPropagation()}>
            <header className="git-drawer-header">
              <div className="git-drawer-title-group">
                <FileText size={16} />
                <div>
                  <h3>{filePreview.title}</h3>
                  <span className="git-drawer-cwd" title={filePreview.path}>
                    {filePreview.path}
                  </span>
                </div>
              </div>
              <div className="git-drawer-actions">
                {filePreview.data && /\.m(?:ark)?d(?:own)?$/i.test(filePreview.data.fileName) && (
                  <button
                    type="button"
                    className="btn-secondary small"
                    onClick={() =>
                      setFilePreview((cur) => (cur ? { ...cur, rawMode: !cur.rawMode } : null))
                    }
                  >
                    {filePreview.rawMode ? t('Rendered', '渲染视图') : t('Source', '源码')}
                  </button>
                )}
                {filePreview.data && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(filePreview.data?.content || '');
                        setCopiedPreview(true);
                        setTimeout(() => setCopiedPreview(false), 1600);
                      } catch {
                        // ignore
                      }
                    }}
                    title={t('Copy content', '复制内容')}
                    aria-label={t('Copy content', '复制内容')}
                  >
                    {copiedPreview ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setFilePreview(null)}
                  aria-label={t('Close preview', '关闭预览')}
                >
                  <X size={16} />
                </button>
              </div>
            </header>
            <div className="git-drawer-body file-preview-body">
              {filePreview.loading ? (
                <div className="git-drawer-state">
                  <Loader2 size={18} className="spin" />
                  <span>{t('Loading file content...', '正在加载文件内容...')}</span>
                </div>
              ) : filePreview.error ? (
                <div className="git-drawer-state error">{filePreview.error}</div>
              ) : filePreview.data ? (
                <>
                  {filePreview.data.truncated && (
                    <div className="git-truncated-banner">
                      {t(
                        `Large file (${formatFileSize(filePreview.data.size)}) — previewing first 120 KB`,
                        `文件较大（共 ${formatFileSize(filePreview.data.size)}），仅预览前 120 KB 内容`,
                      )}
                    </div>
                  )}
                  {!filePreview.rawMode && /\.m(?:ark)?d(?:own)?$/i.test(filePreview.data.fileName) ? (
                    <div className="file-preview-md">
                      <MarkdownContent content={filePreview.data.content} />
                    </div>
                  ) : (
                    <pre className="file-preview-pre">
                      <code>{filePreview.data.content}</code>
                    </pre>
                  )}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('Image preview', '图片预览')}
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            className="image-lightbox-close"
            onClick={() => setLightbox(null)}
            aria-label={t('Close preview', '关闭预览')}
          >
            <X size={20} />
          </button>
          <div className="image-lightbox-body" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightbox.src}
              alt={lightbox.alt || t('Preview image', '预览图片')}
              className="image-lightbox-img"
            />
            {lightbox.alt && <div className="image-lightbox-caption">{lightbox.alt}</div>}
          </div>
        </div>
      )}
    </section>
  );
};
