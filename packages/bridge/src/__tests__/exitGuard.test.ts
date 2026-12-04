import { describe, expect, it, vi } from 'vitest';
import { hasConnectionPage, installExitGuard, type NavigationState } from '../../../web/src/lib/exitGuard';

function browser(initial: unknown = {}, previous = true) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const entries: unknown[] = previous ? [null, initial] : [initial];
  let index = entries.length - 1;
  const pending: Array<() => void> = [];
  const emit = (name: string, event: unknown = {}) => listeners.get(name)?.forEach((fn) => fn(event));
  const win = {
    navigator: { userActivation: { hasBeenActive: true } },
    location: { href: 'https://deskpilot.example/' },
    addEventListener(name: string, fn: (event: unknown) => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
    },
    removeEventListener(name: string, fn: (event: unknown) => void) { listeners.get(name)?.delete(fn); },
    history: {
      get state() { return entries[index]; },
      pushState(state: unknown) { entries.splice(++index); entries.push(state); },
      back() { pending.push(() => { if (index > 0) { index--; emit('popstate'); } }); },
    },
  };
  const state: NavigationState = {
    hasConnection: true, inChat: false, settingsOpen: false, confirmationOpen: false,
  };
  const onBack = vi.fn((action: string) => {
    if (action === 'show-list') state.inChat = false;
    if (action === 'close-settings') state.settingsOpen = false;
    if (action === 'confirm-exit') state.confirmationOpen = true;
    if (action === 'cancel-confirmation') state.confirmationOpen = false;
  });
  const install = () => installExitGuard(win as unknown as Window, () => state, onBack);
  const flush = () => { while (pending.length) pending.shift()!(); };
  const back = () => { win.history.back(); flush(); };
  return { win, state, onBack, install, back, flush, emit, listeners,
    get index() { return index; }, get length() { return entries.length; } };
}

describe('application Back navigation', () => {
  it.each(['connecting', 'connected', 'disconnected'])('protects the list while %s without opening a chat', (phase) => {
    const b = browser(); b.state.hasConnection = hasConnectionPage(true, phase);
    b.install(); b.back(); expect(b.state.confirmationOpen).toBe(true);
  });
  it('excludes pairing and unauthorized screens', () => {
    expect(hasConnectionPage(false, 'disconnected')).toBe(false);
    expect(hasConnectionPage(true, 'unauthorized')).toBe(false);
  });
  it('arms after tapping the list without opening a session', () => {
    const b = browser(); b.win.navigator.userActivation.hasBeenActive = false;
    const guard = b.install(); expect(b.length).toBe(2);
    b.emit('pointerup', { isTrusted: false }); expect(b.length).toBe(2);
    b.emit('pointerup', { isTrusted: true }); expect(b.length).toBe(3);
    b.back(); expect(b.state.confirmationOpen).toBe(true);
    guard.dispose(); expect(b.listeners.get('pointerup')?.size).toBe(0);
  });
  it('arms after keyboard interaction without opening a session', () => {
    const b = browser(); b.win.navigator.userActivation.hasBeenActive = false;
    b.install(); b.emit('keydown', { isTrusted: true }); b.back();
    expect(b.state.confirmationOpen).toBe(true);
  });
  it('returns chat to list before asking to exit', () => {
    const b = browser(); b.state.inChat = true; b.install(); b.back();
    expect(b.state.inChat).toBe(false);
    expect(b.state.confirmationOpen).toBe(false);
    b.back(); expect(b.state.confirmationOpen).toBe(true);
  });
  it('closes settings before returning chat to the list', () => {
    const b = browser(); b.state.inChat = true; b.state.settingsOpen = true;
    b.install(); b.back();
    expect(b.state.settingsOpen).toBe(false); expect(b.state.inChat).toBe(true);
    b.back(); expect(b.state.inChat).toBe(false);
  });
  it('dismisses the asynchronous confirmation on Back without growing history', () => {
    const b = browser(); b.install();
    for (let i = 0; i < 5; i++) {
      b.back(); expect(b.state.confirmationOpen).toBe(true);
      b.back(); expect(b.state.confirmationOpen).toBe(false);
    }
    expect(b.length).toBe(3);
  });
  it('does not intercept the unconnected pairing screen', () => {
    const b = browser(); b.state.hasConnection = false; b.install(); b.back();
    expect(b.index).toBe(0); expect(b.onBack).not.toHaveBeenCalled();
  });
  it('supports a standalone entry, confirmed disconnect, and reconnect', () => {
    const b = browser({}, false); const guard = b.install(); b.back();
    expect(b.state.confirmationOpen).toBe(true);
    // Confirm exits to PairingScreen, never relies on a nonexistent previous page.
    b.state.confirmationOpen = false; b.state.hasConnection = false;
    guard.sync(); b.flush();
    expect(b.index).toBe(0);
    b.back(); expect(b.index).toBe(0);
    b.state.hasConnection = true; guard.sync(); b.back();
    expect(b.state.confirmationOpen).toBe(true); expect(b.length).toBe(2);
  });
  it('does not open a confirmation when navigating directly to pairing to add a host', () => {
    const b = browser(); b.state.settingsOpen = true; const guard = b.install();
    b.state.settingsOpen = false; b.state.hasConnection = false; guard.sync(); b.flush();
    expect(b.onBack).not.toHaveBeenCalled();
    b.back(); expect(b.index).toBe(0);
  });
  it('handles reconnect before asynchronous history cleanup completes', () => {
    const b = browser(); const guard = b.install();
    b.state.hasConnection = false; guard.sync();
    b.state.hasConnection = true; guard.sync(); b.flush(); b.back();
    expect(b.state.confirmationOpen).toBe(true);
  });
  it.each([null, 'abc', 42, ['a'], new Date()])('accepts non-object or non-plain history state %s', (initial) => {
    const b = browser(initial); b.install();
    expect(b.win.history.state).toEqual({ __deskpilotExitGuard: true });
  });
  it('preserves plain state and avoids duplicate entries after StrictMode remount', () => {
    const b = browser({ existing: 'value' }); b.install().dispose(); b.install();
    expect(b.length).toBe(3);
    expect(b.win.history.state).toMatchObject({ existing: 'value' });
    b.back(); expect(b.onBack).toHaveBeenCalledTimes(1);
  });
  it('does not register beforeunload, cleans up listeners and restores on pageshow', () => {
    const b = browser(); const guard = b.install();
    expect(b.listeners.has('beforeunload')).toBe(false);
    guard.dispose(); b.back(); expect(b.onBack).not.toHaveBeenCalled();
    b.install(); b.emit('pageshow'); b.back();
    expect(b.state.confirmationOpen).toBe(true);
  });
});
