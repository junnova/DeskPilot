import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  FileText,
  Image as ImageIcon,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Send,
  Square,
  X,
  Zap,
} from 'lucide-react';
import type { MessageAttachment } from '@deskpilot/protocol';
import { useI18n, type UiLocale } from '../lib/i18n';
import {
  formatFileSize,
  isImageFile,
  MAX_ATTACHMENTS_PER_MESSAGE,
  uploadAttachmentFile,
} from '../lib/media';
import type { UserPreferences } from '../lib/preferences';
import {
  isMediaRecorderSupported,
  startCloudAudioCapture,
  type VoiceSessionHandle,
} from '../lib/voice';

const DRAFTS_STORAGE_KEY = 'deskpilot.drafts.v1';
const QUICK_BAR_STORAGE_KEY = 'deskpilot.quickPromptsOpen.v1';
const MAX_SAVED_DRAFTS = 30;

interface QuickPromptPreset {
  id: string;
  label: string;
  prompt: string;
}

function getDefaultQuickPrompts(lang: UiLocale): QuickPromptPreset[] {
  if (lang === 'zh') {
    return [
      {
        id: 'run-tests',
        label: '跑测试',
        prompt: '请运行项目测试和类型检查，确认当前改动全部通过。',
      },
      {
        id: 'summary',
        label: '总结改动',
        prompt: '请简洁总结刚才修改了哪些文件、核心改动点以及是否还有待确认事项。',
      },
      {
        id: 'git-check',
        label: '检查 git diff',
        prompt: '请检查当前 git status 和 git diff，确认没有遗留调试代码或意外改动。',
      },
      {
        id: 'plan-first',
        label: '先给方案',
        prompt: '先分析问题并给出修改方案，等我确认后再动手改代码。',
      },
      {
        id: 'continue',
        label: '继续下一步',
        prompt: '继续执行下一步。',
      },
    ];
  }
  return [
    {
      id: 'run-tests',
      label: 'Run Tests',
      prompt: 'Please run the project test suite and typecheck to verify all current changes pass.',
    },
    {
      id: 'summary',
      label: 'Summarize',
      prompt: 'Briefly summarize which files changed, the key edits, and any open items.',
    },
    {
      id: 'git-check',
      label: 'Check git diff',
      prompt: 'Check git status and git diff to ensure there are no leftover debug logs or unintended edits.',
    },
    {
      id: 'plan-first',
      label: 'Plan First',
      prompt: 'Analyze the issue and propose a plan first. Wait for my confirmation before editing code.',
    },
    {
      id: 'continue',
      label: 'Continue',
      prompt: 'Continue with the next step.',
    },
  ];
}

