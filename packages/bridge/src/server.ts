import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ClientMessage,
  NotificationPushConfig,
  ServerMessage,
  VoiceRouteRequest,
} from '@deskpilot/protocol';
import type { DeskPilotConfig, NetworkTarget } from './config.js';
import type { SessionHub, ClientSink } from './hub.js';
import { resolveRequestLocale, tr, type BridgeLocale } from './i18n.js';
import { readGitFileDiff, readGitStatus } from './git.js';
import {
  cleanupExpiredUploads,
  DEFAULT_UPLOAD_RETENTION_DAYS,
  getUploadLimits,
  getUploadsStats,
  MAX_FILE_UPLOAD_BYTES,
  MediaError,
  readPreviewMedia,
  readTextFilePreview,
  saveUploadedAttachment,
} from './media.js';
import type { ExternalNotifier } from './notifier.js';
import {
  AUTH_COOKIE_NAME,
  AuthRateLimiter,
  buildAuthCookieHeader,
  extractClientIp,
  isRequestSecure,
  JumpTicketStore,
  parseCookies,
  resolveAllowedCorsOrigin,
  timingSafeTokenEqual,
} from './security.js';
import { getCloudAsrStatus, routeVoiceTranscript, transcribeAudioBuffer } from './voice.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface BridgeServerOptions {
  config: DeskPilotConfig;
  network: NetworkTarget;
  hub: SessionHub;
  notifier?: ExternalNotifier;
  ticketStore?: JumpTicketStore;
  webDistDir?: string;
  publicBaseUrl?: string;
  networkLabel?: string;
  extraSshHosts?: string[];
}

export interface BridgeServerHandle {
  httpServer: http.Server;
  wss: WebSocketServer;
  publicBaseUrl: string;
  pairUrl: string;
  wsUrl: string;
  setPublicBaseUrl(url: string, label?: string): void;
  close(): Promise<void>;
}

function resolveDefaultWebDistDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  // 1. Standalone npm package layout: <pkg>/dist/server.js -> <pkg>/web-dist
  const bundled = path.resolve(thisDir, '../web-dist');
  if (fs.existsSync(path.join(bundled, 'index.html'))) {
    return bundled;
  }
  // 2. Monorepo dev layout: packages/bridge/dist -> packages/web/dist
  return path.resolve(thisDir, '../../web/dist');
}

