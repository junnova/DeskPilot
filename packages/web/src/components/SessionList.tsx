import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Folder,
  FolderKanban,
  FolderOpen,
  Menu,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type {
  ProviderId,
  ProviderModelOption,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';
import { tr, useI18n, type UiLocale } from '../lib/i18n';
import type { GroupMode } from '../lib/preferences';
import { canCreateOn, getSessionTarget } from '../lib/sessionTargets';
import type { ConnectionPhase } from '../lib/wsClient';

interface SessionListProps {
  hostName: string;
  defaultCwd: string;
  phase: ConnectionPhase;
  latencyMs?: number | null;
  providers: ProviderStatus[];
  sessions: SessionSummary[];
  activeKey: string | null;
  groupMode: GroupMode;
  onChangeGroupMode: (mode: GroupMode) => void;
  onSelectSession: (session: SessionSummary) => void;
  refreshing?: boolean;
  onRefresh: () => void;
  onCreateSession: (
    provider: ProviderId,
    cwd: string,
    prompt?: string,
    remoteHost?: string,
    model?: string,
    reasoningEffort?: string,
  ) => void;
  onOpenSettings: () => void;
  onOverlayOpenChange?: (open: boolean) => void;
  closeOverlayRef?: React.MutableRefObject<(() => void) | null>;
}

type StatusFilter = 'all' | 'active' | 'waiting' | 'pinned';

const PINNED_STORAGE_KEY = 'deskpilot.pinnedSessions.v1';

function loadPinnedSessionKeys(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function savePinnedSessionKeys(keys: string[]): void {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(keys.slice(0, 60)));
  } catch {
    // ignore storage errors
  }
}

interface ProjectGroup {
  key: string;
  name: string;
  tag?: string;
  remoteHost?: string;
  fullPath: string;
  isVirtual?: boolean;
  sessions: SessionSummary[];
  providers: ProviderId[];
  latestSession: SessionSummary;
  latestUpdatedAt: number;
  hasRunning: boolean;
  hasWaiting: boolean;
}

export function providerBadgeLabel(provider: ProviderId): string {
  switch (provider) {
    case 'antigravity':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude Code';
    case 'gemini':
      return 'Gemini';
    case 'demo':
      return 'Demo';
  }
}

export function formatEffortLabel(effort?: string): string | undefined {
  if (!effort) return undefined;
  switch (effort.toLowerCase()) {
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'XHigh';
    case 'max':
      return 'Max';
    case 'ultra':
      return 'Ultra';
    default:
      return effort;
  }
}

export function formatModelMeta(
  rawModel?: string,
  rawEffort?: string,
): { modelLabel?: string; effortLabel?: string } {
  let model = rawModel?.trim();
  let effort = rawEffort?.trim();
  if (model && !effort) {
    const m = model.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    if (m) {
      model = m[1];
      effort = m[2];
    }
  }
  let modelLabel: string | undefined;
  if (model) {
    const lower = model.toLowerCase();
    if (lower === 'sonnet') modelLabel = 'Claude Sonnet';
    else if (lower === 'opus') modelLabel = 'Claude Opus';
    else if (lower === 'haiku') modelLabel = 'Claude Haiku';
    else if (lower.startsWith('gpt-')) {
      modelLabel = model
        .replace(/^gpt-/i, 'GPT-')
        .replace(/-([a-z])/g, (_, c: string) => `-${c.toUpperCase()}`);
    } else if (lower.startsWith('gemini-') || lower.startsWith('claude-')) {
      modelLabel = model
        .split('-')
        .map((seg) => (seg.match(/^[a-z]/) ? seg[0].toUpperCase() + seg.slice(1) : seg))
        .join(' ')
        .replace(/(\d)\s+(\d)/g, '$1.$2');
    } else {
      modelLabel = model;
    }
  }
  return {
    modelLabel,
    effortLabel: formatEffortLabel(effort),
  };
}