function readDraftMap(): Record<string, { text: string; updatedAt: number }> {
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, { text: string; updatedAt: number }>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function loadSessionDraft(sessionId: string): string {
  const map = readDraftMap();
  return typeof map[sessionId]?.text === 'string' ? map[sessionId].text : '';
}

function persistSessionDraft(sessionId: string, value: string): void {
  try {
    const map = readDraftMap();
    if (!value.trim()) {
      delete map[sessionId];
    } else {
      map[sessionId] = { text: value, updatedAt: Date.now() };
      const entries = Object.entries(map);
      if (entries.length > MAX_SAVED_DRAFTS) {
        entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
        const trimmed = Object.fromEntries(entries.slice(0, MAX_SAVED_DRAFTS));
        localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
        return;
      }
    }
    localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function loadQuickBarOpen(): boolean {
  try {
    return localStorage.getItem(QUICK_BAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

interface PendingAttachmentItem {
  localId: string;
  fileName: string;
  size: number;
  isImage: boolean;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: MessageAttachment;
  error?: string;
}

interface VoiceComposerProps {
  baseUrl: string;
  token: string;
  sessionId: string;
  remoteHost?: string;
  disabled?: boolean;
  isRunning?: boolean;
  cloudAsrAvailable?: boolean;
  prefs: UserPreferences;
  restoredDraft?: { sessionId: string; text: string; nonce: number } | null;
  onConsumeRestoredDraft?: (nonce: number) => void;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onSendText: (
    text: string,
    fromVoice: boolean,
    enableCommandRouting: boolean,
    attachments?: MessageAttachment[],
  ) => Promise<boolean> | boolean;
  onCancelTurn: () => void;
}

export const VoiceComposer: React.FC<VoiceComposerProps> = ({
  baseUrl,
  token,
  sessionId,
  remoteHost,
  disabled,
  isRunning,
  cloudAsrAvailable,
  prefs,
  restoredDraft,
  onConsumeRestoredDraft,
  onSendText,
  onCancelTurn,
}) => {
  const { t, lang } = useI18n();
  const quickPrompts = getDefaultQuickPrompts(lang);
  const [text, setText] = useState(() => loadSessionDraft(sessionId));
  const [quickPromptsOpen, setQuickPromptsOpen] = useState<boolean>(() => loadQuickBarOpen());
  const [recording, setRecording] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [pendingItems, setPendingItems] = useState<PendingAttachmentItem[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);

  const voiceMode = prefs.voiceMode;
  const commandRouting = prefs.voiceCommandRouting;

  const handleRef = useRef<VoiceSessionHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const submittingRef = useRef(false);
  const lastAppliedRestoreNonceRef = useRef<number | null>(null);

  const revokeUrl = (url?: string) => {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
    previewUrlsRef.current.delete(url);
  };

  const clearAllPending = () => {
    for (const url of previewUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    previewUrlsRef.current.clear();
    setPendingItems([]);
    setUploadError(null);
  };

  const syncTextareaHeight = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  };

  const updateDraftText = (next: string) => {
    setText(next);
    persistSessionDraft(sessionId, next);
  };

  useEffect(() => {
    const restored = loadSessionDraft(sessionId);
    setText(restored);
    clearAllPending();
    setAttachMenuOpen(false);
    requestAnimationFrame(() => syncTextareaHeight(textareaRef.current));
  }, [sessionId]);

  useEffect(() => {
    if (!restoredDraft || restoredDraft.sessionId !== sessionId || !restoredDraft.text) return;
    if (lastAppliedRestoreNonceRef.current === restoredDraft.nonce) return;
    lastAppliedRestoreNonceRef.current = restoredDraft.nonce;
    onConsumeRestoredDraft?.(restoredDraft.nonce);
    setText((cur) => {
      if (cur.trim()) return cur;
      persistSessionDraft(sessionId, restoredDraft.text);
      requestAnimationFrame(() => syncTextareaHeight(textareaRef.current));
      return restoredDraft.text;
    });
  }, [restoredDraft, sessionId, onConsumeRestoredDraft]);

  const toggleQuickPrompts = () => {
    setQuickPromptsOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(QUICK_BAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const applyQuickPrompt = (prompt: string) => {
    const next = text.trim() ? `${text.trimEnd()}\n${prompt}` : prompt;
    updateDraftText(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        syncTextareaHeight(el);
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onOutside = (e: MouseEvent | TouchEvent) => {
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAttachMenuOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('touchstart', onOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('touchstart', onOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [attachMenuOpen]);

  useEffect(() => {
    return () => {
      handleRef.current?.cancel();
      for (const url of previewUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      previewUrlsRef.current.clear();
    };
  }, []);

  const readyAttachments = pendingItems
    .filter((item) => item.status === 'ready' && item.attachment)
    .map((item) => item.attachment!);
  const isUploadingAny = pendingItems.some((item) => item.status === 'uploading');

  const handleFilesSelected = (files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (incoming.length === 0) return;

    setUploadError(null);
    const activeCount = pendingItems.filter((item) => item.status !== 'error').length;
    const remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - activeCount;
    if (remainingSlots <= 0) {
      setUploadError(
        t(
          `Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
          `单条消息最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`,
        ),
      );
      return;
    }

    const accepted = incoming.slice(0, remainingSlots);
    if (incoming.length > remainingSlots) {
      setUploadError(
        t(
          `Max ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message — selected the first ${remainingSlots}`,
          `单条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，已自动选取前 ${remainingSlots} 个`,
        ),
      );
    }

    for (const file of accepted) {
      const localId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const img = isImageFile(file);
      let previewUrl: string | undefined;
      if (img) {
        try {
          previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
        } catch {
          // ignore
        }
      }

      const placeholder: PendingAttachmentItem = {
        localId,
        fileName: file.name || 'attachment.bin',
        size: file.size,
        isImage: img,
        previewUrl,
        status: 'uploading',
      };
      setPendingItems((prev) => [...prev, placeholder]);

      void uploadAttachmentFile({
        baseUrl,
        token,
        file,
        sessionId,
        remoteHost,
      })
        .then((attachment) => {
          setPendingItems((prev) =>
            prev.map((item) =>
              item.localId === localId ? { ...item, status: 'ready', attachment } : item,
            ),
          );
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setUploadError(msg);
          setPendingItems((prev) =>
            prev.map((item) =>
              item.localId === localId ? { ...item, status: 'error', error: msg } : item,
            ),
          );
        });
    }
  };

  const removePendingItem = (localId: string) => {
    setPendingItems((prev) => {
      const target = prev.find((i) => i.localId === localId);
      if (target?.previewUrl) revokeUrl(target.previewUrl);
      return prev.filter((i) => i.localId !== localId);
    });
    setUploadError(null);
  };

  const submitCurrentText = async () => {
    const trimmed = text.trim();
    if (disabled || isUploadingAny || submittingRef.current) return;
    if (!trimmed && readyAttachments.length === 0) return;

    submittingRef.current = true;
    try {
      const ok = await onSendText(
        trimmed,
        false,
        false,
        readyAttachments.length > 0 ? readyAttachments : undefined,
      );
      if (ok === false) return;
      updateDraftText('');
      clearAllPending();
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const handleVoiceFinal = async (transcript: string) => {
    const trimmed = transcript.trim();
    if (!trimmed) return;
    setInterimText('');
    if (voiceMode === 'direct') {
      const ok = await onSendText(
        trimmed,
        true,
        commandRouting,
        readyAttachments.length > 0 ? readyAttachments : undefined,
      );
      if (ok === false) {
        const next = text ? `${text} ${trimmed}` : trimmed;
        updateDraftText(next);
        requestAnimationFrame(() => syncTextareaHeight(textareaRef.current));
        return;
      }
      if (readyAttachments.length > 0) clearAllPending();
    } else {
      const next = text ? `${text} ${trimmed}` : trimmed;
      updateDraftText(next);
      requestAnimationFrame(() => {
        syncTextareaHeight(textareaRef.current);
        textareaRef.current?.focus();
      });
    }
  };

  const showMicButton = Boolean(cloudAsrAvailable) && isMediaRecorderSupported();

  const toggleRecording = async () => {
    setVoiceError(null);
    if (recording) {
      handleRef.current?.stop();
      return;
    }

    if (showMicButton) {
      setRecording(true);
      setInterimText(
        t('Recording — tap again to stop and transcribe...', '录音中，再次点击结束并转写...'),
      );
      const handle = await startCloudAudioCapture({
        baseUrl,
        token,
        lang: prefs.voiceLang.slice(0, 2),
        onFinal: handleVoiceFinal,
        onError: (err) => setVoiceError(err),
        onEnd: () => {
          setRecording(false);
          setInterimText('');
          handleRef.current = null;
        },
      });
      handleRef.current = handle;
      return;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitCurrentText();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      handleFilesSelected(files);
    }
  };

  const hasContentToSend = Boolean(text.trim()) || readyAttachments.length > 0;
  const showStopButton = Boolean(isRunning) && !hasContentToSend && !isUploadingAny;

  return (
    <div className="composer-shell">
      {recording && (
        <div className="voice-live-banner">
          <span className="voice-pulse" />
          <span className="voice-live-text">{interimText || t('Listening...', '正在聆听...')}</span>
          <button
            type="button"
            className="voice-cancel-link"
            onClick={() => {
              handleRef.current?.cancel();
              setRecording(false);
              setInterimText('');
            }}
          >
            {t('Cancel', '取消')}
          </button>
        </div>
      )}

      {(voiceError || uploadError) && (
        <div className="voice-error-banner">{uploadError || voiceError}</div>
      )}

      {pendingItems.length > 0 && (
        <div className="composer-attachments-strip" aria-label={t('Pending attachments', '待发送附件')}>
          {pendingItems.map((item) => (
            <div
              key={item.localId}
              className={`composer-att-chip ${item.isImage ? 'is-image' : 'is-file'} status-${item.status}`}
              title={item.error || item.fileName}
            >
              {item.isImage && item.previewUrl ? (
                <img src={item.previewUrl} alt={item.fileName} className="composer-att-thumb" />
              ) : (
                <span className="composer-att-file-icon">
                  <FileText size={16} />
                </span>
              )}
              {!item.isImage && (
                <div className="composer-att-meta">
                  <span className="composer-att-name">{item.fileName}</span>
                  <span className="composer-att-size">{formatFileSize(item.size)}</span>
                </div>
              )}
              {item.status === 'uploading' && (
                <span className="composer-att-overlay" aria-label={t('Uploading', '上传中')}>
                  <Loader2 size={14} className="spin" />
                </span>
              )}
              {item.status === 'error' && (
                <span className="composer-att-overlay is-error" aria-label={t('Upload failed', '上传失败')}>
                  <AlertCircle size={14} />
                </span>
              )}
              <button
                type="button"
                className="composer-att-remove"
                onClick={() => removePendingItem(item.localId)}
                aria-label={t(`Remove ${item.fileName}`, `移除 ${item.fileName}`)}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleFilesSelected(e.target.files);
          }
          e.target.value = '';
        }}
      />

      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleFilesSelected(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {quickPromptsOpen && (
        <div className="quick-prompts-bar" role="region" aria-label={t('Quick prompts', '快捷指令')}>
          {quickPrompts.map((item) => (
            <button
              key={item.id}
              type="button"
              className="quick-prompt-chip"
              disabled={disabled}
              onClick={() => applyQuickPrompt(item.prompt)}
              title={item.prompt}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      <div className="composer-row">
        <div className="attach-menu-anchor" ref={attachMenuRef}>
          <button
            type="button"
            className={`attach-btn ${attachMenuOpen ? 'active' : ''}`}
            onClick={() => setAttachMenuOpen((v) => !v)}
            disabled={disabled}
            aria-label={t('Attach image or file', '发送图片或文件')}
            aria-expanded={attachMenuOpen}
            title={t('Attach image or file', '发送图片或文件')}
          >
            <Paperclip size={18} />
          </button>

          {attachMenuOpen && (
            <div className="attach-menu-popover" role="menu" aria-label={t('Add attachment', '添加附件')}>
              <button
                type="button"
                role="menuitem"
                className="attach-menu-item"
                onClick={() => {
                  setAttachMenuOpen(false);
                  imageInputRef.current?.click();
                }}
              >
                <span className="attach-menu-icon is-image">
                  <ImageIcon size={16} />
                </span>
                <span className="attach-menu-copy">
                  <strong>{t('Image', '图片')}</strong>
                  <span>PNG / JPG / WebP / GIF · ≤10MB</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="attach-menu-item"
                onClick={() => {
                  setAttachMenuOpen(false);
                  fileInputRef.current?.click();
                }}
              >
                <span className="attach-menu-icon is-file">
                  <FileText size={16} />
                </span>
                <span className="attach-menu-copy">
                  <strong>{t('File', '文件')}</strong>
                  <span>{t('PDF / Logs / Code / Any file · ≤20MB', 'PDF / 日志 / 代码 / 任意文件 · ≤20MB')}</span>
                </span>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          className={`attach-btn quick-trigger-btn ${quickPromptsOpen ? 'active' : ''}`}
          onClick={toggleQuickPrompts}
          disabled={disabled}
          aria-label={quickPromptsOpen ? t('Hide quick prompts', '收起快捷指令') : t('Show quick prompts', '展开快捷指令')}
          aria-expanded={quickPromptsOpen}
          title={quickPromptsOpen ? t('Hide quick prompts', '收起快捷指令') : t('Quick prompts', '快捷指令')}
        >
          <Zap size={17} />
        </button>

        {showMicButton && (
          <button
            type="button"
            className={`mic-btn ${recording ? 'recording' : ''}`}
            onClick={() => void toggleRecording()}
            disabled={disabled}
            aria-label={recording ? t('Stop recording', '停止录音') : t('Start voice input', '开始语音输入')}
            title={recording ? t('Tap to finish speaking', '点击结束说话') : t('Tap for voice input', '点击语音输入')}
          >
            {recording ? <MicOff size={19} /> : <Mic size={19} />}
          </button>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={disabled}
          onChange={(e) => {
            updateDraftText(e.target.value);
            syncTextareaHeight(e.target);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={
            isRunning
              ? t('Agent running — tap Stop...', '任务运行中，点击右侧停止...')
              : showMicButton
                ? t('Message, attach, or voice...', '输入消息，或发图/语音...')
                : t('Message, attach, or dictate...', '输入消息，发图片/文件，或用键盘语音...')
          }
        />

        {showStopButton ? (
          <button
            type="button"
            className="send-btn stop-mode"
            onClick={onCancelTurn}
            aria-label={t('Stop task', '停止任务')}
            title={t('Stop current task', '停止当前任务')}
          >
            <Square size={15} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="send-btn"
            disabled={disabled || isUploadingAny || !hasContentToSend}
            onClick={() => void submitCurrentText()}
            aria-label={t('Send', '发送')}
          >
            {isUploadingAny ? <Loader2 size={17} className="spin" /> : <Send size={17} />}
          </button>
        )}
      </div>
    </div>
  );
};
