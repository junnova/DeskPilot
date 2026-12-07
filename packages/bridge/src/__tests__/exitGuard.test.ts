import { describe, expect, it, vi } from 'vitest';
import {
  hasConnectionPage,
  installExitGuard,
  targetDepth,
  type BackAction,
  type NavigationState,
} from '../../../web/src/lib/exitGuard';

interface HistoryEntry {
  state: unknown;
  skippable: boolean;
  external?: boolean;
}

interface BrowserOptions {
  initial?: unknown;
  previous?: boolean;
  activated?: boolean;
  enforceIntervention?: boolean;
  mobileCloseWatcher?: boolean;
  desktopCloseWatcher?: boolean;
}

function browser(opts: BrowserOptions = {}) {
  const {
    initial = {},
    previous = true,
    activated = true,
    enforceIntervention = true,
    mobileCloseWatcher = false,
    desktopCloseWatcher = false,
  } = opts;

  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const entries: HistoryEntry[] = previous
    ? [
        { state: null, skippable: false, external: true },
        { state: initial, skippable: false },
      ]
    : [{ state: initial, skippable: false }];
  let index = entries.length - 1;
  let exited = false;
  let gestureOnCurrentEntry = activated;
  const pending: Array<() => void> = [];

  const emit = (name: string, event: unknown = {}) => {
    listeners.get(name)?.forEach((fn) => fn(event));
  };

  const userActivation = {
    hasBeenActive: activated,
    isActive: activated,
  };

  type MockCloseWatcher = {
    closed: boolean;
    destroyed: boolean;
    listeners: { close: Array<() => void>; cancel: Array<() => void> };
    addEventListener: (type: 'cancel' | 'close', fn: () => void) => void;
    destroy: () => void;
    trigger: () => void;
  };
  const closeWatchers: MockCloseWatcher[] = [];
  const createCloseWatcherCtor = () =>
    class {
      closed = false;
      destroyed = false;
      listeners = { close: [] as Array<() => void>, cancel: [] as Array<() => void> };
      constructor() {
        closeWatchers.push(this);
      }
      addEventListener(type: 'cancel' | 'close', fn: () => void) {
        this.listeners[type].push(fn);
      }
      destroy() {
        this.destroyed = true;
        const idx = closeWatchers.indexOf(this);
        if (idx >= 0) closeWatchers.splice(idx, 1);
      }
      trigger() {
        if (this.closed || this.destroyed) return;
        this.closed = true;
        const idx = closeWatchers.indexOf(this);
        if (idx >= 0) closeWatchers.splice(idx, 1);
        this.listeners.cancel.forEach((fn) => fn());
        this.listeners.close.forEach((fn) => fn());
      }
    };

  const close = vi.fn();
  const win = {
    close,
    navigator: {
      userActivation,
      userAgent: mobileCloseWatcher
        ? 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36',
    },
    matchMedia: (query: string) => ({
      matches: mobileCloseWatcher && query === '(pointer: coarse)',
    }),
    ...(mobileCloseWatcher || desktopCloseWatcher
      ? { CloseWatcher: createCloseWatcherCtor() }
      : {}),
    location: { href: 'https://deskpilot.example/' },
    addEventListener(name: string, fn: (event: unknown) => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
    },
    removeEventListener(name: string, fn: (event: unknown) => void) {
      listeners.get(name)?.delete(fn);
    },
    history: {
      get length() {
        return entries.length;
      },
      get state() {
        return entries[index]?.state;
      },
      replaceState(state: unknown) {
        entries[index] = { ...entries[index], state };
      },
      pushState(state: unknown) {
        // Mirror Chromium/Safari History Manipulation Intervention:
        // calling pushState without a user gesture on the current entry
        // marks the current entry skippable for browser UI Back traversal.
        if (!gestureOnCurrentEntry && !entries[index].external) {
          entries[index].skippable = true;
        }
        entries.splice(++index);
        entries.push({ state, skippable: false });
      },
      go(delta: number) {
        pending.push(() => {
          const target = index + delta;
          if (target < 0 || target >= entries.length || target === index) return;
          index = target;
          // Programmatic same-document traversal preserves any active transient
          // user activation (e.g. a click that occurred just before popstate).
          gestureOnCurrentEntry = userActivation.isActive;
          if (entries[index].external) {
            exited = true;
            return;
          }
          emit('popstate');
        });
      },
      back() {
        win.history.go(-1);
      },
    },
  };

  const state: NavigationState = {
    hasConnection: true,
    inChat: false,
    listOverlayOpen: false,
    settingsOpen: false,
    confirmationOpen: false,
  };

  const onBack = vi.fn((action: BackAction) => {
    if (action === 'show-list') state.inChat = false;
    if (action === 'close-list-overlay') state.listOverlayOpen = false;
    if (action === 'close-settings') state.settingsOpen = false;
    if (action === 'confirm-exit') state.confirmationOpen = true;
    if (action === 'cancel-confirmation') state.confirmationOpen = false;
  });

  const install = () => installExitGuard(win as unknown as Window, () => state, onBack);
  const flush = () => {
    while (pending.length) pending.shift()!();
  };

  // Simulates pressing the browser/mobile Back button (subject to intervention).
  const back = () => {
    pending.push(() => {
      if (index <= 0) {
        exited = true;
        return;
      }
      let next = index - 1;
      if (enforceIntervention) {
        while (next > 0 && entries[next].skippable) {
          next -= 1;
        }
        if (next === 0 && entries[0].skippable && !entries[0].external) {
          // Standalone tab/PWA with only a skippable root entry exits the app.
          exited = true;
          return;
        }
      }
      index = next;
      gestureOnCurrentEntry = false;
      userActivation.isActive = false;
      if (entries[index].external) {
        exited = true;
        return;
      }
      emit('popstate');
    });
    flush();
  };

  // Simulates pressing browser Forward button.
  const forward = () => {
    pending.push(() => {
      if (index >= entries.length - 1) return;
      index += 1;
      gestureOnCurrentEntry = false;
      userActivation.isActive = false;
      emit('popstate');
    });
    flush();
  };

  // Simulates a genuine user tap/click interaction (sets transient activation
  // and fires capture-phase interaction before the app's click handler).
  const interact = (
    eventType: 'pointerup' | 'click' | 'keydown' | 'touchend' | 'pointerdown' = 'click',
    extra: Record<string, unknown> = {},
  ) => {
    const activates =
      eventType !== 'keydown' || (extra.key !== 'Escape' && extra.key !== 'Esc');
    if (activates && !(eventType === 'pointerdown' && extra.pointerType === 'touch')) {
      gestureOnCurrentEntry = true;
      userActivation.hasBeenActive = true;
      userActivation.isActive = true;
    }
    emit(eventType, { type: eventType, isTrusted: true, ...extra });
  };

  // Simulates pressing Android system Back / edge-swipe when CloseWatcher is active.
  const androidBack = () => {
    const top = closeWatchers[closeWatchers.length - 1];
    if (top) {
      top.trigger();
      flush();
      return;
    }
    back();
  };

  return {
    win,
    close,
    state,
    onBack,
    install,
    back,
    androidBack,
    forward,
    flush,
    emit,
    interact,
    listeners,
    entries,
    closeWatchers,
    get index() {
      return index;
    },
    get length() {
      return entries.length;
    },
    get exited() {
      return exited;
    },
  };
}

