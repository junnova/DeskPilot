import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ServerMessage,
} from '@deskpilot/protocol';
import { getActiveLocale, tr } from './i18n';

export interface SavedHost {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  lastConnectedAt: number;
}

const STORAGE_KEY = 'deskpilot.hosts.v1';
const ACTIVE_HOST_KEY = 'deskpilot.activeHostId.v1';

export function loadSavedHosts(): SavedHost[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedHost[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHostProfile(host: SavedHost): SavedHost[] {
  const list = loadSavedHosts().filter(
    (h) => h.id !== host.id && h.baseUrl !== host.baseUrl,
  );
  const next = [host, ...list].slice(0, 10);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  localStorage.setItem(ACTIVE_HOST_KEY, host.id);
  return next;
}

export function removeHostProfile(id: string): SavedHost[] {
  const next = loadSavedHosts().filter((h) => h.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function getActiveHostId(): string | null {
  return localStorage.getItem(ACTIVE_HOST_KEY);
}

export function normalizeBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return window.location.origin;
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  return trimmed;
}

export function toWebSocketUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const u = new URL(normalized);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  return u.toString();
}

export type ConnectionPhase = 'disconnected' | 'connecting' | 'connected' | 'unauthorized' | 'error';

export interface DeskPilotWsCallbacks {
  onPhaseChange: (phase: ConnectionPhase, error?: string) => void;
  onMessage: (msg: ServerMessage) => void;
  onLatency?: (ms: number) => void;
}

export class DeskPilotWsClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private disposed = false;
  private attempt = 0;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly callbacks: DeskPilotWsCallbacks;

  constructor(baseUrl: string, token: string, callbacks: DeskPilotWsCallbacks) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.callbacks = callbacks;
  }

  connect(): void {
    if (this.disposed) return;
    this.clearTimers();
    this.callbacks.onPhaseChange('connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(toWebSocketUrl(this.baseUrl));
    } catch (err) {
      this.callbacks.onPhaseChange(
        'error',
        err instanceof Error ? err.message : tr('Invalid server URL', '无效的连接地址'),
      );
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.send({
        type: 'hello',
        token: this.token,
        protocolVersion: PROTOCOL_VERSION,
        clientName: 'DeskPilot Web PWA',
        locale: getActiveLocale(),
      });
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        this.attempt = 0;
        this.callbacks.onPhaseChange('connected');
        this.startHeartbeat();
        // Trigger an immediate latency probe right after connecting
        this.send({ type: 'ping', ts: Date.now() });
      } else if (msg.type === 'pong') {
        const rtt = Math.max(1, Date.now() - msg.ts);
        this.callbacks.onLatency?.(rtt);
      } else if (msg.type === 'error' && msg.code === 'unauthorized') {
        this.callbacks.onPhaseChange(
          'unauthorized',
          tr('Invalid access token. Scan the QR code again or check your token.', '访问令牌无效，请重新扫码或核对 Token'),
        );
        this.dispose();
        return;
      }

      this.callbacks.onMessage(msg);
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      if (this.disposed) return;
      if (ev.code === 4001) {
        this.callbacks.onPhaseChange(
          'unauthorized',
          tr('Invalid access token. Scan the QR code again or check your token.', '访问令牌无效，请重新扫码或核对 Token'),
        );
        return;
      }
      if (ev.code === 4002) {
        this.callbacks.onPhaseChange(
          'error',
          tr('Protocol version mismatch. Please reload the page.', '协议版本不匹配，请刷新页面'),
        );
        return;
      }
      this.callbacks.onPhaseChange(
        'connecting',
        tr('Disconnected. Reconnecting automatically...', '连接已断开，正在自动重连...'),
      );
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose will handle reconnection
    };
  }

  send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  reconnectNow(): void {
    if (this.disposed) return;
    this.attempt = 0;
    this.clearTimers();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, 'Manual reconnect');
      } catch {
        // ignore
      }
    }
    this.connect();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client closed');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      this.send({ type: 'ping', ts: Date.now() });
    }, 20_000);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay = Math.min(1000 * Math.pow(1.6, this.attempt++), 8000);
    this.reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