export async function startBridgeServer(options: BridgeServerOptions): Promise<BridgeServerHandle> {
  const { config, network, hub } = options;
  const webDistDir = options.webDistDir || resolveDefaultWebDistDir();

  let currentBaseUrl = (options.publicBaseUrl || `http://${network.ip}:${config.port}`).replace(
    /\/+$/,
    '',
  );
  let currentNetworkLabel = options.networkLabel || network.mode;

  const getPairUrl = () => `${currentBaseUrl}/?token=${encodeURIComponent(config.token)}`;
  const getWsUrl = () =>
    `${currentBaseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')}/ws`;

  const rateLimiter = new AuthRateLimiter();
  const ticketStore = options.ticketStore ?? new JumpTicketStore();

  const extractTokenCandidate = (req: http.IncomingMessage): string => {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer) return bearer;
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[AUTH_COOKIE_NAME]) return cookies[AUTH_COOKIE_NAME];
    const urlObj = new URL(req.url || '/', 'http://localhost');
    return urlObj.searchParams.get('token') || '';
  };

  const requireAuth = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const clientIp = extractClientIp(req);
    const blocked = rateLimiter.checkBlocked(clientIp);
    const reqLocale = resolveRequestLocale(req.headers['accept-language']);
    if (blocked.blocked) {
      res.setHeader('Retry-After', String(blocked.retryAfterSec));
      sendJson(res, 429, {
        error: tr(
          `Too many failed authentication attempts. Try again in ${blocked.retryAfterSec}s.`,
          `认证失败次数过多，请 ${blocked.retryAfterSec} 秒后再试`,
          reqLocale,
        ),
      });
      return false;
    }
    const candidate = extractTokenCandidate(req);
    if (timingSafeTokenEqual(candidate, config.token)) {
      rateLimiter.recordSuccess(clientIp);
      return true;
    }
    const afterFail = rateLimiter.recordFailure(clientIp);
    if (afterFail.blocked) {
      res.setHeader('Retry-After', String(afterFail.retryAfterSec));
      sendJson(res, 429, {
        error: tr(
          `Too many failed authentication attempts. Try again in ${afterFail.retryAfterSec}s.`,
          `认证失败次数过多，请 ${afterFail.retryAfterSec} 秒后再试`,
          reqLocale,
        ),
      });
      return false;
    }
    sendJson(res, 401, { error: 'Unauthorized' });
    return false;
  };

  const httpServer = http.createServer(async (req, res) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const allowedOrigin = resolveAllowedCorsOrigin(originHeader, currentBaseUrl);
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          hostName: config.hostName,
          defaultCwd: config.defaultCwd,
          networkMode: network.mode,
          providers: hub.getProviderStatuses(),
          cloudAsr: getCloudAsrStatus(),
          uploads: getUploadLimits(),
        });
        return;
      }

      // Establish HttpOnly auth cookie for same-origin browser media/preview requests
      if (pathname === '/api/auth/session' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        res.setHeader('Set-Cookie', buildAuthCookieHeader(config.token, isRequestSecure(req)));
        sendJson(res, 200, { ok: true, hostName: config.hostName });
        return;
      }

      // Redeem a single-use short-lived jump ticket from push notifications (e.g. Feishu WebView)
      if (pathname === '/api/auth/redeem-ticket' && req.method === 'POST') {
        const clientIp = extractClientIp(req);
        const reqLocale = resolveRequestLocale(req.headers['accept-language']);
        const blocked = rateLimiter.checkBlocked(clientIp);
        if (blocked.blocked) {
          res.setHeader('Retry-After', String(blocked.retryAfterSec));
          sendJson(res, 429, {
            error: tr(
              `Too many attempts. Try again in ${blocked.retryAfterSec}s.`,
              `尝试次数过多，请 ${blocked.retryAfterSec} 秒后再试`,
              reqLocale,
            ),
          });
          return;
        }
        const body = await readJsonBody<{ ticket?: string }>(req);
        const record = ticketStore.redeemForPreview(body.ticket || '');
        if (!record) {
          rateLimiter.recordFailure(clientIp);
          sendJson(res, 401, {
            error: tr(
              'Jump ticket expired or already used. Please scan the QR code or enter your token.',
              '跳转票据已失效或已被使用，请重新扫码或输入令牌',
              reqLocale,
            ),
          });
          return;
        }
        rateLimiter.recordSuccess(clientIp);
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, 200, { ok: true, ...record });
        return;
      }

      // Preview credentials only work here. Never fall back to an ambient admin cookie.
      if ((pathname === '/api/session-preview' && req.method === 'GET') ||
          (pathname === '/api/session-preview/close' && req.method === 'POST')) {
        res.setHeader('Cache-Control', 'no-store');
        const auth = req.headers.authorization || '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        const key = ticketStore.getPreviewSession(token);
        if (!key) {
          sendJson(res, 401, { error: 'Preview expired' });
          return;
        }
        if (req.method === 'POST') {
          ticketStore.revokePreview(token);
          sendJson(res, 200, { ok: true });
          return;
        }
        try {
          const preview = await hub.getSessionPreview(key);
          if (ticketStore.getPreviewSession(token) !== key) {
            sendJson(res, 401, { error: 'Preview expired' });
            return;
          }
          sendJson(res, 200, preview);
        } catch {
          sendJson(res, 404, { error: 'Preview unavailable' });
        }
        return;
      }

      if (pathname === '/pair' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const pairUrl = getPairUrl();
        const qrSvg = await QRCode.toString(pairUrl, { type: 'svg', margin: 2, width: 280 });
        const langParam = urlObj.searchParams.get('lang')?.trim().toLowerCase();
        const pageLocale: BridgeLocale =
          langParam === 'zh'
            ? 'zh'
            : langParam === 'en'
              ? 'en'
              : resolveRequestLocale(req.headers['accept-language']);
        const html = renderPairPageHtml({
          hostName: config.hostName,
          networkLabel: currentNetworkLabel,
          pairUrl,
          qrSvg,
          locale: pageLocale,
        });
        const body = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (pathname === '/api/pair-info' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        res.setHeader('Cache-Control', 'no-store');
        const pairUrl = getPairUrl();
        const wsUrl = getWsUrl();
        const qrSvg = await QRCode.toString(pairUrl, { type: 'svg', margin: 1 });
        sendJson(res, 200, {
          hostName: config.hostName,
          pairUrl,
          wsUrl,
          ip: network.ip,
          port: config.port,
          networkMode: currentNetworkLabel,
          allLanIps: network.allLanIps,
          tailscaleIp: network.tailscaleIp,
          qrSvg,
        });
        return;
      }

      if (pathname === '/api/voice/route' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        const body = await readJsonBody<VoiceRouteRequest>(req);
        const result = routeVoiceTranscript(body);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/voice/transcribe' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        const mimeType = (req.headers['content-type'] || 'audio/webm').split(';')[0].trim();
        const lang = urlObj.searchParams.get('lang') || 'zh';
        const buffer = await readRawBody(req, 15 * 1024 * 1024);
        const result = await transcribeAudioBuffer(buffer, mimeType, lang);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/uploads' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        const fileName = urlObj.searchParams.get('filename') || 'attachment.bin';
        const sessionId = urlObj.searchParams.get('sessionId') || undefined;
        const remoteHost = urlObj.searchParams.get('remoteHost') || undefined;
        const mimeType = (req.headers['content-type'] || 'application/octet-stream')
          .split(';')[0]
          .trim();
        const buffer = await readRawBody(req, MAX_FILE_UPLOAD_BYTES);
        const attachment = await saveUploadedAttachment({
          buffer,
          fileName,
          mimeType,
          sessionId,
          remoteHost,
          extraSshHosts: options.extraSshHosts,
        });
        sendJson(res, 200, { attachment });
        return;
      }

      if (pathname === '/api/uploads/stats' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const stats = await getUploadsStats();
        sendJson(res, 200, {
          ...stats,
          retentionDays: DEFAULT_UPLOAD_RETENTION_DAYS,
        });
        return;
      }

      if (pathname === '/api/uploads/cleanup' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        const body = await readJsonBody<{ maxAgeDays?: number }>(req);
        const maxAgeDays =
          typeof body.maxAgeDays === 'number' && Number.isFinite(body.maxAgeDays)
            ? body.maxAgeDays
            : DEFAULT_UPLOAD_RETENTION_DAYS;
        const result = await cleanupExpiredUploads({ maxAgeDays });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/media' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const rawPath = urlObj.searchParams.get('path') || '';
        const remoteHost = urlObj.searchParams.get('remoteHost') || undefined;
        const { buffer, mimeType } = await readPreviewMedia({
          rawPath,
          remoteHost,
          extraSshHosts: options.extraSshHosts,
        });
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Content-Length': buffer.length,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        });
        res.end(buffer);
        return;
      }

      if (pathname === '/api/files/preview' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const rawPath = urlObj.searchParams.get('path') || '';
        const remoteHost = urlObj.searchParams.get('remoteHost') || undefined;
        const preview = await readTextFilePreview({
          rawPath,
          remoteHost,
          extraSshHosts: options.extraSshHosts,
        });
        sendJson(res, 200, preview);
        return;
      }

      if (pathname === '/api/git/status' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const cwd = urlObj.searchParams.get('cwd') || '';
        const remoteHost = urlObj.searchParams.get('remoteHost') || undefined;
        const result = await readGitStatus({
          cwd,
          remoteHost,
          extraSshHosts: options.extraSshHosts,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/git/diff' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        const cwd = urlObj.searchParams.get('cwd') || '';
        const filePath = urlObj.searchParams.get('path') || '';
        const remoteHost = urlObj.searchParams.get('remoteHost') || undefined;
        const untracked = urlObj.searchParams.get('untracked') === '1';
        const result = await readGitFileDiff({
          cwd,
          filePath,
          remoteHost,
          untracked,
          extraSshHosts: options.extraSshHosts,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/notifications/config' && req.method === 'GET') {
        if (!requireAuth(req, res)) return;
        if (!options.notifier) {
          sendJson(res, 404, { error: 'External notifier unavailable' });
          return;
        }
        sendJson(res, 200, { config: options.notifier.getConfig() });
        return;
      }

      if (pathname === '/api/notifications/config' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        if (!options.notifier) {
          sendJson(res, 404, { error: 'External notifier unavailable' });
          return;
        }
        const body = await readJsonBody<Partial<NotificationPushConfig>>(req);
        const saved = options.notifier.updateConfig(body);
        sendJson(res, 200, { config: saved });
        return;
      }

      if (pathname === '/api/notifications/test' && req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        if (!options.notifier) {
          sendJson(res, 404, { error: 'External notifier unavailable' });
          return;
        }
        const body = await readJsonBody<Partial<NotificationPushConfig>>(req);
        await options.notifier.sendTest(body && Object.keys(body).length > 0 ? body : undefined);
        sendJson(res, 200, { ok: true });
        return;
      }

      // Serve embedded mobile-first PWA static files
      serveStaticPwa(webDistDir, pathname, res);
    } catch (err) {
      if (err instanceof MediaError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('exceeds limit') ? 413 : 500;
      sendJson(res, status, { error: message });
    }
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const clientIp = extractClientIp(req);
    const blocked = rateLimiter.checkBlocked(clientIp);
    if (blocked.blocked) {
      try {
        ws.close(4003, 'Too many failed auth attempts');
      } catch {
        // ignore
      }
      return;
    }

    const clientId = crypto.randomUUID();
    const sink: ClientSink = {
      id: clientId,
      authenticated: false,
      subscriptions: new Set(),
      send(message: ServerMessage) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(message));
        }
      },
      close(code?: number, reason?: string) {
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      },
    };

    hub.registerClient(sink);

    ws.on('message', (data) => {
      let parsed: ClientMessage;
      try {
        parsed = JSON.parse(data.toString('utf8')) as ClientMessage;
      } catch {
        sink.send({
          type: 'error',
          code: 'invalid_json',
          message: 'Malformed JSON payload.',
        });
        return;
      }
      if (parsed.type === 'hello') {
        if (timingSafeTokenEqual(parsed.token, config.token)) {
          rateLimiter.recordSuccess(clientIp);
        } else {
          rateLimiter.recordFailure(clientIp);
        }
      }
      void hub.handleClientMessage(sink, parsed);
    });

    ws.on('close', () => {
      hub.unregisterClient(clientId);
    });

    ws.on('error', () => {
      hub.unregisterClient(clientId);
    });
  });

  wss.on('error', () => {
    // Forwarded errors from httpServer (e.g. EADDRINUSE) are handled cleanly below
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            tr(
              `Port ${config.port} is already in use. Another DeskPilot instance may be running — stop it with \`deskpilot daemon stop\` or pass \`--port <other-port>\`.`,
              `端口 ${config.port} 已被占用，可能已有另一个 DeskPilot 实例在运行。可先执行 \`deskpilot daemon stop\` 停止后台服务，或改用 \`--port <其他端口>\`。`,
            ),
          ),
        );
        return;
      }
      reject(err);
    };
    httpServer.once('error', onError);
    httpServer.listen(config.port, '0.0.0.0', () => {
      httpServer.off('error', onError);
      resolve();
    });
  });

  return {
    httpServer,
    wss,
    get publicBaseUrl() {
      return currentBaseUrl;
    },
    get pairUrl() {
      return getPairUrl();
    },
    get wsUrl() {
      return getWsUrl();
    },
    setPublicBaseUrl(url: string, label?: string) {
      currentBaseUrl = url.replace(/\/+$/, '');
      if (label) currentNetworkLabel = label;
    },
    async close() {
      const wsClosed = new Promise<void>((resolve) => wss.close(() => resolve()));
      const httpClosed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      for (const client of wss.clients) client.close(1001, 'Server shutting down');
      const deadline = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
        httpServer.closeAllConnections();
      }, 2000);
      try {
        await Promise.all([wsClosed, httpClosed]);
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPairPageHtml(input: {
  hostName: string;
  networkLabel: string;
  pairUrl: string;
  qrSvg: string;
  locale: BridgeLocale;
}): string {
  const safeHost = escapeHtml(input.hostName);
  const safeNet = escapeHtml(input.networkLabel.toUpperCase());
  const safeUrl = escapeHtml(input.pairUrl);
  const loc = input.locale;
  const pageTitle = tr('DeskPilot Mobile Pairing QR', 'DeskPilot 高清扫码配对', loc);
  const heading = tr('Pair Your Phone with DeskPilot', 'DeskPilot 手机扫码配对', loc);
  const subtitle = tr(
    'Scan this QR code with your phone camera to connect to your desktop AI agents.',
    '用手机相机扫描下方高清二维码，立即连接本机 AI Agent',
    loc,
  );
  const copyLabel = tr('Copy Pairing Link', '复制配对链接', loc);
  const copiedLabel = tr('Copied', '已复制', loc);
  const openLabel = tr('Open Web UI', '直接打开控制端', loc);
  const warnText = tr(
    'Never share this QR code or link — the token grants execution access on your computer.',
    '请勿将此二维码或链接分享给他人（令牌具有本机执行权限）。',
    loc,
  );
  return `<!doctype html>
<html lang="${loc === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: #f1f5f9;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 20px;
      padding: 28px 24px;
      box-shadow: 0 18px 40px rgba(15, 23, 42, 0.08);
      text-align: center;
    }
    .badge-row {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
    }
    .badge {
      font-size: 12px;
      font-weight: 600;
      padding: 3px 10px;
      border-radius: 999px;
      background: #eff6ff;
      color: #2563eb;
    }
    .badge.net {
      background: #ecfdf5;
      color: #059669;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 700;
    }
    .sub {
      margin: 0 0 20px;
      font-size: 13.5px;
      color: #475569;
    }
    .qr-box {
      display: inline-flex;
      padding: 14px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      margin-bottom: 18px;
    }
    .qr-box svg {
      width: 260px;
      height: 260px;
      display: block;
    }
    .url-box {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 11px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      font-size: 12px;
      color: #334155;
      word-break: break-all;
      text-align: left;
      margin-bottom: 12px;
    }
    .btn-row {
      display: flex;
      gap: 8px;
      justify-content: center;
    }
    .btn {
      flex: 1;
      padding: 9px 14px;
      border-radius: 10px;
      border: 1px solid #cbd5e1;
      background: #ffffff;
      color: #0f172a;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    .btn.primary {
      background: #0f172a;
      border-color: #0f172a;
      color: #ffffff;
    }
    .warn {
      margin: 14px 0 0;
      font-size: 12px;
      color: #64748b;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge-row">
      <span class="badge">${safeHost}</span>
      <span class="badge net">${safeNet}</span>
    </div>
    <h1>${escapeHtml(heading)}</h1>
    <p class="sub">${escapeHtml(subtitle)}</p>
    <div class="qr-box">${input.qrSvg}</div>
    <div class="url-box" id="pair-url">${safeUrl}</div>
    <div class="btn-row">
      <button type="button" class="btn primary" id="copy-btn">${escapeHtml(copyLabel)}</button>
      <a class="btn" href="${safeUrl}">${escapeHtml(openLabel)}</a>
    </div>
    <p class="warn">${escapeHtml(warnText)}</p>
  </main>
  <script>
    document.getElementById('copy-btn').addEventListener('click', function () {
      var text = document.getElementById('pair-url').textContent || '';
      var btn = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = ${JSON.stringify(copiedLabel)};
          setTimeout(function () { btn.textContent = ${JSON.stringify(copyLabel)}; }, 1600);
        });
      }
    });
  </script>
</body>
</html>`;
}

async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readRawBody(req, 1024 * 1024);
  return JSON.parse(raw.toString('utf8') || '{}') as T;
}

function serveStaticPwa(webDistDir: string, pathname: string, res: http.ServerResponse): void {
  if (!fs.existsSync(webDistDir)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><body style="font-family:sans-serif;padding:2rem;background:#0f172a;color:#e2e8f0">
        <h2>DeskPilot Bridge is running</h2>
        <p>Web PWA build not found at <code>${webDistDir}</code>. Run <code>pnpm build</code> first.</p>
      </body></html>`,
    );
    return;
  }

  const safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(webDistDir, safePath);

  if (!filePath.startsWith(webDistDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(webDistDir, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(filePath);
  const baseName = path.basename(filePath).toLowerCase();
  const noCache = ext === '.html' || baseName === 'sw.js' || baseName === 'manifest.webmanifest';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': noCache ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  res.end(content);
}
