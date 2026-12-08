const GUARD_KEY = '__deskpilotExitGuard';

export interface NavigationState {
  hasConnection: boolean;
  inChat: boolean;
  settingsOpen: boolean;
  confirmationOpen: boolean;
  listOverlayOpen?: boolean;
  chatOverlayOpen?: boolean;
}

// Protect a selected host during initial connection and automatic reconnect too.
export function hasConnectionPage(hasHost: boolean, phase: string): boolean {
  return hasHost && phase !== 'unauthorized';
}

export type BackAction =
  | 'cancel-confirmation'
  | 'close-settings'
  | 'close-chat-overlay'
  | 'close-list-overlay'
  | 'show-list'
  | 'confirm-exit';

export function backAction(state: NavigationState): BackAction | null {
  if (state.confirmationOpen) return 'cancel-confirmation';
  if (state.settingsOpen) return 'close-settings';
  if (state.chatOverlayOpen) return 'close-chat-overlay';
  if (state.listOverlayOpen) return 'close-list-overlay';
  if (state.inChat) return 'show-list';
  return state.hasConnection ? 'confirm-exit' : null;
}

export function targetDepth(state: NavigationState): number {
  if (!state.hasConnection) return 0;
  let depth = 1; // Home (SessionList)
  if (state.inChat) depth += 1;
  if (state.chatOverlayOpen) depth += 1;
  if (state.listOverlayOpen) depth += 1;
  if (state.settingsOpen) depth += 1;
  if (state.confirmationOpen) {
    // When ExitConfirmation opens from Back on Home (depth === 1), remain on
    // the anchor entry (depth 0) instead of calling pushState inside popstate.
    // Calling pushState inside popstate triggers Chromium/Safari's History
    // Manipulation Intervention, marking the anchor skippable so a subsequent
    // Back exits the app without showing the confirmation dialog.
    // When opened on top of Settings/Chat/Overlay via a click, give it a layer.
    return depth === 1 ? 0 : depth + 1;
  }
  return depth;
}

interface GuardEntryMeta {
  pageId: string;
  epoch: number;
  depth: number;
  provisional?: boolean;
}

interface WindowGuardSession {
  pageId: string;
  provisionalBaseOffset: number;
}

const sessionsByWindow = new WeakMap<Window, WindowGuardSession>();
let pageIdCounter = 0;

function getWindowSession(win: Window): WindowGuardSession {
  let session = sessionsByWindow.get(win);
  if (!session) {
    pageIdCounter += 1;
    session = {
      pageId: `dp-${Date.now().toString(36)}-${pageIdCounter}`,
      provisionalBaseOffset: 0,
    };
    sessionsByWindow.set(win, session);
  }
  return session;
}

function plainState(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') return {};
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? (value as Record<string, unknown>)
    : {};
}

