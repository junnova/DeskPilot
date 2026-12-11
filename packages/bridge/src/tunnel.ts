import { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCliBinary, spawnResolvedCli, type ResolvedCli } from './utils/cliSpawn.js';
import { getBridgeLocale, tr, type BridgeLocale } from './i18n.js';

export type TunnelProvider = 'auto' | 'named' | 'cloudflare' | 'pinggy' | 'ngrok';
export type ResolvedTunnelProvider = 'named' | 'cloudflare' | 'pinggy' | 'ngrok';

export interface NamedTunnelConfig {
  tunnelId: string;
  tunnelName: string;
  hostname: string;
  credentialsFile: string;
}

export interface TunnelHandle {
  provider: ResolvedTunnelProvider;
  publicUrl: string;
  onUnexpectedExit?: (listener: (reason: string) => void) => void;
  close(): Promise<void>;
}

export interface SupervisedTunnelOptions {
  requested: TunnelProvider;
  port: number;
  timeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  launchFn?: (
    requested: TunnelProvider,
    port: number,
    timeoutMs?: number,
  ) => Promise<TunnelHandle>;
  onDisconnected?: (reason: string, retryDelayMs: number, attempt: number) => void;
  onReconnected?: (info: {
    provider: ResolvedTunnelProvider;
    publicUrl: string;
    previousUrl: string;
    urlChanged: boolean;
  }) => void;
  onRetryFailed?: (reason: string, nextDelayMs: number, attempt: number) => void;
}

export function computeTunnelBackoffMs(
  attempt: number,
  baseMs = 3_000,
  maxMs = 30_000,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

export function getNamedTunnelConfigPath(): string {
  return path.join(os.homedir(), '.deskpilot', 'named-tunnel.json');
}

export function loadNamedTunnelConfig(): NamedTunnelConfig | null {
  try {
    const cfgPath = getNamedTunnelConfigPath();
    if (!fs.existsSync(cfgPath)) return null;
    const data = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<NamedTunnelConfig>;
    if (!data.tunnelId || !data.hostname || !data.credentialsFile) return null;
    if (!fs.existsSync(data.credentialsFile)) return null;
    return {
      tunnelId: data.tunnelId,
      tunnelName: data.tunnelName || 'deskpilot',
      hostname: data.hostname.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
      credentialsFile: data.credentialsFile,
    };
  } catch {
    return null;
  }
}

export function resolveCloudflaredBinary(): ResolvedCli | null {
  const fromPath = resolveCliBinary('cloudflared');
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return { command: p, argsPrefix: [], resolvedPath: p };
      }
    }
  }
  return null;
}

export function extractTunnelUrl(
  provider: ResolvedTunnelProvider,
  text: string,
): string | null {
  if (provider === 'cloudflare') {
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i);
    return m ? m[0] : null;
  }

  if (provider === 'pinggy') {
    const matches = text.match(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}\b/gi) || [];
    for (const url of matches) {
      const lower = url.toLowerCase();
      if (
        lower.includes('dashboard.pinggy.io') ||
        lower === 'https://pinggy.io' ||
        lower.endsWith('://pinggy.io')
      ) {
        continue;
      }
      if (lower.includes('pinggy')) {
        return url;
      }
    }
    return null;
  }

  if (provider === 'ngrok') {
    const m = text.match(/https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|io|dev)\b/i);
    return m ? m[0] : null;
  }

  return null;
}

