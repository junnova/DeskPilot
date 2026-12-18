import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bell, Terminal, X } from 'lucide-react';
import {
  makeSessionKey,
  type ChatMessage,
  type ClaudePermissionMode,
  type ClientMessage,
  type InteractionReply,
  type InteractionRequest,
  type MessageAttachment,
  type ProviderId,
  type ProviderStatus,
  type ServerMessage,
  type SessionSummary,
} from '@deskpilot/protocol';
import { PromptRequests } from './lib/promptRequests';
import {
  mergeHistoryWithPendingOptimistic,
  removeChatMessageById,
  upsertChatMessage,
} from './lib/messageSync';
import { ChatView } from './components/ChatView';
import { PairingScreen } from './components/PairingScreen';
import { SessionList } from './components/SessionList';
import { ExitConfirmation, type ExitConfirmationMode } from './components/ExitConfirmation';
import { SettingsModal } from './components/SettingsModal';
import { LocaleProvider, resolveUiLocale, tr } from './lib/i18n';
import { establishAuthCookie } from './lib/media';
import { fireBrowserNotification } from './lib/notifications';
import { hasConnectionPage, installExitGuard } from './lib/exitGuard';
import {
  loadPreferences,
  savePreferences,
  type UserPreferences,
} from './lib/preferences';
import { routeVoiceCommand } from './lib/voice';
import {
  DeskPilotWsClient,
  getActiveHostId,
  loadSavedHosts,
  normalizeBaseUrl,
  removeHostProfile,
  saveHostProfile,
  type ConnectionPhase,
  type SavedHost,
} from './lib/wsClient';

interface ToastBanner {
  id: string;
  title: string;
  body: string;
  provider?: ProviderId;
  sessionId?: string;
  kind?: 'info' | 'warning' | 'error';
}