export function formatRelativeTime(ts: number, lang?: UiLocale): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr('Just now', '刚刚', lang);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins}m ago`, `${mins}分钟前`, lang);
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return tr(`${hrs}h ago`, `${hrs}小时前`, lang);
  }
  const days = Math.floor(diffSec / 86400);
  return tr(`${days}d ago`, `${days}天前`, lang);
}

function isCodexScratchPath(cwd: string): boolean {
  return /[\\/]documents[\\/]codex[\\/]/i.test(cwd);
}

function isWorktreePath(cwd: string): boolean {
  return /[\\/]\.(?:code-worktree|worktrees?)[\\/]/i.test(cwd);
}

function folderBasename(cwd: string, lang: UiLocale): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return tr('Uncategorized', '未分类', lang);
  if (isCodexScratchPath(cleaned)) return tr('Scratchpad', '临时对话', lang);
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function classifyProjectGroup(
  cwd: string,
  lang: UiLocale,
  remoteHost?: string,
): {
  key: string;
  name: string;
  tag?: string;
  remoteHost?: string;
  fullPath: string;
  isVirtual?: boolean;
} {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (remoteHost) {
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] || remoteHost;
    return {
      key: `ssh:${remoteHost}:${cleaned || '~'}`,
      name,
      tag: `SSH · ${remoteHost}`,
      remoteHost,
      fullPath: cleaned || '~',
      isVirtual: false,
    };
  }
  if (!cleaned) {
    return {
      key: '__uncategorized__',
      name: tr('Uncategorized', '未分类会话', lang),
      fullPath: '',
      isVirtual: true,
    };
  }
  if (isCodexScratchPath(cleaned)) {
    return {
      key: '__codex_scratch__',
      name: tr('Scratchpad', '临时对话', lang),
      tag: tr('Codex Sandbox', 'Codex 沙盒', lang),
      fullPath: cleaned,
      isVirtual: true,
    };
  }
  const normalized = /^[A-Za-z]:/.test(cleaned)
    ? cleaned.replace(/\//g, '\\').toLowerCase()
    : cleaned;
  const parts = cleaned.split(/[\\/]/);
  const name = parts[parts.length - 1] || cleaned;
  const worktree = isWorktreePath(cleaned);
  return {
    key: normalized,
    name,
    tag: worktree ? 'worktree' : undefined,
    fullPath: cleaned,
    isVirtual: !/[\\/]/.test(cleaned),
  };
}

export const SessionList: React.FC<SessionListProps> = ({
  hostName,
  defaultCwd,
  phase,
  latencyMs,
  providers,
  sessions,
  activeKey,
  groupMode,
  onChangeGroupMode,
  onSelectSession,
  refreshing = false,
  onRefresh,
  onCreateSession,
  onOpenSettings,
  onOverlayOpenChange,
  closeOverlayRef,
}) => {
  const { t, lang } = useI18n();
  const [filterProvider, setFilterProvider] = useState<ProviderId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [pinnedKeys, setPinnedKeys] = useState<string[]>(() => loadPinnedSessionKeys());
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [pullDistance, setPullDistance] = useState(0);
  const [isPulling, setIsPulling] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; active: boolean; locked: boolean }>({
    x: 0,
    y: 0,
    active: false,
    locked: false,
  });
  const pullDistanceRef = useRef(0);
  pullDistanceRef.current = pullDistance;
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const PULL_THRESHOLD = 56;
  const MAX_PULL = 84;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleTouchStart = (e: TouchEvent) => {
      if (refreshingRef.current || e.touches.length !== 1) return;
      if (el.scrollTop > 1) return;
      const t = e.touches[0];
      touchStartRef.current = { x: t.clientX, y: t.clientY, active: true, locked: false };
    };

    const handleTouchMove = (e: TouchEvent) => {
      const state = touchStartRef.current;
      if (!state.active || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dy = t.clientY - state.y;
      const dx = t.clientX - state.x;

      if (!state.locked) {
        if (dy <= 0 || el.scrollTop > 1 || Math.abs(dx) > dy) {
          state.active = false;
          return;
        }
        if (dy > 8 && dy > Math.abs(dx) * 1.2) {
          state.locked = true;
          setIsPulling(true);
        } else {
          return;
        }
      }

      if (e.cancelable) {
        e.preventDefault();
      }
      const damped = Math.min(MAX_PULL, Math.round(Math.pow(Math.max(0, dy), 0.85) * 1.6));
      setPullDistance(damped);
    };

    const finishPull = () => {
      const state = touchStartRef.current;
      if (!state.active && !state.locked) return;
      const shouldRefresh = state.locked && pullDistanceRef.current >= PULL_THRESHOLD;
      touchStartRef.current = { x: 0, y: 0, active: false, locked: false };
      setIsPulling(false);
      setPullDistance(0);
      if (shouldRefresh && !refreshingRef.current) {
        onRefreshRef.current();
      }
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    el.addEventListener('touchend', finishPull, { passive: true });
    el.addEventListener('touchcancel', finishPull, { passive: true });
    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
      el.removeEventListener('touchend', finishPull);
      el.removeEventListener('touchcancel', finishPull);
    };
  }, []);

  const availableProviders = useMemo(
    () => providers.filter((p) => p.available),
    [providers],
  );

  const hasAnySsh = useMemo(
    () =>
      providers.some((p) => Boolean(p.version && /SSH:/i.test(p.version))) ||
      sessions.some((s) => Boolean(s.remoteHost)),
    [providers, sessions],
  );

  const [newProvider, setNewProvider] = useState<ProviderId>('antigravity');
  const [newCwd, setNewCwd] = useState(defaultCwd);
  const [newRemoteHost, setNewRemoteHost] = useState<string | undefined>(undefined);
  const [newModel, setNewModel] = useState<string>('');
  const [newEffort, setNewEffort] = useState<string>('');
  const [newPrompt, setNewPrompt] = useState('');

  const selectedProviderModels = useMemo<ProviderModelOption[]>(() => {
    const found = providers.find((p) => p.id === newProvider);
    return found?.models || [];
  }, [providers, newProvider]);

  const selectedModelOption = useMemo<ProviderModelOption | undefined>(() => {
    if (selectedProviderModels.length === 0) return undefined;
    return (
      selectedProviderModels.find((m) => m.id === newModel) ||
      selectedProviderModels.find((m) => m.isDefault) ||
      selectedProviderModels[0]
    );
  }, [selectedProviderModels, newModel]);

  const syncDefaultsForProvider = (providerId: ProviderId) => {
    const models = providers.find((p) => p.id === providerId)?.models || [];
    const def = models.find((m) => m.isDefault) || models[0];
    setNewModel(def?.id || '');
    setNewEffort(def?.defaultEffort || '');
  };

  useEffect(() => {
    if (!modeMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (modeMenuRef.current && !modeMenuRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModeMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modeMenuOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  useLayoutEffect(() => {
    onOverlayOpenChange?.(creating || drawerOpen || searchOpen);
  }, [creating, drawerOpen, searchOpen, onOverlayOpenChange]);

  useEffect(() => {
    if (!closeOverlayRef) return;
    closeOverlayRef.current = () => {
      if (creating) {
        setCreating(false);
      } else if (drawerOpen) {
        setDrawerOpen(false);
      } else if (searchOpen) {
        setSearch('');
        setSearchOpen(false);
      }
    };
    return () => {
      closeOverlayRef.current = null;
    };
  }, [closeOverlayRef, creating, drawerOpen, searchOpen]);

  const openCreateModal = (
    presetCwd?: string,
    presetRemoteHost?: string,
    presetProvider?: ProviderId,
  ) => {
    const matching = availableProviders.filter((p) => canCreateOn(p, presetRemoteHost));
    const preferred = (filterProvider !== 'all' && matching.find((p) => p.id === filterProvider)?.id)
      || presetProvider || matching[0]?.id || availableProviders[0]?.id || 'codex';
    setNewProvider(preferred);
    syncDefaultsForProvider(preferred);
    setNewCwd(presetCwd || (presetRemoteHost ? '~' : defaultCwd));
    setNewRemoteHost(presetRemoteHost);
    setNewPrompt('');
    setDrawerOpen(false);
    setModeMenuOpen(false);
    setCreating(true);
  };

  const remoteTargets = new Set(availableProviders.flatMap((p) =>
    (p.sshHosts ?? []).filter((h) => canCreateOn(p, h.alias)).map((h) => h.alias),
  ));
  const target = getSessionTarget(
    availableProviders.find((p) => p.id === newProvider), newRemoteHost, newCwd,
  );

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!target) return;
    onCreateSession(
      target.provider,
      target.cwd,
      newPrompt.trim() || undefined,
      target.remoteHost,
      newModel.trim() || undefined,
      newEffort.trim() || undefined,
    );
    setCreating(false);
  };

  const pinnedKeySet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const togglePinSession = (key: string) => {
    setPinnedKeys((prev) => {
      const exists = prev.includes(key);
      const next = exists ? prev.filter((k) => k !== key) : [key, ...prev];
      savePinnedSessionKeys(next);
      return next;
    });
  };

  const providerScopedSessions = useMemo(() => {
    if (filterProvider === 'all') return sessions;
    return sessions.filter((s) => s.provider === filterProvider);
  }, [sessions, filterProvider]);

  const statusCounts = useMemo(() => {
    let active = 0;
    let waiting = 0;
    let pinned = 0;
    for (const s of providerScopedSessions) {
      if (s.status === 'running') active += 1;
      if (s.status === 'waiting_approval' || s.status === 'waiting_input') waiting += 1;
      if (pinnedKeySet.has(`${s.provider}:${s.id}`)) pinned += 1;
    }
    return { active, waiting, pinned };
  }, [providerScopedSessions, pinnedKeySet]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return providerScopedSessions.filter((s) => {
      const key = `${s.provider}:${s.id}`;
      if (statusFilter === 'active' && s.status !== 'running') return false;
      if (
        statusFilter === 'waiting' &&
        s.status !== 'waiting_approval' &&
        s.status !== 'waiting_input'
      ) {
        return false;
      }
      if (statusFilter === 'pinned' && !pinnedKeySet.has(key)) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        (s.remoteHost || '').toLowerCase().includes(q) ||
        s.provider.toLowerCase().includes(q) ||
        providerBadgeLabel(s.provider).toLowerCase().includes(q)
      );
    });
  }, [providerScopedSessions, statusFilter, pinnedKeySet, search]);

  // Recent mode: waiting approval/input first, then pinned, then running, then updatedAt desc
  const recentOrderedSessions = useMemo(() => {
    const priorityRank = (s: SessionSummary): number => {
      if (s.status === 'waiting_approval' || s.status === 'waiting_input') return 3;
      if (pinnedKeySet.has(`${s.provider}:${s.id}`)) return 2;
      if (s.status === 'running') return 1;
      return 0;
    };
    return [...filteredSessions].sort((a, b) => {
      const rankDiff = priorityRank(b) - priorityRank(a);
      if (rankDiff !== 0) return rankDiff;
      return b.updatedAt - a.updatedAt;
    });
  }, [filteredSessions, pinnedKeySet]);

  const pinnedHighlightSessions = useMemo(() => {
    if (groupMode !== 'project' || statusFilter !== 'all' || search.trim()) return [];
    return filteredSessions
      .filter((s) => pinnedKeySet.has(`${s.provider}:${s.id}`))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [groupMode, statusFilter, search, filteredSessions, pinnedKeySet]);

  const projectGroups = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, ProjectGroup>();
    for (const s of filteredSessions) {
      const info = classifyProjectGroup(s.cwd, lang, s.remoteHost);
      let group = map.get(info.key);
      if (!group) {
        group = {
          key: info.key,
          name: info.name,
          tag: info.tag,
          remoteHost: info.remoteHost,
          fullPath: info.fullPath,
          isVirtual: info.isVirtual,
          sessions: [],
          providers: [],
          latestSession: s,
          latestUpdatedAt: s.updatedAt,
          hasRunning: false,
          hasWaiting: false,
        };
        map.set(info.key, group);
      }
      group.sessions.push(s);
      if (!group.providers.includes(s.provider)) {
        group.providers.push(s.provider);
      }
      if (s.updatedAt > group.latestUpdatedAt) {
        group.latestUpdatedAt = s.updatedAt;
        group.latestSession = s;
      }
      if (s.status === 'running') group.hasRunning = true;
      if (s.status === 'waiting_approval' || s.status === 'waiting_input') group.hasWaiting = true;
    }

    return Array.from(map.values()).sort((a, b) => {
      const aUrgent = a.hasRunning || a.hasWaiting ? 1 : 0;
      const bUrgent = b.hasRunning || b.hasWaiting ? 1 : 0;
      if (aUrgent !== bUrgent) return bUrgent - aUrgent;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });
  }, [filteredSessions, lang]);

  const isGroupExpanded = (group: ProjectGroup): boolean => {
    if (search.trim() || statusFilter !== 'all') return true;
    if (expandedGroups[group.key] !== undefined) {
      return expandedGroups[group.key];
    }
    if (activeKey && group.sessions.some((s) => `${s.provider}:${s.id}` === activeKey)) {
      return true;
    }
    return false;
  };

  const toggleGroup = (group: ProjectGroup) => {
    const currentlyExpanded = isGroupExpanded(group);
    setExpandedGroups((prev) => ({
      ...prev,
      [group.key]: !currentlyExpanded,
    }));
  };

  const activeChannelName = useMemo(() => {
    if (filterProvider === 'all') return t('All Sessions', '全部会话');
    const found = providers.find((p) => p.id === filterProvider);
    return found?.displayName || providerBadgeLabel(filterProvider);
  }, [filterProvider, providers, t]);

  const activeChannelTotal = useMemo(() => {
    if (filterProvider === 'all') return sessions.length;
    return sessions.filter((s) => s.provider === filterProvider).length;
  }, [filterProvider, sessions]);

  const headerSubtitle = useMemo(() => {
    if (phase === 'connecting') return t('Connecting...', '正在连接...');
    if (phase !== 'connected') return t('Disconnected', '未连接');
    if (groupMode === 'project') {
      return lang === 'zh'
        ? `按项目分组 · ${projectGroups.length} 个项目`
        : `Grouped by project · ${projectGroups.length} ${projectGroups.length === 1 ? 'project' : 'projects'}`;
    }
    return t('Sorted by last activity', '按最后活跃时间排序');
  }, [phase, groupMode, projectGroups.length, lang, t]);

  const renderSessionCard = (session: SessionSummary, inGroup = false) => {
    const key = `${session.provider}:${session.id}`;
    const isSelected = key === activeKey;
    const isPinned = pinnedKeySet.has(key);
    const isRunning = session.status === 'running';
    const isUrgent =
      session.status === 'waiting_approval' || session.status === 'waiting_input';
    const { modelLabel, effortLabel } = formatModelMeta(session.model, session.reasoningEffort);

    return (
      <div
        key={inGroup ? `group-${key}` : key}
        role="button"
        tabIndex={0}
        className={`session-item ${isSelected ? 'selected' : ''} ${isPinned ? 'pinned' : ''} ${
          isRunning ? 'running' : ''
        } ${isUrgent ? 'urgent' : ''}`}
        onClick={() => onSelectSession(session)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectSession(session);
          }
        }}
      >
        <div className="session-item-top">
          <div className="session-item-badges">
            <span className={`provider-tag provider-${session.provider}`}>
              {providerBadgeLabel(session.provider)}
            </span>
            {session.remoteHost && <span className="ssh-badge">SSH</span>}
            {!inGroup && (
              <span className="session-project-inline">{folderBasename(session.cwd, lang)}</span>
            )}
          </div>
          <div className="session-item-right">
            {session.status === 'idle' ? (
              <span className="session-time">{formatRelativeTime(session.updatedAt, lang)}</span>
            ) : (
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
                {session.status === 'waiting_approval' && (
                  <>
                    <ShieldAlert size={11} /> {t('Approve', '等你审批')}
                  </>
                )}
                {session.status === 'waiting_input' && t('Input needed', '等你回答')}
                {session.status === 'error' && t('Error', '出错')}
              </span>
            )}
            <button
              type="button"
              className={`session-pin-btn ${isPinned ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                togglePinSession(key);
              }}
              title={isPinned ? t('Unpin session', '取消置顶') : t('Pin session', '置顶会话')}
              aria-label={isPinned ? t('Unpin session', '取消置顶') : t('Pin session', '置顶会话')}
              aria-pressed={isPinned}
            >
              <Pin size={12} />
            </button>
          </div>
        </div>
        <div className="session-title">{session.title}</div>
        {(modelLabel || effortLabel) && (
          <div className="session-model-row">
            <Cpu size={11} />
            {modelLabel && <span className="model-chip">{modelLabel}</span>}
            {effortLabel && <span className="effort-chip">{effortLabel}</span>}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar">
      <header className="sidebar-header compact-bar">
        {searchOpen ? (
          <div className="header-search-row">
            <div className="search-box compact">
              <Search size={14} />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSearch('');
                    setSearchOpen(false);
                  }
                }}
                placeholder={t('Search projects, hosts, or sessions...', '搜索项目、主机或会话...')}
              />
              {search && (
                <button
                  type="button"
                  className="clear-search"
                  onClick={() => {
                    setSearch('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label={t('Clear search', '清空搜索')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="header-search-cancel"
              onClick={() => {
                setSearch('');
                setSearchOpen(false);
              }}
            >
              {t('Cancel', '取消')}
            </button>
          </div>
        ) : (
          <>
            <div className="header-left-cluster">
              <button
                type="button"
                className="drawer-trigger-btn"
                onClick={() => {
                  setModeMenuOpen(false);
                  setDrawerOpen(true);
                }}
                title={t('Open navigation drawer', '打开导航侧边栏')}
                aria-label={t('Open navigation drawer', '打开导航侧边栏')}
              >
                <Menu size={17} />
                <span className={`conn-dot drawer-trigger-dot ${phase}`} />
              </button>
              <button
                type="button"
                className="header-channel-btn"
                onClick={() => {
                  setModeMenuOpen(false);
                  setDrawerOpen(true);
                }}
                title={t('Switch agent channel or check host status', '切换 Agent 渠道或查看主机状态')}
              >
                <div className="header-channel-title-row">
                  <strong>{activeChannelName}</strong>
                  <span className="header-channel-count">
                    {search.trim() || statusFilter !== 'all'
                      ? filteredSessions.length
                      : activeChannelTotal}
                  </span>
                </div>
                <span className="header-channel-sub">{headerSubtitle}</span>
              </button>
            </div>

            <div className="header-actions">
              <button
                type="button"
                className="icon-btn"
                onClick={() => {
                  setModeMenuOpen(false);
                  setSearchOpen(true);
                }}
                title={t('Search projects or sessions', '搜索项目或会话')}
                aria-label={t('Search projects or sessions', '搜索项目或会话')}
              >
                <Search size={16} />
              </button>

              <div className="mode-menu-anchor" ref={modeMenuRef}>
                <button
                  type="button"
                  className={`mode-trigger-btn ${modeMenuOpen ? 'open' : ''}`}
                  onClick={() => setModeMenuOpen((v) => !v)}
                  title={t('Switch view mode', '切换展示模式')}
                  aria-haspopup="menu"
                  aria-expanded={modeMenuOpen}
                >
                  {groupMode === 'project' ? <FolderKanban size={14} /> : <Clock size={14} />}
                  <span>{groupMode === 'project' ? t('Projects', '项目') : t('Recent', '最近')}</span>
                  <ChevronDown size={13} className="mode-trigger-caret" />
                </button>

                {modeMenuOpen && (
                  <div className="mode-popover" role="menu" aria-label={t('View mode', '展示模式单选')}>
                    <div className="mode-popover-header">{t('View Mode', '展示模式（单选）')}</div>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupMode === 'recent'}
                      className={`mode-popover-item ${groupMode === 'recent' ? 'active' : ''}`}
                      onClick={() => {
                        onChangeGroupMode('recent');
                        setModeMenuOpen(false);
                      }}
                    >
                      <span className={`mode-radio-dot ${groupMode === 'recent' ? 'checked' : ''}`} />
                      <div className="mode-popover-text">
                        <strong>{t('Recent Sessions', '最近会话')}</strong>
                        <span>{t('All sessions ordered by last activity', '按最后活跃时间倒序展示全部')}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={groupMode === 'project'}
                      className={`mode-popover-item ${groupMode === 'project' ? 'active' : ''}`}
                      onClick={() => {
                        onChangeGroupMode('project');
                        setModeMenuOpen(false);
                      }}
                    >
                      <span className={`mode-radio-dot ${groupMode === 'project' ? 'checked' : ''}`} />
                      <div className="mode-popover-text">
                        <strong>{t('By Project', '项目分组')}</strong>
                        <span>{t('Group by local and SSH folders', '按本地与 SSH 目录聚合展示')}</span>
                      </div>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </header>

      {(providerScopedSessions.length > 0 || statusFilter !== 'all') && (
        <div className="status-filter-strip" role="tablist" aria-label={t('Filter by status', '按会话状态筛选')}>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'all'}
            className={`status-filter-pill ${statusFilter === 'all' ? 'active' : ''}`}
            onClick={() => setStatusFilter('all')}
          >
            <span>{t('All', '全部')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'active'}
            className={`status-filter-pill ${statusFilter === 'active' ? 'active' : ''}`}
            onClick={() => setStatusFilter('active')}
          >
            <span>{t('Running', '运行中')}</span>
            {statusCounts.active > 0 && (
              <span className="filter-pill-badge running">{statusCounts.active}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'waiting'}
            className={`status-filter-pill ${statusFilter === 'waiting' ? 'active' : ''}`}
            onClick={() => setStatusFilter('waiting')}
          >
            <span>{t('Approval', '待审批')}</span>
            {statusCounts.waiting > 0 && (
              <span className="filter-pill-badge waiting">{statusCounts.waiting}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'pinned'}
            className={`status-filter-pill ${statusFilter === 'pinned' ? 'active' : ''}`}
            onClick={() => setStatusFilter('pinned')}
          >
            <Pin size={11} />
            <span>{t('Pinned', '已置顶')}</span>
            {statusCounts.pinned > 0 && (
              <span className="filter-pill-badge">{statusCounts.pinned}</span>
            )}
          </button>
        </div>
      )}

      <div className="session-scroll" ref={scrollRef}>
        <div
          className={`ptr-indicator ${isPulling ? 'pulling' : ''} ${refreshing ? 'refreshing' : ''} ${
            pullDistance >= PULL_THRESHOLD ? 'ready' : ''
          }`}
          style={{
            height: refreshing ? 40 : pullDistance,
            opacity: refreshing ? 1 : Math.min(1, pullDistance / (PULL_THRESHOLD * 0.7)),
          }}
          aria-live="polite"
        >
          <div className="ptr-inner">
            <RefreshCw
              size={14}
              className={`ptr-icon ${refreshing ? 'spinning' : ''}`}
              style={
                refreshing
                  ? undefined
                  : { transform: `rotate(${Math.min(180, (pullDistance / PULL_THRESHOLD) * 180)}deg)` }
              }
            />
            <span>
              {refreshing
                ? t('Syncing latest sessions...', '正在同步最新会话...')
                : pullDistance >= PULL_THRESHOLD
                  ? t('Release to refresh', '释放立即刷新')
                  : t('Pull down to refresh', '下拉刷新会话列表')}
            </span>
          </div>
        </div>
        {filteredSessions.length === 0 ? (
          <div className="empty-state">
            <Terminal size={28} />
            <p>
              {filterProvider !== 'all' &&
              !providers.find((p) => p.id === filterProvider)?.available
                ? providers.find((p) => p.id === filterProvider)?.reason ||
                  t('This agent is not installed', '该 Agent 未安装')
                : statusFilter === 'active'
                  ? t('No running sessions right now', '当前没有正在运行中的会话')
                  : statusFilter === 'waiting'
                    ? t('No sessions waiting for approval or input', '当前没有等待审批或回答的会话')
                    : statusFilter === 'pinned'
                      ? t('No pinned sessions yet. Tap the pin icon on any session card.', '暂无置顶会话，点击任意会话右上角的图钉即可置顶')
                      : search.trim()
                        ? t('No matching projects or sessions', '没有匹配当前关键词的项目或会话')
                        : t('No sessions yet. Open the top-left menu and tap "New Agent Session".', '暂无会话，点击左上角菜单中的「新建远程 Agent 会话」开始任务')}
            </p>
          </div>
        ) : groupMode === 'recent' ? (
          <div className="quick-continue-list">
            {recentOrderedSessions.map((session) => renderSessionCard(session, false))}
          </div>
        ) : (
          <div className="project-groups-list">
            {pinnedHighlightSessions.length > 0 && (
              <div className="pinned-section">
                <div className="pinned-section-head">
                  <Pin size={12} />
                  <span>{t('Pinned', '置顶会话')}</span>
                  <span className="project-count">{pinnedHighlightSessions.length}</span>
                </div>
                <div className="pinned-section-list">
                  {pinnedHighlightSessions.map((session) => renderSessionCard(session, false))}
                </div>
              </div>
            )}
            {projectGroups.map((group) => {
                const expanded = isGroupExpanded(group);
                return (
                  <div key={group.key} className="project-group">
                    <div className="project-group-header">
                      <button
                        type="button"
                        className="project-group-toggle"
                        onClick={() => toggleGroup(group)}
                      >
                        <span className="project-chevron">
                          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </span>
                        <span className="project-folder-icon">
                          {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
                        </span>
                        <div className="project-group-info">
                          <div className="project-group-title-row">
                            <strong>{group.name}</strong>
                            {group.tag && <span className="project-tag">{group.tag}</span>}
                            <span className="project-count">{group.sessions.length}</span>
                            {group.hasWaiting && (
                              <span className="group-dot waiting" title={t('Pending approval', '待确认')} />
                            )}
                            {group.hasRunning && (
                              <span className="group-running-pill" title={t('Task running in project', '组内有任务正在处理')}>
                                <span className="running-wave" aria-hidden="true">
                                  <i />
                                  <i />
                                  <i />
                                </span>
                                <span>{t('Running', '处理中')}</span>
                              </span>
                            )}
                          </div>
                          <div className="project-preview-row">
                            <span className="project-preview-text">
                              {group.latestSession.title}
                            </span>
                            <span className="project-preview-time">
                              {formatRelativeTime(group.latestUpdatedAt, lang)}
                            </span>
                          </div>
                        </div>
                      </button>
                      {!group.isVirtual && (
                        <button
                          type="button"
                          className="project-add-btn"
                          onClick={() =>
                            openCreateModal(
                              group.fullPath,
                              group.remoteHost,
                              group.latestSession.provider,
                            )
                          }
                          title={t(`New session in ${group.name}`, `在 ${group.name} 中新建会话`)}
                          aria-label={t(`New session in ${group.name}`, `在 ${group.name} 中新建会话`)}
                        >
                          <Plus size={14} />
                        </button>
                      )}
                    </div>

                    {expanded && (
                      <div className="project-group-body">
                        {!group.isVirtual && (
                          <div className="project-expanded-path">
                            {group.remoteHost
                              ? `SSH (${group.remoteHost}) · ${group.fullPath}`
                              : group.fullPath}
                          </div>
                        )}
                        {group.sessions.map((session) => renderSessionCard(session, true))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
        )}
      </div>

      {/* Collapsible Left Navigation Drawer */}
      <div className={`nav-drawer-root ${drawerOpen ? 'open' : ''}`} aria-hidden={!drawerOpen}>
        <div className="nav-drawer-backdrop" onClick={() => setDrawerOpen(false)} />
        <div className="nav-drawer-panel" role="dialog" aria-label={t('DeskPilot navigation drawer', 'DeskPilot 导航侧边栏')}>
          <div className="nav-drawer-brand">
            <div className="nav-drawer-brand-left">
              <span className="nav-drawer-logo">DP</span>
              <strong>DeskPilot</strong>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setDrawerOpen(false)}
              aria-label={t('Close drawer', '关闭侧边栏')}
            >
              <X size={16} />
            </button>
          </div>

          <div className="nav-drawer-section">
            <div className="drawer-host-card">
              <div className="drawer-host-top">
                <div className="drawer-host-name">
                  <span className={`conn-dot ${phase}`} />
                  <strong>{hostName || t('Local Host', '本机电脑')}</strong>
                </div>
                <span className={`drawer-host-pill ${phase}`}>
                  {phase === 'connected'
                    ? t('Online', '在线')
                    : phase === 'connecting'
                      ? t('Connecting', '连接中')
                      : t('Offline', '离线')}
                </span>
              </div>
              <div className="drawer-host-meta">
                <span>
                  {lang === 'zh'
                    ? `${availableProviders.length} 个 Agent 在线${hasAnySsh ? ' · 含 SSH' : ''}`
                    : `${availableProviders.length} ${availableProviders.length === 1 ? 'agent' : 'agents'} online${hasAnySsh ? ' · SSH' : ''}`}
                </span>
                {typeof latencyMs === 'number' && (
                  <span className="drawer-host-rtt">{latencyMs}ms</span>
                )}
              </div>
              <div className="drawer-host-actions">
                <button
                  type="button"
                  className="drawer-host-btn"
                  onClick={() => {
                    onRefresh();
                    setDrawerOpen(false);
                  }}
                >
                  <RefreshCw size={13} className={refreshing ? 'ptr-icon spinning' : undefined} />
                  <span>{refreshing ? t('Syncing...', '同步中...') : t('Refresh', '刷新列表')}</span>
                </button>
                <button
                  type="button"
                  className="drawer-host-btn"
                  onClick={() => {
                    setDrawerOpen(false);
                    onOpenSettings();
                  }}
                >
                  <Settings size={13} />
                  <span>{t('Settings', '连接与设置')}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="nav-drawer-channels">
            <div className="nav-drawer-label">{t('Agent Channels', 'Agent 渠道')}</div>
            <button
              type="button"
              className={`drawer-channel-item ${filterProvider === 'all' ? 'active' : ''}`}
              onClick={() => {
                setFilterProvider('all');
                setDrawerOpen(false);
              }}
            >
              <span className="drawer-channel-left">
                <span className="p-dot p-dot-all" />
                <span className="drawer-channel-name">{t('All Sessions', '全部会话')}</span>
              </span>
              <span className="drawer-channel-badge">{sessions.length}</span>
            </button>

            {providers.map((p) => {
              const count = sessions.filter((s) => s.provider === p.id).length;
              const isActive = filterProvider === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`drawer-channel-item ${isActive ? 'active' : ''} ${
                    !p.available ? 'offline' : ''
                  }`}
                  onClick={() => {
                    setFilterProvider(p.id);
                    setDrawerOpen(false);
                  }}
                  title={p.reason || p.version || p.displayName}
                >
                  <span className="drawer-channel-left">
                    <span className={`p-dot p-dot-${p.id}`} />
                    <span className="drawer-channel-name-wrap">
                      <span className="drawer-channel-name">{p.displayName}</span>
                      {p.version && /SSH:/i.test(p.version) && (
                        <span className="drawer-channel-sub">{t('Includes SSH', '含 SSH 远端')}</span>
                      )}
                    </span>
                  </span>
                  <span className="drawer-channel-badge">
                    {p.available ? count : t('N/A', '未装')}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="nav-drawer-footer">
            <button
              type="button"
              className="drawer-primary-btn"
              onClick={() => openCreateModal()}
              disabled={availableProviders.length === 0}
            >
              <Plus size={15} />
              <span>{t('New Agent Session', '新建远程 Agent 会话')}</span>
            </button>
          </div>
        </div>
      </div>

      {creating && (
        <div className="modal-backdrop" onClick={() => setCreating(false)}>
          <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                <Sparkles size={17} /> {t('New Agent Session', '新建远程 Agent 会话')}
              </h3>
              <button type="button" className="icon-btn" onClick={() => setCreating(false)}>
                <X size={18} />
              </button>
            </div>
            <form className="modal-form" onSubmit={handleCreateSubmit}>
              <label>
                <span>{t('Execution host', '执行主机')}</span>
                <select
                  className="modal-select"
                  value={newRemoteHost ?? ''}
                  onChange={(e) => {
                    const host = e.target.value || undefined;
                    setNewRemoteHost(host);
                    setNewCwd(host ? '~' : defaultCwd);
                  }}
                >
                  <option value="">{t('Local', '本机')}</option>
                  {newRemoteHost && !remoteTargets.has(newRemoteHost) && (
                    <option disabled value={newRemoteHost}>SSH · {newRemoteHost}</option>
                  )}
                  {[...remoteTargets].map((host) => (
                    <option key={host} value={host}>SSH · {host}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>{t('Select Agent', '选择 Agent')}</span>
                <div className="provider-radio-grid">
                  {availableProviders.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      disabled={!canCreateOn(p, newRemoteHost)}
                      className={`radio-card ${newProvider === p.id ? 'active' : ''}`}
                      onClick={() => {
                        setNewProvider(p.id);
                        syncDefaultsForProvider(p.id);
                      }}
                    >
                      <strong>{p.displayName}</strong>
                      <span>{p.version || t('Ready', '就绪')}</span>
                    </button>
                  ))}
                </div>
              </label>

              {selectedProviderModels.length > 0 && (
                <div className="modal-model-grid">
                  <label>
                    <span>{t('Model', '模型（Model）')}</span>
                    <select
                      className="modal-select"
                      value={newModel}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setNewModel(nextId);
                        const opt = selectedProviderModels.find((m) => m.id === nextId);
                        if (opt?.supportedEfforts?.length) {
                          if (!opt.supportedEfforts.includes(newEffort)) {
                            setNewEffort(opt.defaultEffort || opt.supportedEfforts[0] || '');
                          }
                        } else {
                          setNewEffort('');
                        }
                      }}
                    >
                      <option value="">{t('Default model', '默认模型')}</option>
                      {selectedProviderModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName}
                          {m.isDefault ? t(' (Default)', '（默认）') : ''}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selectedModelOption?.supportedEfforts &&
                    selectedModelOption.supportedEfforts.length > 0 && (
                      <label>
                        <span>{t('Reasoning Effort', '推理等级（Reasoning Effort）')}</span>
                        <div className="effort-pills-row">
                          <button
                            type="button"
                            className={`effort-pill-btn ${newEffort === '' ? 'active' : ''}`}
                            onClick={() => setNewEffort('')}
                          >
                            {t('Default', '默认')}
                          </button>
                          {selectedModelOption.supportedEfforts.map((ef) => (
                            <button
                              key={ef}
                              type="button"
                              className={`effort-pill-btn ${newEffort === ef ? 'active' : ''}`}
                              onClick={() => setNewEffort(ef)}
                            >
                              {formatEffortLabel(ef)}
                            </button>
                          ))}
                        </div>
                      </label>
                    )}
                </div>
              )}

              <label>
                <span>
                  {newRemoteHost
                    ? t(`SSH (${newRemoteHost}) Remote Directory (cwd)`, `SSH (${newRemoteHost}) 远端项目目录（cwd）`)
                    : t('Working Directory (cwd)', '电脑项目工作目录（cwd）')}
                </span>
                <input
                  type="text"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                  placeholder={t('e.g. ~/projects/my-app', '例如：d:\\dev_workspace\\my-project')}
                  required
                />
              </label>

              <label>
                <span>{t('Initial Prompt (Optional)', '首条指令（可选，留空仅创建会话）')}</span>
                <textarea
                  rows={3}
                  value={newPrompt}
                  onChange={(e) => setNewPrompt(e.target.value)}
                  placeholder={t('e.g. Check git status and summarize recent changes', '例如：检查一下 git status 并总结最近改动')}
                />
              </label>

              {!target && newCwd.trim() && (
                <span role="alert">{t('Select an available agent and writable host.', '请选择可用的 Agent 和可写主机。')}</span>
              )}
              <div className="modal-actions">
                <button type="button" className="btn-ghost" onClick={() => setCreating(false)}>
                  {t('Cancel', '取消')}
                </button>
                <button type="submit" className="btn-primary" disabled={!target}>
                  {t('Start Session', '立即启动')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </aside>
  );
};