async function waitForCloudflareAuthoritativeDns(
  publicUrl: string,
  maxWaitMs = 20_000,
): Promise<boolean> {
  let host = '';
  try {
    host = new URL(publicUrl).hostname;
  } catch {
    return false;
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(
        `https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`,
        {
          headers: { Accept: 'application/dns-json' },
          signal: controller.signal,
        },
      );
      clearTimeout(t);
      if (res.ok) {
        const json = (await res.json()) as { Status?: number; Answer?: unknown[] };
        if (json.Status === 0 && Array.isArray(json.Answer) && json.Answer.length > 0) {
          // Give edge/ISP DNS a short grace period after authoritative publication
          await new Promise((r) => setTimeout(r, 4000));
          return true;
        }
      }
    } catch {
      // ignore transient DoH query errors
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return false;
}

async function verifyTunnelReachable(
  provider: ResolvedTunnelProvider,
  publicUrl: string,
  maxWaitMs = 15_000,
): Promise<boolean> {
  if (provider === 'cloudflare') {
    // Query 1.1.1.1 DoH first so we NEVER poison the local router/ISP DNS cache
    // with a premature NXDOMAIN before Cloudflare finishes publishing the hostname.
    const published = await waitForCloudflareAuthoritativeDns(publicUrl, Math.max(maxWaitMs, 18_000));
    if (!published) return false;
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${publicUrl.replace(/\/+$/, '')}/api/health`, {
        signal: controller.signal,
      });
      clearTimeout(t);
      if (res.ok) return true;
    } catch {
      // Wait for DNS / edge propagation
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return false;
}

export interface TunnelAttemptFailure {
  provider: ResolvedTunnelProvider;
  reason: string;
}

export class TunnelStartError extends Error {
  readonly requested: TunnelProvider;
  readonly attempts: TunnelAttemptFailure[];
  readonly suggestions: string[];

  constructor(
    message: string,
    options: {
      requested: TunnelProvider;
      attempts: TunnelAttemptFailure[];
      suggestions: string[];
    },
  ) {
    super(message);
    this.name = 'TunnelStartError';
    this.requested = options.requested;
    this.attempts = options.attempts;
    this.suggestions = options.suggestions;
  }
}

export function resolveAutoTunnelOrder(available: {
  named: boolean;
  cloudflare: boolean;
  pinggy: boolean;
  ngrok: boolean;
}): ResolvedTunnelProvider[] {
  const order: ResolvedTunnelProvider[] = [];
  if (available.named && available.cloudflare) order.push('named');
  if (available.cloudflare) order.push('cloudflare');
  if (available.pinggy) order.push('pinggy');
  if (available.ngrok) order.push('ngrok');
  return order;
}

export function formatTunnelFailureAdvice(options: {
  requested: TunnelProvider;
  attempts: TunnelAttemptFailure[];
  hasCloudflared: boolean;
  platform?: NodeJS.Platform;
  locale?: BridgeLocale;
}): string[] {
  const platform = options.platform ?? process.platform;
  const locale = options.locale ?? getBridgeLocale();
  const suggestions: string[] = [];
  const pinggyFailure = options.attempts.find((a) => a.provider === 'pinggy');
  const cloudflareFailure = options.attempts.find(
    (a) => a.provider === 'cloudflare' || a.provider === 'named',
  );

  const cloudflaredInstallHint =
    platform === 'win32'
      ? tr(
          'winget install Cloudflare.cloudflared (reopen terminal, then run `deskpilot --tunnel`)',
          'winget install Cloudflare.cloudflared（安装后重开终端，再运行 deskpilot --tunnel）',
          locale,
        )
      : platform === 'darwin'
        ? tr(
            'brew install cloudflared (then run `deskpilot --tunnel`)',
            'brew install cloudflared（安装后再运行 deskpilot --tunnel）',
            locale,
          )
        : tr(
            'Install cloudflared from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
            '参考 https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ 安装 cloudflared',
            locale,
          );

  if (pinggyFailure) {
    if (/kex_exchange_identification|connection closed|timed out|refused/i.test(pinggyFailure.reason)) {
      suggestions.push(
        tr(
          'Pinggy uses SSH over port 443, which corporate firewalls often block or rate-limit on shared IPs.',
          'Pinggy 走 443 端口 SSH，容易被公司防火墙拦截或受同出口 IP 免费并发限流影响。',
          locale,
        ),
      );
    }
  }

  if (!options.hasCloudflared) {
    suggestions.push(
      tr(
        `Recommended: install Cloudflare Tunnel (HTTPS/HTTP2, no 60-min limit, more reliable behind firewalls): ${cloudflaredInstallHint}`,
        `推荐安装 Cloudflare Tunnel（走 HTTPS/HTTP2、无 60 分钟限时、办公网更稳定）：${cloudflaredInstallHint}`,
        locale,
      ),
    );
  } else if (cloudflareFailure) {
    suggestions.push(
      tr(
        'Cloudflare tunnel is unreachable: check your network/proxy access to Cloudflare, or try `deskpilot --tunnel pinggy` or a permanent domain (`deskpilot setup-tunnel`).',
        'Cloudflare 隧道暂不可达：请检查当前网络/代理是否可访问 Cloudflare，或运行 deskpilot --tunnel pinggy / 配置固定域名（deskpilot setup-tunnel）。',
        locale,
      ),
    );
  } else if (options.requested === 'pinggy') {
    suggestions.push(
      tr(
        'cloudflared is already installed — switch to the more reliable Cloudflare tunnel: `deskpilot --tunnel cloudflare`',
        '本机已安装 cloudflared，建议改用更稳定的 Cloudflare 隧道：deskpilot --tunnel cloudflare',
        locale,
      ),
    );
  }

  suggestions.push(
    tr(
      'If your phone and computer share the same Wi-Fi/LAN, run `deskpilot` (without --tunnel) for direct local access, or use `deskpilot --tailscale`.',
      '如果手机与电脑在同一 Wi-Fi / 局域网，可直接运行 deskpilot（不加 --tunnel）免公网隧道直连；或使用 deskpilot --tailscale。',
      locale,
    ),
  );

  return suggestions;
}

export async function startTunnel(
  requested: TunnelProvider,
  port: number,
  timeoutMs = 20_000,
): Promise<TunnelHandle> {
  const hasCloudflared = Boolean(resolveCloudflaredBinary());

  if (requested === 'auto') {
    const order = resolveAutoTunnelOrder({
      named: Boolean(loadNamedTunnelConfig()),
      cloudflare: hasCloudflared,
      pinggy: Boolean(resolveCliBinary('ssh')),
      ngrok: Boolean(resolveCliBinary('ngrok')),
    });

    if (order.length === 0) {
      throw new TunnelStartError(
        tr(
          'No tunnel tool detected (cloudflared / ssh / ngrok)',
          '未检测到可用的隧道工具（cloudflared / ssh / ngrok）',
        ),
        {
        requested,
        attempts: [],
        suggestions: formatTunnelFailureAdvice({
          requested,
          attempts: [],
          hasCloudflared,
        }),
      });
    }

    const attempts: TunnelAttemptFailure[] = [];
    for (let i = 0; i < order.length; i += 1) {
      const candidate = order[i];
      const hasNext = i < order.length - 1;
      try {
        const handle = await launchSingleTunnel(candidate, port, timeoutMs);
        const reachable = await verifyTunnelReachable(candidate, handle.publicUrl, 12_000);
        if (reachable) {
          return handle;
        }
        await handle.close();
        const reason = tr(
          `${candidate} tunnel domain (${handle.publicUrl}) is unreachable or failed DNS resolution`,
          `${candidate} 隧道域名 (${handle.publicUrl}) 无法解析或不可达`,
        );
        attempts.push({ provider: candidate, reason });
        console.warn(
          `[deskpilot] ${reason}${hasNext ? tr('; trying next tunnel provider...', '，尝试下一个隧道通道...') : ''}`,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        attempts.push({ provider: candidate, reason });
        console.warn(
          tr(
            `[deskpilot] ${candidate} tunnel failed to start (${reason})${hasNext ? '; trying next tunnel provider...' : ''}`,
            `[deskpilot] ${candidate} 隧道启动失败 (${reason})${hasNext ? '，尝试下一个隧道通道...' : ''}`,
          ),
        );
      }
    }

    const summary =
      attempts.length > 0
        ? attempts.map((a) => `${a.provider}: ${a.reason}`).join('; ')
        : tr('All public tunnels failed to start', '所有公网隧道均启动失败');
    throw new TunnelStartError(summary, {
      requested,
      attempts,
      suggestions: formatTunnelFailureAdvice({
        requested,
        attempts,
        hasCloudflared,
      }),
    });
  }

  let handle: TunnelHandle;
  try {
    handle = await launchSingleTunnel(requested, port, timeoutMs);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const attempts: TunnelAttemptFailure[] = [{ provider: requested, reason }];
    throw new TunnelStartError(reason, {
      requested,
      attempts,
      suggestions: formatTunnelFailureAdvice({
        requested,
        attempts,
        hasCloudflared,
      }),
    });
  }
  const reachable = await verifyTunnelReachable(requested, handle.publicUrl, 15_000);
  if (!reachable) {
    console.warn(
      tr(
        `[deskpilot] Warning: ${handle.publicUrl} did not pass local DNS/HTTPS self-check (if your phone shows NXDOMAIN, wait a few seconds and retry or try \`deskpilot --tunnel pinggy\`).`,
        `[deskpilot] 警告：${handle.publicUrl} 在当前网络下暂未通过 DNS/HTTPS 自检（如扫码报 NXDOMAIN，请稍等几秒重试或改用 deskpilot --tunnel pinggy）。`,
      ),
    );
  }
  return handle;
}