export const App: React.FC = () => {
  const pendingDeepLinkSessionRef = useRef<string | null>(null);
  const [savedHosts, setSavedHosts] = useState<SavedHost[]>(() => loadSavedHosts());
  const [activeHost, setActiveHost] = useState<SavedHost | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const deepSession = params.get('session')?.trim();
    if (deepSession) {
      pendingDeepLinkSessionRef.current = deepSession;
      params.delete('session');
    }

    // 1. Check URL query ?token=... (QR code one-scan auto-pairing)
    const qrToken = params.get('token')?.trim();
    if (qrToken) {
      const qrBaseUrl = normalizeBaseUrl(params.get('url') || window.location.origin);
      const profile: SavedHost = {
        id: `host-${Date.now()}`,
        name: params.get('name')?.trim() || window.location.hostname || 'DeskPilot Host',
        baseUrl: qrBaseUrl,
        token: qrToken,
        lastConnectedAt: Date.now(),
      };
      const updated = saveHostProfile(profile);
      setSavedHosts(updated);
      // Clean sensitive token & transient deep-link params out of browser address bar
      params.delete('token');
      const nextUrl =
        window.location.pathname + (params.toString() ? `?${params.toString()}` : '');
      window.history.replaceState({}, '', nextUrl);
      return profile;
    }

    if (deepSession) {
      const nextUrl =
        window.location.pathname + (params.toString() ? `?${params.toString()}` : '');
      window.history.replaceState({}, '', nextUrl);
    }

    // 2. Restore previously saved host
    const hosts = loadSavedHosts();
    const activeId = getActiveHostId();
    return hosts.find((h) => h.id === activeId) || hosts[0] || null;
  });

  const [phase, setPhase] = useState<ConnectionPhase>('disconnected');
  const [connError, setConnError] = useState<string | undefined>();
  const [hostName, setHostName] = useState<string>('');
  const [defaultCwd, setDefaultCwd] = useState<string>('');
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionKey, setActiveSessionKey] = useState<string | null>(null);
  const [messagesByKey, setMessagesByKey] = useState<Record<string, ChatMessage[]>>({});
  const [interactionsByKey, setInteractionsByKey] = useState<
    Record<string, InteractionRequest[]>
  >({});
  const [loadingHistoryKey, setLoadingHistoryKey] = useState<string | null>(null);
  const [refreshingHistoryKey, setRefreshingHistoryKey] = useState<string | null>(null);
  const [refreshingSessions, setRefreshingSessions] = useState(false);
  const [writerLockedByKey, setWriterLockedByKey] = useState<Record<string, boolean>>({});
  const [forkingKey, setForkingKey] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exitConfirmationMode, setExitConfirmationMode] = useState<ExitConfirmationMode | null>(
    null,
  );
  const exitConfirmationOpen = exitConfirmationMode !== null;
  const [listOverlayOpen, setListOverlayOpen] = useState(false);
  const closeListOverlayRef = useRef<(() => void) | null>(null);
  const [chatOverlayOpen, setChatOverlayOpen] = useState(false);
  const closeChatOverlayRef = useRef<(() => void) | null>(null);
  const [cloudAsrProvider, setCloudAsrProvider] = useState<string>('none');
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadPreferences());
  const [toast, setToast] = useState<ToastBanner | null>(null);
  const [restoredDraft, setRestoredDraft] = useState<{
    sessionId: string;
    text: string;
    nonce: number;
  } | null>(null);
  const optimisticPromptsRef = useRef<
    Map<
      string,
      {
        key: string;
        sessionId: string;
        messageId: string;
        text: string;
      }
    >
  >(new Map());

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  // Apply Graphite Dark / Outdoor Light theme (auto-following OS when set to 'system')
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const resolved =
        prefs.theme === 'system' ? (mq.matches ? 'light' : 'dark') : prefs.theme;
      document.documentElement.dataset.theme = resolved;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) {
        meta.setAttribute('content', resolved === 'light' ? '#f4f5f7' : '#09090b');
      }
    };
    apply();
    mq.addEventListener?.('change', apply);
    return () => mq.removeEventListener?.('change', apply);
  }, [prefs.theme]);

  // Keep app root pinned to the live visual viewport when mobile soft keyboards open
  // (fallback for browsers such as iOS Safari that ignore interactive-widget=resizes-content).
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const syncViewport = () => {
      const layoutHeight = window.innerHeight;
      const heightDiff = layoutHeight - vv.height;
      const hasVisualShrink = Math.abs(heightDiff) > 2 || vv.offsetTop > 1;
      if (hasVisualShrink) {
        root.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
        root.style.setProperty('--app-offset-top', `${Math.round(vv.offsetTop)}px`);
      } else {
        root.style.removeProperty('--app-height');
        root.style.removeProperty('--app-offset-top');
      }
      if (heightDiff > 120) {
        root.dataset.keyboardOpen = 'true';
      } else {
        delete root.dataset.keyboardOpen;
      }
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--app-offset-top');
      delete root.dataset.keyboardOpen;
    };
  }, []);

  const updatePrefs = useCallback((patch: Partial<UserPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePreferences(next);
      if (patch.sessionLimit && patch.sessionLimit !== prev.sessionLimit) {
        clientRef.current?.send({ type: 'sessions.list', limit: patch.sessionLimit });
      }
      return next;
    });
  }, []);

  const clientRef = useRef<DeskPilotWsClient | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  activeKeyRef.current = activeSessionKey;
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const messageHandlerRef = useRef<(msg: ServerMessage) => void>(() => {});
  const refreshTimeoutRef = useRef<number | null>(null);
  const historyRefreshTimeoutRef = useRef<number | null>(null);
  const lastAutoRefreshAtRef = useRef<number>(0);
  const prompts = useMemo(
    () => new PromptRequests(),
    [activeHost?.id, activeHost?.baseUrl, activeHost?.token],
  );
  const sendToBridge = (msg: ClientMessage) =>
    clientRef.current?.send(msg) ?? false;

  const requestRefreshSessions = useCallback((silent = false) => {
    const client = clientRef.current;
    if (!client) return;
    if (!silent) {
      setRefreshingSessions(true);
      if (refreshTimeoutRef.current !== null) {
        window.clearTimeout(refreshTimeoutRef.current);
      }
      refreshTimeoutRef.current = window.setTimeout(() => {
        refreshTimeoutRef.current = null;
        setRefreshingSessions(false);
      }, 8000);
    }
    client.send({
      type: 'sessions.list',
      limit: prefsRef.current.sessionLimit,
    });
  }, []);

  const showToast = useCallback((banner: Omit<ToastBanner, 'id'>) => {
    const id = `${Date.now()}-${Math.random()}`;
    setToast({ id, ...banner });
    const duration = banner.kind === 'error' ? 9000 : 5500;
    window.setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
    }, duration);
  }, []);

  const unsubscribeKey = useCallback((key: string | null) => {
    if (!key) return;
    const sep = key.indexOf(':');
    if (sep <= 0) return;
    const provider = key.slice(0, sep) as ProviderId;
    const sessionId = key.slice(sep + 1);
    clientRef.current?.send({
      type: 'session.unsubscribe',
      provider,
      sessionId,
    });
  }, []);

  const selectSession = useCallback(
    (session: SessionSummary) => {
      const key = makeSessionKey(session.provider, session.id);
      if (activeKeyRef.current && activeKeyRef.current !== key) {
        unsubscribeKey(activeKeyRef.current);
      }
      setActiveSessionKey(key);
      setLoadingHistoryKey(key);
      clientRef.current?.send({
        type: 'session.subscribe',
        provider: session.provider,
        sessionId: session.id,
      });
    },
    [unsubscribeKey],
  );

  const handleServerMessage = useCallback(
    (msg: ServerMessage) => {
      switch (msg.type) {
        case 'welcome': {
          setHostName(msg.hostName);
          setDefaultCwd(msg.defaultCwd);
          setProviders(msg.providers);
          setConnError(undefined);
          if (activeHost) {
            const refreshed = saveHostProfile({
              ...activeHost,
              name: msg.hostName || activeHost.name,
              lastConnectedAt: Date.now(),
            });
            setSavedHosts(refreshed);
          }
          clientRef.current?.send({
            type: 'sessions.list',
            limit: prefsRef.current.sessionLimit,
          });
          // Re-subscribe active session on reconnect so no updates are missed
          if (activeKeyRef.current) {
            const sep = activeKeyRef.current.indexOf(':');
            if (sep > 0) {
              const provider = activeKeyRef.current.slice(0, sep) as ProviderId;
              const sessionId = activeKeyRef.current.slice(sep + 1);
              clientRef.current?.send({
                type: 'session.subscribe',
                provider,
                sessionId,
              });
            }
          }
          break;
        }
        case 'providers.updated': {
          setProviders(msg.providers);
          break;
        }
        case 'sessions.list.result': {
          if (refreshTimeoutRef.current !== null) {
            window.clearTimeout(refreshTimeoutRef.current);
            refreshTimeoutRef.current = null;
          }
          setRefreshingSessions(false);
          const prevByKey = new Map(
            sessionsRef.current.map((s) => [makeSessionKey(s.provider, s.id), s]),
          );
          const deduped = new Map<string, SessionSummary>();
          for (const rawSession of msg.sessions) {
            const key = makeSessionKey(rawSession.provider, rawSession.id);
            const oldSession = prevByKey.get(key);
            const s: SessionSummary = oldSession
              ? {
                  ...rawSession,
                  contextUsage: rawSession.contextUsage ?? oldSession.contextUsage,
                  lastTurnDurationMs: rawSession.lastTurnDurationMs ?? oldSession.lastTurnDurationMs,
                  activeTurnStartedAt:
                    rawSession.status === 'running'
                      ? (rawSession.activeTurnStartedAt ?? oldSession.activeTurnStartedAt)
                      : undefined,
                }
              : rawSession;
            const prev = deduped.get(key);
            if (!prev || s.updatedAt >= prev.updatedAt) {
              deduped.set(key, s);
            }
          }
          const curActiveKey = activeKeyRef.current;
          if (curActiveKey && !deduped.has(curActiveKey)) {
            const existedBefore = sessionsRef.current.some(
              (s) => makeSessionKey(s.provider, s.id) === curActiveKey,
            );
            if (existedBefore) {
              unsubscribeKey(curActiveKey);
              setActiveSessionKey(null);
              showToast({
                title: tr('Session archived or removed', '会话已归档或移除'),
                body: tr(
                  'This session was archived or deleted on your computer. Returned to the session list.',
                  '当前会话已在电脑端归档或删除，已返回会话列表。',
                ),
                kind: 'info',
              });
            }
          }
          const nextSessions = Array.from(deduped.values());
          setSessions(nextSessions);
          if (pendingDeepLinkSessionRef.current) {
            const targetKey = pendingDeepLinkSessionRef.current;
            const matched = deduped.get(targetKey);
            if (matched) {
              pendingDeepLinkSessionRef.current = null;
              selectSession(matched);
            }
          }
          break;
        }
        case 'session.updated': {
          setSessions((prev) => {
            const key = makeSessionKey(msg.session.provider, msg.session.id);
            const idx = prev.findIndex((s) => makeSessionKey(s.provider, s.id) === key);
            const next = idx >= 0 ? [...prev] : [msg.session, ...prev];
            if (idx >= 0) next[idx] = msg.session;
            return next.sort((a, b) => b.updatedAt - a.updatedAt);
          });
          break;
        }
        case 'session.created': {
          setForkingKey(null);
          setSessions((prev) => [
            msg.session,
            ...prev.filter(
              (s) =>
                makeSessionKey(s.provider, s.id) !==
                makeSessionKey(msg.session.provider, msg.session.id),
            ),
          ]);
          selectSession(msg.session);
          break;
        }
        case 'session.history': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          setLoadingHistoryKey((cur) => (cur === key ? null : cur));
          setRefreshingHistoryKey((cur) => (cur === key ? null : cur));
          if (historyRefreshTimeoutRef.current !== null) {
            window.clearTimeout(historyRefreshTimeoutRef.current);
            historyRefreshTimeoutRef.current = null;
          }
          setMessagesByKey((prev) => {
            const pendingIds = new Set<string>();
            for (const entry of optimisticPromptsRef.current.values()) {
              if (entry.key === key) pendingIds.add(entry.messageId);
            }
            return {
              ...prev,
              [key]: mergeHistoryWithPendingOptimistic(msg.messages, prev[key], pendingIds),
            };
          });
          setInteractionsByKey((prev) => ({ ...prev, [key]: msg.pendingInteractions }));
          setSessions((prev) => {
            const idx = prev.findIndex((s) => makeSessionKey(s.provider, s.id) === key);
            if (idx < 0) return [msg.session, ...prev];
            const copy = [...prev];
            copy[idx] = msg.session;
            return copy;
          });
          break;
        }
        case 'message.upsert': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          setMessagesByKey((prev) => ({
            ...prev,
            [key]: upsertChatMessage(prev[key] || [], msg.message),
          }));
          break;
        }
        case 'message.delta': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          setMessagesByKey((prev) => {
            const list = prev[key] || [];
            const idx = list.findIndex((m) => m.id === msg.messageId);
            if (idx >= 0) {
              const existing = list[idx];
              const next = [...list];
              next[idx] = {
                ...existing,
                content: existing.content + msg.delta,
                streaming: true,
                tool:
                  existing.tool && msg.role === 'tool'
                    ? { ...existing.tool, output: (existing.tool.output || '') + msg.delta }
                    : existing.tool,
              };
              return { ...prev, [key]: next };
            }
            const created: ChatMessage = {
              id: msg.messageId,
              sessionId: msg.sessionId,
              role: msg.role,
              content: msg.delta,
              createdAt: Date.now(),
              streaming: true,
              turnId: msg.turnId,
            };
            return { ...prev, [key]: [...list, created] };
          });
          break;
        }
        case 'interaction.requested': {
          const key = makeSessionKey(msg.interaction.provider, msg.interaction.sessionId);
          setInteractionsByKey((prev) => {
            const list = prev[key] || [];
            // A late diff updates the same approval without moving its buttons.
            const index = list.findIndex((item) => item.id === msg.interaction.id);
            const next = [...list];
            next[index === -1 ? next.length : index] = msg.interaction;
            return { ...prev, [key]: next };
          });
          break;
        }
        case 'interaction.resolved': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          setInteractionsByKey((prev) => ({
            ...prev,
            [key]: (prev[key] || []).filter((i) => i.id !== msg.interactionId),
          }));
          break;
        }
        case 'notification': {
          const key = makeSessionKey(msg.provider, msg.sessionId);
          const isBackground = activeKeyRef.current !== key || document.hidden;
          if (isBackground || msg.kind === 'interaction_required') {
            showToast({
              title: msg.title,
              body: msg.body,
              provider: msg.provider,
              sessionId: msg.sessionId,
              kind: msg.kind === 'interaction_required' ? 'warning' : 'info',
            });
            fireBrowserNotification(
              msg.title,
              msg.body,
              () => {
                const target = sessionsRef.current.find(
                  (s) => s.provider === msg.provider && s.id === msg.sessionId,
                );
                if (target) selectSession(target);
              },
              { sessionKey: key, tag: `${msg.kind}:${key}` },
            );
          }
          break;
        }
        case 'ack': {
          if (msg.requestId) {
            optimisticPromptsRef.current.delete(msg.requestId);
          }
          prompts.settle(msg);
          break;
        }
        case 'error': {
          setForkingKey(null);
          const failedOpt = msg.requestId
            ? optimisticPromptsRef.current.get(msg.requestId)
            : undefined;
          if (msg.requestId) {
            optimisticPromptsRef.current.delete(msg.requestId);
          }
          if (failedOpt) {
            setMessagesByKey((prev) => {
              const nextList = removeChatMessageById(prev[failedOpt.key], failedOpt.messageId);
              return nextList === prev[failedOpt.key]
                ? prev
                : { ...prev, [failedOpt.key]: nextList || [] };
            });
          }
          const lockedKey = prompts.settle(msg);
          if (lockedKey) {
            setWriterLockedByKey((prev) => ({ ...prev, [lockedKey]: true }));
            if (activeKeyRef.current !== lockedKey) {
              showToast({
                title: tr('Notice', '操作提示'),
                body: msg.message,
                provider: msg.provider,
                sessionId: msg.sessionId,
                kind: 'warning',
              });
            }
            break;
          }
          if (failedOpt && failedOpt.text) {
            setRestoredDraft({
              sessionId: failedOpt.sessionId,
              text: failedOpt.text,
              nonce: Date.now() + Math.random(),
            });
          }
          showToast({
            title: tr('Notice', '操作提示'),
            body: msg.message,
            kind: 'error',
          });
          break;
        }
      }
    },
    [activeHost, prompts, selectSession, sessions, showToast, unsubscribeKey],
  );

  messageHandlerRef.current = handleServerMessage;

  // Manage WebSocket connection lifecycle
  useEffect(() => {
    setWriterLockedByKey({});
    setInteractionsByKey({});
    optimisticPromptsRef.current.clear();
    if (!activeHost) {
      clientRef.current?.dispose();
      clientRef.current = null;
      setPhase('disconnected');
      return;
    }

    void establishAuthCookie(activeHost.baseUrl, activeHost.token);

    const client = new DeskPilotWsClient(activeHost.baseUrl, activeHost.token, {
      onPhaseChange: (nextPhase, err) => {
        setPhase(nextPhase);
        if (nextPhase !== 'connected') setLatencyMs(null);
        if (err) setConnError(err);
      },
      onMessage: (msg) => messageHandlerRef.current(msg),
      onLatency: (ms) => setLatencyMs(ms),
    });
    clientRef.current = client;
    client.connect();

    // Check health for cloud ASR capability
    fetch(`${normalizeBaseUrl(activeHost.baseUrl)}/api/health`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { cloudAsr?: { provider?: string } } | null) => {
        if (data?.cloudAsr?.provider) {
          setCloudAsrProvider(data.cloudAsr.provider);
        }
      })
      .catch(() => {});

    return () => {
      if (refreshTimeoutRef.current !== null) {
        window.clearTimeout(refreshTimeoutRef.current);
        refreshTimeoutRef.current = null;
      }
      if (historyRefreshTimeoutRef.current !== null) {
        window.clearTimeout(historyRefreshTimeoutRef.current);
        historyRefreshTimeoutRef.current = null;
      }
      setRefreshingSessions(false);
      setRefreshingHistoryKey(null);
      setForkingKey(null);
      client.dispose();
    };
  }, [activeHost?.id, activeHost?.baseUrl, activeHost?.token]);

  // Silently sync sessions & active chat history when returning to the app / foreground tab
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (phase !== 'connected') return;
      const now = Date.now();
      if (now - lastAutoRefreshAtRef.current < 5_000) return;
      lastAutoRefreshAtRef.current = now;
      requestRefreshSessions(true);
      if (activeKeyRef.current) {
        const sep = activeKeyRef.current.indexOf(':');
        if (sep > 0) {
          const provider = activeKeyRef.current.slice(0, sep) as ProviderId;
          const sessionId = activeKeyRef.current.slice(sep + 1);
          clientRef.current?.send({
            type: 'session.subscribe',
            provider,
            sessionId,
          });
        }
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [phase, requestRefreshSessions]);

  // Keep bridge notification / approval locale aligned with user's mobile language preference
  useEffect(() => {
    if (phase !== 'connected') return;
    const loc = resolveUiLocale(prefs.locale);
    clientRef.current?.send({ type: 'client.locale', locale: loc });
  }, [phase, prefs.locale]);

  // Handle Service Worker notification clicks targeting a specific session
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; sessionKey?: string } | null;
      if (data?.type !== 'deskpilot:open-session' || !data.sessionKey) return;
      const target = sessionsRef.current.find(
        (s) => makeSessionKey(s.provider, s.id) === data.sessionKey,
      );
      if (target) {
        selectSession(target);
      } else {
        pendingDeepLinkSessionRef.current = data.sessionKey;
        requestRefreshSessions(true);
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [selectSession, requestRefreshSessions]);

  const activeSession = useMemo(() => {
    if (!activeSessionKey) return null;
    return (
      sessions.find((s) => makeSessionKey(s.provider, s.id) === activeSessionKey) || null
    );
  }, [sessions, activeSessionKey]);

  const navigationRef = useRef({
    hasConnection: false,
    inChat: false,
    listOverlayOpen: false,
    chatOverlayOpen: false,
    settingsOpen: false,
    confirmationOpen: false,
  });
  const showingApp = hasConnectionPage(Boolean(activeHost), phase);
  navigationRef.current = {
    hasConnection: showingApp,
    inChat: showingApp && Boolean(activeSession),
    listOverlayOpen: showingApp && listOverlayOpen,
    chatOverlayOpen: showingApp && Boolean(activeSession) && chatOverlayOpen,
    settingsOpen: showingApp && settingsOpen,
    confirmationOpen: showingApp && exitConfirmationOpen,
  };
  useEffect(() => {
    if (!showingApp) {
      setExitConfirmationMode(null);
      setSettingsOpen(false);
      setListOverlayOpen(false);
      setChatOverlayOpen(false);
    }
  }, [showingApp]);
  const navigationGuard = useRef<ReturnType<typeof installExitGuard> | null>(null);
  useLayoutEffect(() => {
    const guard = installExitGuard(window, () => navigationRef.current, (action) => {
      if (action === 'cancel-confirmation') {
        navigationRef.current = { ...navigationRef.current, confirmationOpen: false };
        setExitConfirmationMode(null);
      } else if (action === 'close-settings') {
        navigationRef.current = { ...navigationRef.current, settingsOpen: false };
        setSettingsOpen(false);
      } else if (action === 'close-chat-overlay') {
        navigationRef.current = { ...navigationRef.current, chatOverlayOpen: false };
        closeChatOverlayRef.current?.();
      } else if (action === 'close-list-overlay') {
        navigationRef.current = { ...navigationRef.current, listOverlayOpen: false };
        closeListOverlayRef.current?.();
      } else if (action === 'show-list') {
        navigationRef.current = { ...navigationRef.current, inChat: false, chatOverlayOpen: false };
        setChatOverlayOpen(false);
        unsubscribeKey(activeKeyRef.current);
        setActiveSessionKey(null);
      } else {
        navigationRef.current = { ...navigationRef.current, confirmationOpen: true };
        setExitConfirmationMode('exit-app');
      }
    });
    navigationGuard.current = guard;
    return () => {
      guard.dispose();
      navigationGuard.current = null;
    };
  }, [unsubscribeKey]);
  useLayoutEffect(() => {
    navigationGuard.current?.sync();
  }, [
    showingApp,
    phase,
    activeSession,
    listOverlayOpen,
    chatOverlayOpen,
    settingsOpen,
    exitConfirmationOpen,
  ]);

  const handleManualConnect = (baseUrl: string, token: string, name?: string) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const host: SavedHost = {
      id: `host-${Date.now()}`,
      name: name || new URL(normalized).hostname,
      baseUrl: normalized,
      token,
      lastConnectedAt: Date.now(),
    };
    const next = saveHostProfile(host);
    setSavedHosts(next);
    setConnError(undefined);
    setActiveSessionKey(null);
    setActiveHost(host);
  };

  const returnToPairing = () => {
    setExitConfirmationMode(null);
    clientRef.current?.dispose();
    setSettingsOpen(false);
    setActiveSessionKey(null);
    setSessions([]);
    setActiveHost(null);
  };

  const confirmLeaveApp = () => {
    setExitConfirmationMode(null);
    navigationRef.current = { ...navigationRef.current, confirmationOpen: false };
    navigationGuard.current?.exitApp(() => {
      showToast({
        title: tr('Ready to leave', '可退出页面'),
        body: tr(
          'This is a standalone tab. Press Back again or close the tab to exit.',
          '当前为独立标签页，再按一次返回或关闭标签页即可退出。',
        ),
        kind: 'info',
      });
    });
  };

  const handleCreateSession = (
    provider: ProviderId,
    cwd: string,
    prompt?: string,
    remoteHost?: string,
    model?: string,
    reasoningEffort?: string,
  ) => {
    clientRef.current?.send({
      type: 'session.create',
      provider,
      cwd,
      remoteHost,
      prompt,
      model,
      reasoningEffort,
    });
  };

  const insertOptimisticUserMessage = useCallback(
    (
      session: SessionSummary,
      requestId: string | undefined,
      text: string,
      attachments?: MessageAttachment[],
    ) => {
      const trimmed = text.trim();
      const validAtts = attachments && attachments.length > 0 ? attachments : undefined;
      if (!trimmed && !validAtts) return;
      const key = makeSessionKey(session.provider, session.id);
      const messageId = `local-user-${requestId || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`}`;
      const optimisticMsg: ChatMessage = {
        id: messageId,
        sessionId: session.id,
        role: 'user',
        content: trimmed,
        createdAt: Date.now(),
        attachments: validAtts,
      };
      if (requestId) {
        optimisticPromptsRef.current.set(requestId, {
          key,
          sessionId: session.id,
          messageId,
          text: trimmed,
        });
      }
      setMessagesByKey((prev) => ({
        ...prev,
        [key]: upsertChatMessage(prev[key] || [], optimisticMsg),
      }));
    },
    [],
  );

  const handleSendText = async (
    text: string,
    fromVoice: boolean,
    enableCommandRouting: boolean,
    attachments?: MessageAttachment[],
  ): Promise<boolean> => {
    if (!activeSession || !activeHost) return false;

    if (fromVoice && enableCommandRouting && text.trim()) {
      const routed = await routeVoiceCommand(activeHost.baseUrl, activeHost.token, {
        transcript: text,
        activeSessionId: activeSession.id,
        activeProvider: activeSession.provider,
        sessions: sessions.map((s) => ({ id: s.id, provider: s.provider, title: s.title })),
      });

      if (routed.action === 'cancel_turn') {
        clientRef.current?.send({
          type: 'turn.cancel',
          provider: activeSession.provider,
          sessionId: activeSession.id,
        });
        showToast({
          title: tr('Voice Command', '语音指令'),
          body: tr('Sent request to stop the current task', '已发送停止当前任务指令'),
          kind: 'info',
        });
        return true;
      }

      if (routed.action === 'refresh_sessions') {
        clientRef.current?.send({
          type: 'sessions.list',
          limit: prefsRef.current.sessionLimit,
        });
        showToast({
          title: tr('Voice Command', '语音指令'),
          body: tr('Refreshed session list', '已刷新会话列表'),
          kind: 'info',
        });
        return true;
      }

      if (routed.action === 'switch_session') {
        const target = sessions.find(
          (s) => s.provider === routed.provider && s.id === routed.sessionId,
        );
        if (target) {
          selectSession(target);
          showToast({
            title: tr('Voice Switch', '语音切换会话'),
            body: tr(`Switched to: ${target.title}`, `已切换到：${target.title}`),
            kind: 'info',
          });
          return true;
        }
      }

      if (routed.action === 'new_session') {
        const provider = routed.provider || activeSession.provider;
        handleCreateSession(provider, activeSession.cwd, routed.prompt, activeSession.remoteHost);
        showToast({
          title: tr('Voice New Session', '语音新建会话'),
          body: tr(`Creating a new ${provider} session`, `正在创建 ${provider} 会话`),
          kind: 'info',
        });
        return true;
      }
    }

    const key = makeSessionKey(activeSession.provider, activeSession.id);
    if (!prompts.send(activeSession, { prompt: text, attachments }, sendToBridge)) {
      showToast({
        title: tr('Connection not ready', '连接暂未就绪'),
        body: tr(
          'Reconnecting to your computer. Your message is kept in the input box — please retry once connected.',
          '正在重连电脑端，已保留你的输入内容，连上后请再次点击发送。',
        ),
        kind: 'warning',
      });
      return false;
    }
    const requestId = prompts.getPendingRequestId(activeSession);
    insertOptimisticUserMessage(activeSession, requestId, text, attachments);
    setWriterLockedByKey((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
    return true;
  };

  const handleRefreshActiveHistory = () => {
    if (!activeSession || !activeSessionKey) return;
    setRefreshingHistoryKey(activeSessionKey);
    if (historyRefreshTimeoutRef.current !== null) {
      window.clearTimeout(historyRefreshTimeoutRef.current);
    }
    historyRefreshTimeoutRef.current = window.setTimeout(() => {
      historyRefreshTimeoutRef.current = null;
      setRefreshingHistoryKey(null);
    }, 6000);
    clientRef.current?.send({
      type: 'session.subscribe',
      provider: activeSession.provider,
      sessionId: activeSession.id,
    });
  };

  const handleRetryLockedSession = () => {
    if (!activeSession || !activeSessionKey) return;
    const lockedDraft = prompts.getLockedDraft(activeSession);
    if (prompts.retry(activeSession, sendToBridge)) {
      const requestId = prompts.getPendingRequestId(activeSession);
      if (lockedDraft) {
        insertOptimisticUserMessage(
          activeSession,
          requestId,
          lockedDraft.prompt,
          lockedDraft.attachments,
        );
      }
      setWriterLockedByKey((prev) => ({ ...prev, [activeSessionKey]: false }));
    } else if (lockedDraft) {
      showToast({
        title: tr('Connection not ready', '连接暂未就绪'),
        body: tr(
          'Reconnecting to your computer. Please retry once connected.',
          '正在重连电脑端，连上后请重试发送。',
        ),
        kind: 'warning',
      });
    }
  };

  const handleForkActiveSession = (resend = false) => {
    if (!activeSession || !activeSessionKey || forkingKey) return;
    if (!prompts.fork(activeSession, sendToBridge, resend)) return;
    if (resend) setWriterLockedByKey((prev) => ({ ...prev, [activeSessionKey]: false }));
    setForkingKey(activeSessionKey);
  };

  const handleCancelTurn = () => {
    if (!activeSession) return;
    clientRef.current?.send({
      type: 'turn.cancel',
      provider: activeSession.provider,
      sessionId: activeSession.id,
    });
  };

  const handleReplyInteraction = (reply: InteractionReply) => {
    clientRef.current?.send({
      type: 'interaction.reply',
      reply,
    });
  };

  const handleUpdateSessionSettings = (settings: {
    model?: string;
    reasoningEffort?: string;
    permissionMode?: ClaudePermissionMode;
  }) => {
    if (!activeSession) return;
    clientRef.current?.send({
      type: 'session.update',
      provider: activeSession.provider,
      sessionId: activeSession.id,
      ...settings,
    });
  };

  const resolvedLang = resolveUiLocale(prefs.locale);

  const renderContent = () => {
    if (!activeHost || phase === 'unauthorized') {
      return (
        <PairingScreen
          savedHosts={savedHosts}
          initialUrl={activeHost?.baseUrl}
          errorMessage={connError}
          onConnect={handleManualConnect}
          onSelectSaved={(host) => {
            setConnError(undefined);
            setActiveHost(host);
          }}
          onRemoveSaved={(id) => {
            const next = removeHostProfile(id);
            setSavedHosts(next);
            if (activeHost?.id === id) setActiveHost(null);
          }}
        />
      );
    }

    return (
      <div
        className={`app-shell ${activeSession ? 'in-chat' : 'in-list'}`}
        data-font-scale={prefs.fontScale}
      >
      {toast && (
        <div
          className={`toast-banner toast-${toast.kind || 'info'}`}
          onClick={() => {
            if (toast.provider && toast.sessionId) {
              const target = sessions.find(
                (s) => s.provider === toast.provider && s.id === toast.sessionId,
              );
              if (target) selectSession(target);
            }
            setToast(null);
          }}
        >
          <Bell size={16} />
          <div className="toast-copy">
            <strong>{toast.title}</strong>
            <span>{toast.body}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              setToast(null);
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}

      <SessionList
        hostName={hostName || activeHost.name}
        defaultCwd={defaultCwd}
        phase={phase}
        latencyMs={latencyMs}
        providers={providers}
        sessions={sessions}
        activeKey={activeSessionKey}
        groupMode={prefs.groupMode}
        onChangeGroupMode={(groupMode) => updatePrefs({ groupMode })}
        onSelectSession={selectSession}
        refreshing={refreshingSessions}
        onRefresh={() => requestRefreshSessions(false)}
        onCreateSession={handleCreateSession}
        onOpenSettings={() => setSettingsOpen(true)}
        onOverlayOpenChange={setListOverlayOpen}
        closeOverlayRef={closeListOverlayRef}
      />

      {activeSession ? (
        <ChatView
          baseUrl={activeHost.baseUrl}
          token={activeHost.token}
          session={activeSession}
          providerStatus={providers.find((p) => p.id === activeSession.provider)}
          messages={messagesByKey[activeSessionKey!] || []}
          pendingInteractions={interactionsByKey[activeSessionKey!] || []}
          loadingHistory={loadingHistoryKey === activeSessionKey}
          refreshingHistory={refreshingHistoryKey === activeSessionKey}
          writerLocked={Boolean(activeSessionKey && writerLockedByKey[activeSessionKey])}
          forking={forkingKey === activeSessionKey}
          cloudAsrAvailable={cloudAsrProvider !== 'none'}
          prefs={prefs}
          onUpdatePrefs={updatePrefs}
          onBack={() => {
            unsubscribeKey(activeSessionKey);
            setActiveSessionKey(null);
          }}
          onRefreshHistory={handleRefreshActiveHistory}
          onRetryLocked={handleRetryLockedSession}
          onForkSession={handleForkActiveSession}
          onDismissLock={() => {
            if (!activeSessionKey) return;
            prompts.dismiss(activeSessionKey);
            setWriterLockedByKey((prev) => ({ ...prev, [activeSessionKey]: false }));
          }}
          onSendText={(t, fromVoice, cmdRoute, attachments) =>
            handleSendText(t, fromVoice, cmdRoute, attachments)
          }
          restoredDraft={restoredDraft}
          onConsumeRestoredDraft={(nonce) =>
            setRestoredDraft((cur) => (cur?.nonce === nonce ? null : cur))
          }
          onCancelTurn={handleCancelTurn}
          onReplyInteraction={handleReplyInteraction}
          onUpdateSessionSettings={handleUpdateSessionSettings}
          onOverlayOpenChange={setChatOverlayOpen}
          closeOverlayRef={closeChatOverlayRef}
        />
      ) : (
        <main className="desktop-placeholder">
          <div className="placeholder-inner">
            <div className="brand-logo large">
              <Terminal size={28} />
            </div>
            <h2>{tr('DeskPilot Connected', 'DeskPilot 已连接', resolvedLang)}</h2>
            <p>
              {resolvedLang === 'zh' ? (
                <>
                  在左侧选择任意一个 <strong>Antigravity</strong>、<strong>Codex</strong> 或{' '}
                  <strong>Claude Code</strong> 会话，即可通过文字或语音远程下达指令与审批命令。
                </>
              ) : (
                <>
                  Select any <strong>Antigravity</strong>, <strong>Codex</strong>, or{' '}
                  <strong>Claude Code</strong> session on the left to send prompts, review diffs,
                  and approve actions remotely.
                </>
              )}
            </p>
          </div>
        </main>
      )}

      {exitConfirmationMode && (
        <ExitConfirmation
          mode={exitConfirmationMode}
          onCancel={() => setExitConfirmationMode(null)}
          onConfirm={exitConfirmationMode === 'disconnect' ? returnToPairing : confirmLeaveApp}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          activeHost={activeHost}
          hostName={hostName || activeHost.name}
          savedHosts={savedHosts}
          phase={phase}
          latencyMs={latencyMs}
          providers={providers}
          cloudAsrProvider={cloudAsrProvider}
          prefs={prefs}
          onUpdatePrefs={updatePrefs}
          onReconnect={() => {
            setLatencyMs(null);
            clientRef.current?.reconnectNow();
          }}
          onReconnectProvider={(provider, remoteHost) => {
            clientRef.current?.send({
              type: 'provider.reconnect',
              provider,
              remoteHost,
            });
          }}
          onSwitchHost={(host) => {
            setConnError(undefined);
            setActiveSessionKey(null);
            setSessions([]);
            setActiveHost(host);
          }}
          onAddNewHost={returnToPairing}
          onClose={() => setSettingsOpen(false)}
          onDisconnect={() => setExitConfirmationMode('disconnect')}
        />
      )}
    </div>
    );
  };

  return (
    <LocaleProvider
      localeSetting={prefs.locale}
      onChangeLocaleSetting={(locale) => updatePrefs({ locale })}
    >
      {renderContent()}
    </LocaleProvider>
  );
};