describe('application Back navigation', () => {
  it.each(['connecting', 'connected', 'disconnected'])(
    'protects the list while %s without opening a chat',
    (phase) => {
      const b = browser();
      b.state.hasConnection = hasConnectionPage(true, phase);
      b.install();
      b.back();
      expect(b.exited).toBe(false);
      expect(b.state.confirmationOpen).toBe(true);
    },
  );

  it('excludes pairing and unauthorized screens', () => {
    expect(hasConnectionPage(false, 'disconnected')).toBe(false);
    expect(hasConnectionPage(true, 'unauthorized')).toBe(false);
  });

  it('returns from chat to home and still shows exit confirmation on next Back under Chromium intervention', () => {
    const b = browser();
    const guard = b.install();

    // User taps a session to enter Chat.
    b.interact('click');
    b.state.inChat = true;
    guard.sync();

    // First Back: Chat -> Home (must NOT call pushState inside popstate).
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.inChat).toBe(false);
    expect(b.state.confirmationOpen).toBe(false);
    guard.sync();

    // Second Back immediately on Home WITHOUT tapping anything:
    // anchor must NOT be skippable, so ExitConfirmation MUST open.
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('closes settings -> chat -> home -> exit confirmation in sequence under Chromium intervention', () => {
    const b = browser();
    const guard = b.install();

    b.interact('click');
    b.state.inChat = true;
    guard.sync();

    b.interact('click');
    b.state.settingsOpen = true;
    guard.sync();

    b.back();
    expect(b.state.settingsOpen).toBe(false);
    expect(b.state.inChat).toBe(true);
    guard.sync();

    b.back();
    expect(b.state.inChat).toBe(false);
    expect(b.state.confirmationOpen).toBe(false);
    guard.sync();

    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('closes home overlays (drawer/create/search) before exit confirmation and handles drawer -> settings swap', () => {
    const b = browser();
    const guard = b.install();

    // Open drawer on Home
    b.interact('click');
    b.state.listOverlayOpen = true;
    guard.sync();

    b.back();
    expect(b.state.listOverlayOpen).toBe(false);
    expect(b.state.confirmationOpen).toBe(false);
    guard.sync();

    // Open drawer then swap directly to Settings in one render
    b.interact('click');
    b.state.listOverlayOpen = true;
    guard.sync();
    const lengthWithDrawer = b.length;

    b.interact('click');
    b.state.listOverlayOpen = false;
    b.state.settingsOpen = true;
    guard.sync();
    expect(b.length).toBe(lengthWithDrawer);

    // Back closes Settings, next Back opens ExitConfirmation
    b.back();
    expect(b.state.settingsOpen).toBe(false);
    guard.sync();

    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('repeatedly shows exit confirmation after Cancel clicks without growing history or poisoning anchor', () => {
    const b = browser();
    const guard = b.install();
    const baselineLength = b.length;

    for (let i = 0; i < 5; i++) {
      b.back();
      expect(b.exited).toBe(false);
      expect(b.state.confirmationOpen).toBe(true);
      guard.sync();

      // User clicks "取消" or backdrop (genuine user gesture)
      b.interact('click');
      b.state.confirmationOpen = false;
      guard.sync();
    }

    expect(b.length).toBe(baselineLength);
  });

  it('protects unactivated initial load immediately in non-intervening browsers and upgrades cleanly on first real gesture', () => {
    // 1. Non-intervening browser (e.g. WebView / Firefox): Back works even before any tap.
    const webview = browser({ activated: false, enforceIntervention: false });
    webview.install();
    webview.back();
    expect(webview.exited).toBe(false);
    expect(webview.state.confirmationOpen).toBe(true);

    // 2. Intervening browser (Chrome/Safari): untrusted events, touch pointerdown,
    // Escape, and unactivated scroll touchend do not prematurely consume upgrade;
    // first real tap promotes to a clean user-gestured anchor.
    const chrome = browser({ activated: false, enforceIntervention: true });
    const guard = chrome.install();
    const lengthAfterProvisional = chrome.length;

    chrome.emit('pointerup', { type: 'pointerup', isTrusted: false });
    chrome.emit('pointerdown', { type: 'pointerdown', isTrusted: true, pointerType: 'touch' });
    chrome.emit('touchend', { type: 'touchend', isTrusted: true });
    chrome.emit('keydown', { type: 'keydown', isTrusted: true, key: 'Escape' });
    expect(chrome.length).toBe(lengthAfterProvisional);

    // Real tap on a session card upgrades anchor AND pushes chat entry cleanly.
    chrome.interact('pointerup');
    chrome.state.inChat = true;
    guard.sync();

    // Back from Chat -> Home
    chrome.back();
    expect(chrome.exited).toBe(false);
    expect(chrome.state.inChat).toBe(false);
    guard.sync();

    // Back on Home (no extra tap!) -> ExitConfirmation opens cleanly!
    chrome.back();
    expect(chrome.exited).toBe(false);
    expect(chrome.state.confirmationOpen).toBe(true);

    // Confirm disconnect cleans up provisional base entry too.
    chrome.interact('click');
    chrome.state.confirmationOpen = false;
    chrome.state.hasConnection = false;
    guard.sync();
    chrome.flush();
    expect(chrome.index).toBe(1);

    guard.dispose();
    expect(chrome.listeners.get('pointerup')?.size).toBe(0);
    expect(chrome.listeners.get('touchend')?.size).toBe(0);
  });

  it('arms after keyboard interaction without opening a session', () => {
    const b = browser({ activated: false, enforceIntervention: true });
    b.install();
    b.interact('keydown', { key: 'ArrowDown' });
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('syncs cleanly when leaving Chat via the in-app Back button', () => {
    const b = browser();
    const guard = b.install();

    b.interact('click');
    b.state.inChat = true;
    guard.sync();

    // User clicks in-app ← button in ChatView
    b.interact('click');
    b.state.inChat = false;
    guard.sync();
    b.flush();

    expect(b.onBack).not.toHaveBeenCalled();

    // Now browser Back on Home opens ExitConfirmation
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('handles Settings -> Disconnect confirmation layer cleanly on Back, Cancel, and Confirm', () => {
    const b = browser();
    const guard = b.install();

    // Open Settings
    b.interact('click');
    b.state.settingsOpen = true;
    guard.sync();

    // Click "退出当前连接" inside Settings
    b.interact('click');
    b.state.confirmationOpen = true;
    guard.sync();
    expect(targetDepth(b.state)).toBe(3);

    // Back dismisses ExitConfirmation back to Settings
    b.back();
    expect(b.state.confirmationOpen).toBe(false);
    expect(b.state.settingsOpen).toBe(true);
    guard.sync();

    // Open ExitConfirmation again from Settings, then confirm disconnect
    b.interact('click');
    b.state.confirmationOpen = true;
    guard.sync();

    b.interact('click');
    b.state.confirmationOpen = false;
    b.state.settingsOpen = false;
    b.state.hasConnection = false;
    guard.sync();
    b.flush();

    expect(b.index).toBe(1);
    b.back();
    expect(b.exited).toBe(true);
  });

  it('does not intercept the unconnected pairing screen', () => {
    const b = browser();
    b.state.hasConnection = false;
    b.install();
    b.back();
    expect(b.exited).toBe(true);
    expect(b.onBack).not.toHaveBeenCalled();
  });

  it('supports a standalone entry, confirmed disconnect, and reconnect', () => {
    const b = browser({ previous: false });
    const guard = b.install();

    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);

    // Confirm exits to PairingScreen cleanly.
    b.interact('click');
    b.state.confirmationOpen = false;
    b.state.hasConnection = false;
    guard.sync();
    b.flush();
    expect(b.index).toBe(0);

    // Reconnect from PairingScreen (click) re-arms the guard.
    b.interact('click');
    b.state.hasConnection = true;
    guard.sync();
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
    expect(b.length).toBe(2);
  });

  it('does not open a confirmation when navigating directly to pairing to add a host', () => {
    const b = browser();
    b.state.settingsOpen = true;
    const guard = b.install();

    b.interact('click');
    b.state.settingsOpen = false;
    b.state.hasConnection = false;
    guard.sync();
    b.flush();

    expect(b.onBack).not.toHaveBeenCalled();
    b.back();
    expect(b.exited).toBe(true);
  });

  it('handles reconnect before asynchronous history cleanup completes', () => {
    const b = browser();
    const guard = b.install();

    b.state.hasConnection = false;
    guard.sync();

    b.interact('click');
    b.state.hasConnection = true;
    guard.sync();
    b.flush();

    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('recovers cleanly when stale guard state persists across a reload or duplicated tab', () => {
    // Simulate a duplicated tab (history.length === 1) carrying stale state from another page load
    const stale = { __deskpilotExitGuard: { pageId: 'stale-load', epoch: 0, depth: 1 } };
    const b = browser({ initial: stale, previous: false });
    b.install();

    // Must still arm a fresh guard entry rather than trusting stale state
    expect(b.length).toBe(2);
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('handles browser Forward into a stale Chat entry without opening exit confirmation', () => {
    const b = browser();
    const guard = b.install();

    b.interact('click');
    b.state.inChat = true;
    guard.sync();

    b.back();
    expect(b.state.inChat).toBe(false);
    guard.sync();

    // User clicks browser Forward back into the popped Chat entry
    b.forward();
    b.flush();
    expect(b.state.confirmationOpen).toBe(false);

    // Subsequent Back on Home still shows ExitConfirmation
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it.each([null, 'abc', 42, ['a'], new Date()])(
    'accepts non-object or non-plain history state %s',
    (initial) => {
      const b = browser({ initial });
      b.install();
      expect(b.win.history.state).toMatchObject({
        __deskpilotExitGuard: { depth: 1 },
      });
    },
  );

  it('preserves plain state and avoids duplicate entries after StrictMode remount', () => {
    const b = browser({ initial: { existing: 'value' } });
    b.install().dispose();
    b.install();
    expect(b.length).toBe(3);
    expect(b.win.history.state).toMatchObject({ existing: 'value' });
    b.back();
    expect(b.onBack).toHaveBeenCalledTimes(1);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('does not register beforeunload, cleans up listeners and restores on pageshow', () => {
    const b = browser();
    const guard = b.install();
    expect(b.listeners.has('beforeunload')).toBe(false);

    guard.dispose();
    b.back();
    expect(b.onBack).not.toHaveBeenCalled();

    // After returning from BFCache/pageshow and interacting, guard protects Back again
    b.install();
    b.emit('pageshow');
    b.interact('pointerup');
    b.back();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('intercepts Android Back via CloseWatcher even on unactivated fresh load and after dismissing dialog', () => {
    const b = browser({ activated: false, enforceIntervention: true, mobileCloseWatcher: true });
    const guard = b.install();
    expect(b.closeWatchers.length).toBe(1);

    // 1. Fresh load with ZERO taps -> Android Back opens ExitConfirmation!
    b.androidBack();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
    guard.sync();
    // While <dialog> is open, our CloseWatcher yields to <dialog>'s native CloseWatcher.
    expect(b.closeWatchers.length).toBe(0);

    // 2. User dismisses ExitConfirmation via Android Back (<dialog>.onCancel -> false)
    b.state.confirmationOpen = false;
    guard.sync();
    expect(b.closeWatchers.length).toBe(1);

    // 3. Immediately swipe Back AGAIN with no tap -> STILL opens ExitConfirmation!
    b.androidBack();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
    guard.sync();

    // 4. Confirm exit -> destroys CloseWatcher and allows exiting PairingScreen
    b.interact('click');
    b.state.confirmationOpen = false;
    b.state.hasConnection = false;
    guard.sync();
    b.flush();
    expect(b.closeWatchers.length).toBe(0);

    b.androidBack();
    expect(b.exited).toBe(true);
  });

  it('returns from Chat to Home via CloseWatcher and immediately catches next Android Back', () => {
    const b = browser({ activated: false, enforceIntervention: true, mobileCloseWatcher: true });
    const guard = b.install();

    b.interact('click');
    b.state.inChat = true;
    guard.sync();

    // Android Back #1: Chat -> Home
    b.androidBack();
    expect(b.state.inChat).toBe(false);
    expect(b.state.confirmationOpen).toBe(false);
    guard.sync();
    b.flush();

    // Android Back #2: Home -> ExitConfirmation
    b.androidBack();
    expect(b.exited).toBe(false);
    expect(b.state.confirmationOpen).toBe(true);
  });

  it('does not arm CloseWatcher on desktop browsers where Escape would trigger it', () => {
    const b = browser({ desktopCloseWatcher: true });
    b.install();
    expect(b.closeWatchers.length).toBe(0);
  });

  it('exits directly to the previous browser page on confirmLeaveApp without clearing connection', () => {
    const b = browser({ activated: false, enforceIntervention: true, mobileCloseWatcher: true });
    const guard = b.install();

    // User swipes Back on Home (via CloseWatcher) -> confirmation opens
    b.androidBack();
    expect(b.state.confirmationOpen).toBe(true);
    guard.sync();

    // User clicks "确认退出" -> leaves the web page cleanly back to previous site
    b.interact('click');
    b.state.confirmationOpen = false;
    const onFallback = vi.fn();
    guard.exitApp(onFallback);
    b.flush();

    expect(b.exited).toBe(true);
    expect(b.state.hasConnection).toBe(true);
    expect(b.closeWatchers.length).toBe(0);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('disarms and falls back gracefully on standalone tabs with no previous page, then re-arms on interaction or pageshow', () => {
    const b = browser({ previous: false, mobileCloseWatcher: true });
    const guard = b.install();

    b.androidBack();
    expect(b.state.confirmationOpen).toBe(true);
    guard.sync();

    b.interact('click');
    b.state.confirmationOpen = false;
    const onFallback = vi.fn();
    guard.exitApp(onFallback);
    b.flush();

    expect(b.close).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(b.closeWatchers.length).toBe(0);
    expect(b.index).toBe(0);

    // If user returns via pageshow (or interacts again), guard re-arms
    b.emit('pageshow');
    expect(b.closeWatchers.length).toBe(1);
    b.androidBack();
    expect(b.state.confirmationOpen).toBe(true);
  });
});