async function launchSingleTunnel(
  provider: ResolvedTunnelProvider,
  port: number,
  timeoutMs: number,
): Promise<TunnelHandle> {
  if (provider === 'named') {
    return launchNamedCloudflareTunnel(port, timeoutMs);
  }

  let binary: ResolvedCli | null = null;
  let args: string[] = [];

  if (provider === 'cloudflare') {
    binary = resolveCloudflaredBinary();
    if (!binary) {
      throw new Error(
        tr(
          'cloudflared not found. Install it first (Windows: winget install Cloudflare.cloudflared; macOS: brew install cloudflared), or use --tunnel pinggy',
          '未检测到 cloudflared，请先安装 (Windows: winget install Cloudflare.cloudflared)，或改用 --tunnel pinggy',
        ),
      );
    }
    // Use HTTP/2 instead of QUIC for higher reliability across corporate/mobile NATs
    args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--protocol', 'http2', '--no-autoupdate'];
  } else if (provider === 'pinggy') {
    binary = resolveCliBinary('ssh');
    if (!binary) {
      throw new Error(tr('ssh command not found; cannot start Pinggy tunnel', '未检测到 ssh 命令，无法启动 Pinggy 隧道'));
    }
    const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
    args = [
      '-T',
      '-p',
      '443',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      `UserKnownHostsFile=${nullDev}`,
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=30',
      `-R0:127.0.0.1:${port}`,
      'free.pinggy.io',
    ];
  } else if (provider === 'ngrok') {
    binary = resolveCliBinary('ngrok');
    if (!binary) {
      throw new Error(
        tr(
          'ngrok not found. Install and sign in to ngrok, or use --tunnel cloudflare / pinggy',
          '未检测到 ngrok，请先安装并登录 ngrok，或改用 --tunnel cloudflare / pinggy',
        ),
      );
    }
    args = ['http', String(port), '--log=stdout', '--log-format=logfmt'];
  }

  const child: ChildProcess = spawnResolvedCli(binary!, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const publicUrl = await new Promise<string>((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(
        new Error(
          tr(
            `Timed out waiting for ${provider} tunnel URL (${Math.round(timeoutMs / 1000)}s)`,
            `等待 ${provider} 隧道地址超时 (${Math.round(timeoutMs / 1000)}s)`,
          ),
        ),
      );
    }, timeoutMs);

    const onChunk = (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      const found = extractTunnelUrl(provider, buffer);
      if (found) {
        settled = true;
        clearTimeout(timer);
        resolve(found);
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          tr(
            `${provider} tunnel process exited early (code=${code}): ${buffer.trim().slice(-240)}`,
            `${provider} 隧道进程提前退出 (code=${code}): ${buffer.trim().slice(-240)}`,
          ),
        ),
      );
    });
  });

  let closing = false;
  const exitListeners: Array<(reason: string) => void> = [];
  let notifiedExit = false;
  const emitUnexpectedExit = (reason: string) => {
    if (closing || notifiedExit) return;
    notifiedExit = true;
    for (const fn of exitListeners) {
      try {
        fn(reason);
      } catch {
        // ignore listener errors
      }
    }
  };

  child.once('exit', (code, signal) => {
    emitUnexpectedExit(
      signal
        ? tr(`${provider} tunnel terminated by signal (${signal})`, `${provider} 隧道被信号终止 (${signal})`)
        : tr(`${provider} tunnel disconnected (code=${code ?? 'unknown'})`, `${provider} 隧道连接断开 (code=${code ?? 'unknown'})`),
    );
  });
  child.once('error', (err) => {
    emitUnexpectedExit(tr(`${provider} tunnel process error: ${err.message}`, `${provider} 隧道进程异常: ${err.message}`));
  });

  return {
    provider,
    publicUrl,
    onUnexpectedExit(listener) {
      exitListeners.push(listener);
    },
    async close() {
      closing = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
  };
}