function readMeta(win: Window, pageId: string): GuardEntryMeta | null {
  const raw = plainState(win.history.state)[GUARD_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<GuardEntryMeta>;
  if (candidate.pageId !== pageId || typeof candidate.depth !== 'number') return null;
  return {
    pageId: candidate.pageId,
    epoch: typeof candidate.epoch === 'number' ? candidate.epoch : 0,
    depth: candidate.depth,
    provisional: Boolean(candidate.provisional),
  };
}

function hasNavigatorActivation(win: Window): boolean {
  const ua = win.navigator?.userActivation;
  return Boolean(ua && (ua.isActive || ua.hasBeenActive));
}

function hasTransientActivation(win: Window): boolean {
  const ua = win.navigator?.userActivation;
  if (!ua) return false;
  if (typeof ua.isActive === 'boolean') return ua.isActive;
  return Boolean(ua.hasBeenActive);
}

interface CloseWatcherLike {
  addEventListener(type: 'cancel' | 'close', listener: (event: Event) => void): void;
  destroy(): void;
}

type CloseWatcherConstructor = new () => CloseWatcherLike;

function getMobileCloseWatcherCtor(win: Window): CloseWatcherConstructor | null {
  const ctor = (win as unknown as { CloseWatcher?: CloseWatcherConstructor }).CloseWatcher;
  if (typeof ctor !== 'function') return null;
  const ua = win.navigator?.userAgent || '';
  const isMobileUa = /Android|Mobile|HarmonyOS|OpenHarmony/i.test(ua);
  const isCoarsePointer =
    typeof win.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches;
  return isMobileUa || isCoarsePointer ? ctor : null;
}

function isActivationEvent(win: Window, event: Event): boolean {
  if (!event.isTrusted) return false;
  if (event.type === 'keydown') {
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape' || key === 'Esc') return false;
  }
  const ua = win.navigator?.userActivation;
  if (event.type === 'pointerdown') {
    const pointerType = (event as PointerEvent).pointerType;
    // Touch pointerdown fires before scroll vs tap is decided; wait for
    // pointerup/touchend/click unless activation is already active.
    if (pointerType && pointerType !== 'mouse' && !ua?.isActive) return false;
  }
  if (event.type === 'touchend') {
    // If UserActivation is supported and this touchend was a scroll that did
    // not activate the document, wait for a real gesture instead of consuming
    // the provisional upgrade prematurely.
    if (ua && !ua.isActive && !ua.hasBeenActive) return false;
  }
  return true;
}

/** Multi-layer same-document history guard that maps browser/mobile Back to UI layers.
 * - Each user-opened layer (Home, Chat, List Overlay, Settings, Settings->Confirm)
 *   owns its own history entry pushed during the user interaction, so returning
 *   via Back never calls pushState inside popstate (avoiding Chromium/Safari's
 *   History Manipulation Intervention that skips un-gestured entries).
 * - On initial load before any user gesture, a provisional Home entry protects
 *   browsers without the intervention immediately and is promoted to a clean,
 *   user-gestured anchor on the first real interaction.
 * - No beforeunload or synchronous native dialogs: refresh and tab close stay native.
 */
export function installExitGuard(
  win: Window,
  getState: () => NavigationState,
  onBack: (action: BackAction) => void,
) {
  const session = getWindowSession(win);
  const { pageId } = session;
  const initialMeta = readMeta(win, pageId);
  const CloseWatcherCtor = getMobileCloseWatcherCtor(win);
  let activeEpoch = initialMeta ? initialMeta.epoch : 0;
  let interactedOnCurrentEntry = initialMeta
    ? hasTransientActivation(win)
    : hasNavigatorActivation(win);
  let activeCloseWatcher: CloseWatcherLike | null = null;
  let lastEscapeAt = 0;
  let disarmed = false;
  let exitFallbackTimer: number | null = null;
  let pendingPop: {
    targetDepth: number;
    cleaningProvisional: boolean;
    timer: number | null;
  } | null = null;

  const clearExitFallbackTimer = () => {
    if (exitFallbackTimer !== null) {
      win.clearTimeout?.(exitFallbackTimer);
      exitFallbackTimer = null;
    }
  };

  const getSameOriginBackCount = (): number => {
    const nav = (
      win as unknown as {
        navigation?: { currentEntry?: { index?: number } | null };
      }
    ).navigation;
    const navIdx = nav?.currentEntry?.index;
    return typeof navIdx === 'number' && navIdx >= 0 ? navIdx : 0;
  };

  const destroyCloseWatcher = () => {
    if (!activeCloseWatcher) return;
    const watcher = activeCloseWatcher;
    activeCloseWatcher = null;
    try {
      watcher.destroy();
    } catch {
      // Ignore if already closed by the browser.
    }
  };

  const syncCloseWatcher = (state: NavigationState) => {
    if (!CloseWatcherCtor) return;
    // When ExitConfirmation is open, <dialog>.showModal() owns Chrome's active
    // CloseWatcher and closes itself via onCancel; keep ours destroyed so the
    // two watchers are never grouped together.
    const shouldArmWatcher = state.hasConnection && !state.confirmationOpen;
    if (!shouldArmWatcher) {
      destroyCloseWatcher();
      return;
    }
    if (activeCloseWatcher) return;
    try {
      const watcher = new CloseWatcherCtor();
      watcher.addEventListener('close', () => {
        if (activeCloseWatcher === watcher) {
          activeCloseWatcher = null;
        }
        // On tablets/hybrid devices with a physical keyboard, ignore Escape-driven
        // closes on the Home screen and re-arm for Android Back.
        if (Date.now() - lastEscapeAt < 80) {
          syncCloseWatcher(getState());
          return;
        }
        const action = backAction(getState());
        if (action) {
          onBack(action);
        }
        syncCloseWatcher(getState());
      });
      activeCloseWatcher = watcher;
    } catch {
      activeCloseWatcher = null;
    }
  };

  const clearPendingPop = () => {
    if (pendingPop?.timer !== null && pendingPop?.timer !== undefined) {
      win.clearTimeout?.(pendingPop.timer);
    }
    pendingPop = null;
  };

  const setPendingPop = (target: number, cleaningProvisional: boolean) => {
    clearPendingPop();
    const timer =
      typeof win.setTimeout === 'function'
        ? win.setTimeout(() => {
            pendingPop = null;
          }, 500)
        : null;
    pendingPop = { targetDepth: target, cleaningProvisional, timer };
  };

  const writeState = (mode: 'replace' | 'push', meta: GuardEntryMeta) => {
    const next = { ...plainState(win.history.state), [GUARD_KEY]: meta };
    if (mode === 'replace') {
      if (typeof win.history.replaceState === 'function') {
        win.history.replaceState(next, '', win.location.href);
      }
    } else {
      win.history.pushState(next, '', win.location.href);
    }
  };

  const stepBack = (steps: number, target: number, cleaningProvisional = false) => {
    if (steps <= 0) return;
    if (typeof win.history.length === 'number' && win.history.length <= 1) return;
    setPendingPop(target, cleaningProvisional);
    if (steps > 1 && typeof win.history.go === 'function') {
      win.history.go(-steps);
    } else {
      win.history.back();
    }
  };

  const sync = () => {
    if (disarmed) return;
    const state = getState();
    syncCloseWatcher(state);
    if (pendingPop !== null) return;
    const desired = targetDepth(state);
    const meta = readMeta(win, pageId);
    const currentDepth = meta && meta.epoch === activeEpoch ? meta.depth : 0;

    if (!state.hasConnection) {
      const cleanupSteps = currentDepth + session.provisionalBaseOffset;
      if (cleanupSteps > 0) {
        stepBack(cleanupSteps, 0, session.provisionalBaseOffset > 0);
      }
      return;
    }

    if (currentDepth < desired) {
      const gestured = interactedOnCurrentEntry || hasTransientActivation(win);
      // Tag the current anchor entry when pushing from depth 0 so we can
      // distinguish it reliably from stale entries across reloads/duplicates.
      if (currentDepth === 0 && (!meta || meta.epoch !== activeEpoch || meta.depth !== 0)) {
        writeState('replace', {
          pageId,
          epoch: activeEpoch,
          depth: 0,
          provisional: false,
        });
      }
      for (let nextDepth = currentDepth + 1; nextDepth <= desired; nextDepth++) {
        writeState('push', {
          pageId,
          epoch: activeEpoch,
          depth: nextDepth,
          provisional: nextDepth === 1 && !gestured,
        });
      }
      return;
    }

    if (currentDepth > desired) {
      // If Home ExitConfirmation was opened via CloseWatcher while still on
      // home (depth 1), avoid unnecessary history.back() + pushState() churn.
      if (state.confirmationOpen && desired === 0 && currentDepth === 1) {
        return;
      }
      stepBack(currentDepth - desired, desired);
    }
  };

  const onInteraction = (event: Event) => {
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key;
      if (key === 'Escape' || key === 'Esc') {
        lastEscapeAt = Date.now();
      }
    }
    if (!isActivationEvent(win, event)) return;
    interactedOnCurrentEntry = true;
    // If the user stayed in a standalone tab after disarming for exit and
    // later interacts with the page again, re-arm protection automatically.
    if (disarmed && exitFallbackTimer === null) {
      disarmed = false;
    }
    if (disarmed || pendingPop !== null) return;

    const state = getState();
    const meta = readMeta(win, pageId);
    // If Home was armed provisionally before any user gesture, promote the
    // current entry (which just received a real user gesture) into a clean
    // anchor and push a user-gestured Home entry on top of it so neither
    // Chromium nor Safari will ever skip it on Back.
    if (
      state.hasConnection &&
      !state.confirmationOpen &&
      meta &&
      meta.epoch === activeEpoch &&
      meta.depth === 1 &&
      meta.provisional
    ) {
      activeEpoch += 1;
      session.provisionalBaseOffset += 1;
      writeState('replace', {
        pageId,
        epoch: activeEpoch,
        depth: 0,
        provisional: false,
      });
      writeState('push', {
        pageId,
        epoch: activeEpoch,
        depth: 1,
        provisional: false,
      });
    }
    sync();
  };

  const onPopState = () => {
    if (disarmed) return;
    const meta = readMeta(win, pageId);
    const isBelowAnchor = meta !== null && meta.epoch < activeEpoch;
    const currentDepth = meta && meta.epoch === activeEpoch ? meta.depth : 0;

    if (pendingPop !== null) {
      const wasCleaningProvisional = pendingPop.cleaningProvisional;
      clearPendingPop();
      if (isBelowAnchor || (wasCleaningProvisional && meta === null)) {
        session.provisionalBaseOffset = 0;
        activeEpoch += 1;
      }
      sync();
      return;
    }

    // A user-initiated browser history traversal does not grant DOM user
    // activation for the newly active entry.
    interactedOnCurrentEntry = false;

    if (isBelowAnchor) {
      // User traversed past our active anchor onto a retired provisional entry.
      return;
    }

    const state = getState();
    const expected = targetDepth(state);

    // If ExitConfirmation was opened via CloseWatcher while staying at depth 1
    // and the user then presses browser toolbar Back (popping 1 -> 0), dismiss
    // the confirmation dialog cleanly instead of treating it as a no-op.
    if (state.confirmationOpen && expected === 0 && currentDepth === 0) {
      onBack('cancel-confirmation');
      syncCloseWatcher(getState());
      return;
    }

    if (currentDepth >= expected) {
      if (currentDepth > expected) sync();
      return;
    }

    const stepsToClose = expected - currentDepth;
    for (let i = 0; i < stepsToClose; i++) {
      const action = backAction(getState());
      if (!action) break;
      onBack(action);
      if (action === 'confirm-exit') break;
    }
  };

  const onPageShow = () => {
    clearExitFallbackTimer();
    disarmed = false;
    sync();
  };

  const exitApp = (onFallback?: () => void) => {
    clearExitFallbackTimer();
    clearPendingPop();
    destroyCloseWatcher();
    disarmed = true;

    const meta = readMeta(win, pageId);
    const currentDepth = meta && meta.epoch === activeEpoch ? meta.depth : 0;
    const appSteps = Math.max(
      currentDepth + session.provisionalBaseOffset,
      getSameOriginBackCount(),
    );
    const leaveSteps = appSteps + 1;

    const runFallback = () => {
      exitFallbackTimer = null;
      if (appSteps > 0) {
        if (typeof win.history.go === 'function') {
          win.history.go(-appSteps);
        } else {
          win.history.back();
        }
      }
      session.provisionalBaseOffset = 0;
      try {
        win.close?.();
      } catch {
        // Ignore if browser blocks window.close() on non-script-opened tabs.
      }
      onFallback?.();
    };

    if (typeof win.history.go === 'function') {
      win.history.go(-leaveSteps);
    } else if (typeof win.history.back === 'function') {
      win.history.back();
    }

    if (typeof win.setTimeout === 'function') {
      exitFallbackTimer = win.setTimeout(runFallback, 180);
    } else if (typeof win.history.length === 'number' && win.history.length <= leaveSteps) {
      runFallback();
    }
  };

  const interactionEvents = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const;
  const captureOpts: AddEventListenerOptions = { capture: true, passive: true };

  win.addEventListener('popstate', onPopState);
  win.addEventListener('pageshow', onPageShow);
  win.addEventListener('pagehide', clearExitFallbackTimer);
  for (const name of interactionEvents) {
    win.addEventListener(name, onInteraction, captureOpts);
  }
  sync();

  return {
    sync,
    exitApp,
    dispose() {
      clearExitFallbackTimer();
      destroyCloseWatcher();
      clearPendingPop();
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener('pageshow', onPageShow);
      win.removeEventListener('pagehide', clearExitFallbackTimer);
      for (const name of interactionEvents) {
        win.removeEventListener(name, onInteraction, captureOpts);
      }
    },
  };
}