async function launchNamedCloudflareTunnel(
  port: number,
  timeoutMs: number,
): Promise<TunnelHandle> {
  const binary = resolveCloudflaredBinary();
  if (!binary) {
    throw new Error(tr('cloudflared not found; cannot start named domain tunnel', '未检测到 cloudflared，无法启动固定域名隧道'));
  }
  const named = loadNamedTunnelConfig();
  if (!named) {
    throw new Error(
      tr(
        `Named tunnel config not found (${getNamedTunnelConfigPath()})`,
        `未找到固定隧道配置 (${getNamedTunnelConfigPath()})`,
      ),
    );
  }

  const configDir = path.join(os.homedir(), '.deskpilot');
  fs.mkdirSync(configDir, { recursive: true });
  const ymlPath = path.join(configDir, 'cloudflared.yml');
  const ymlContent = [
    `tunnel: ${named.tunnelId}`,
    `credentials-file: ${named.credentialsFile}`,
    'ingress:',
    `  - hostname: ${named.hostname}`,
    `    service: http://127.0.0.1:${port}`,
    '  - service: http_status:404',
    '',
  ].join('\n');
  fs.writeFileSync(ymlPath, ymlContent, 'utf8');

  const child = spawnResolvedCli(
    binary,
    ['tunnel', '--config', ymlPath, '--protocol', 'http2', '--no-autoupdate', 'run', named.tunnelId],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const publicUrl = `https://${named.hostname}`;

  await new Promise<void>((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(
        new Error(
          tr(
            `Timed out waiting for named tunnel ${named.hostname} to connect`,
            `等待固定隧道 ${named.hostname} 连接超时`,
          ),
        ),
      );
    }, timeoutMs);

    const onChunk = (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      if (/Registered tunnel connection/i.test(buffer)) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          tr(
            `Named tunnel process exited early (code=${code}): ${buffer.trim().slice(-240)}`,
            `固定隧道进程提前退出 (code=${code}): ${buffer.trim().slice(-240)}`,
          ),
        ),
      );
    });
  });

  let closing = false;
  const exitListeners: Array<(reason: string) => void> = [];
  let notifiedExit = false;
  const emitUnexpectedExit = (reason: string) => {
    if (closing || notifiedExit) return;
    notifiedExit = true;
    for (const fn of exitListeners) {
      try {
        fn(reason);
      } catch {
        // ignore listener errors
      }
    }
  };

  child.once('exit', (code, signal) => {
    emitUnexpectedExit(
      signal
        ? tr(`Named tunnel terminated by signal (${signal})`, `固定隧道被信号终止 (${signal})`)
        : tr(`Named tunnel disconnected (code=${code ?? 'unknown'})`, `固定隧道连接断开 (code=${code ?? 'unknown'})`),
    );
  });
  child.once('error', (err) => {
    emitUnexpectedExit(tr(`Named tunnel process error: ${err.message}`, `固定隧道进程异常: ${err.message}`));
  });

  return {
    provider: 'named',
    publicUrl,
    onUnexpectedExit(listener) {
      exitListeners.push(listener);
    },
    async close() {
      closing = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Starts a tunnel and supervises its child process at runtime: if the tunnel
 * exits unexpectedly (e.g. laptop sleep/wake, network flap, or free-tier expiry),
 * automatically re-establishes it with exponential backoff.
 */
export async function startSupervisedTunnel(
  options: SupervisedTunnelOptions,
): Promise<TunnelHandle> {
  const launch = options.launchFn ?? startTunnel;
  const baseBackoffMs = options.baseBackoffMs ?? 3_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;

  let current = await launch(options.requested, options.port, options.timeoutMs);
  let lastConnectedAt = Date.now();
  let disposed = false;
  let retryTimer: NodeJS.Timeout | null = null;
  let attempt = 0;

  const scheduleReconnect = () => {
    if (disposed || retryTimer) return;
    const delayMs = computeTunnelBackoffMs(attempt, baseBackoffMs, maxBackoffMs);
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (disposed) return;
      const previousUrl = current.publicUrl;
      try {
        const next = await launch(options.requested, options.port, options.timeoutMs);
        if (disposed) {
          await next.close().catch(() => {});
          return;
        }
        current = next;
        lastConnectedAt = Date.now();
        attempt = 0;
        attachWatchdog(next);
        options.onReconnected?.({
          provider: next.provider,
          publicUrl: next.publicUrl,
          previousUrl,
          urlChanged: next.publicUrl !== previousUrl,
        });
      } catch (err) {
        if (disposed) return;
        attempt += 1;
        const nextDelay = computeTunnelBackoffMs(attempt, baseBackoffMs, maxBackoffMs);
        const reason = err instanceof Error ? err.message : String(err);
        options.onRetryFailed?.(reason, nextDelay, attempt);
        scheduleReconnect();
      }
    }, delayMs);
  };

  const attachWatchdog = (handle: TunnelHandle) => {
    handle.onUnexpectedExit?.((reason) => {
      if (disposed || handle !== current) return;
      if (Date.now() - lastConnectedAt > 60_000) {
        attempt = 0;
      }
      const delayMs = computeTunnelBackoffMs(attempt, baseBackoffMs, maxBackoffMs);
      options.onDisconnected?.(reason, delayMs, attempt + 1);
      scheduleReconnect();
    });
  };

  attachWatchdog(current);

  return {
    get provider() {
      return current.provider;
    },
    get publicUrl() {
      return current.publicUrl;
    },
    async close() {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      await current.close();
    },
  };
}
