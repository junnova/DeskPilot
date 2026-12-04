import { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCliBinary, spawnResolvedCli, type ResolvedCli } from './utils/cliSpawn.js';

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
  close(): Promise<void>;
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
}): string[] {
  const platform = options.platform ?? process.platform;
  const suggestions: string[] = [];
  const pinggyFailure = options.attempts.find((a) => a.provider === 'pinggy');
  const cloudflareFailure = options.attempts.find(
    (a) => a.provider === 'cloudflare' || a.provider === 'named',
  );

  const cloudflaredInstallHint =
    platform === 'win32'
      ? 'winget install Cloudflare.cloudflared（安装后重开终端，再运行 deskpilot --tunnel）'
      : platform === 'darwin'
        ? 'brew install cloudflared（安装后再运行 deskpilot --tunnel）'
        : '参考 https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ 安装 cloudflared';

  if (pinggyFailure) {
    if (/kex_exchange_identification|connection closed|timed out|refused/i.test(pinggyFailure.reason)) {
      suggestions.push(
        'Pinggy 走 443 端口 SSH，容易被公司防火墙拦截或受同出口 IP 免费并发限流影响。',
      );
    }
  }

  if (!options.hasCloudflared) {
    suggestions.push(
      `推荐安装 Cloudflare Tunnel（走 HTTPS/HTTP2、无 60 分钟限时、办公网更稳定）：${cloudflaredInstallHint}`,
    );
  } else if (cloudflareFailure) {
    suggestions.push(
      'Cloudflare 隧道暂不可达：请检查当前网络/代理是否可访问 Cloudflare，或运行 deskpilot --tunnel pinggy / 配置固定域名（deskpilot setup-tunnel）。',
    );
  } else if (options.requested === 'pinggy') {
    suggestions.push('本机已安装 cloudflared，建议改用更稳定的 Cloudflare 隧道：deskpilot --tunnel cloudflare');
  }

  suggestions.push(
    '如果手机与电脑在同一 Wi-Fi / 局域网，可直接运行 deskpilot（不加 --tunnel）免公网隧道直连；或使用 deskpilot --tailscale。',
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
      throw new TunnelStartError('未检测到可用的隧道工具（cloudflared / ssh / ngrok）', {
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
        const reason = `${candidate} 隧道域名 (${handle.publicUrl}) 无法解析或不可达`;
        attempts.push({ provider: candidate, reason });
        console.warn(
          `[deskpilot] ${reason}${hasNext ? '，尝试下一个隧道通道...' : ''}`,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        attempts.push({ provider: candidate, reason });
        console.warn(
          `[deskpilot] ${candidate} 隧道启动失败 (${reason})${hasNext ? '，尝试下一个隧道通道...' : ''}`,
        );
      }
    }

    const summary =
      attempts.length > 0
        ? attempts.map((a) => `${a.provider}: ${a.reason}`).join('；')
        : '所有公网隧道均启动失败';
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
      `[deskpilot] 警告：${handle.publicUrl} 在当前网络下暂未通过 DNS/HTTPS 自检（如扫码报 NXDOMAIN，请稍等几秒重试或改用 deskpilot --tunnel pinggy）。`,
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
        '未检测到 cloudflared，请先安装 (Windows: winget install Cloudflare.cloudflared)，或改用 --tunnel pinggy',
      );
    }
    // Use HTTP/2 instead of QUIC for higher reliability across corporate/mobile NATs
    args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--protocol', 'http2', '--no-autoupdate'];
  } else if (provider === 'pinggy') {
    binary = resolveCliBinary('ssh');
    if (!binary) {
      throw new Error('未检测到 ssh 命令，无法启动 Pinggy 隧道');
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
      throw new Error('未检测到 ngrok，请先安装并登录 ngrok，或改用 --tunnel cloudflare / pinggy');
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
      reject(new Error(`等待 ${provider} 隧道地址超时 (${Math.round(timeoutMs / 1000)}s)`));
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
          `${provider} 隧道进程提前退出 (code=${code}): ${buffer.trim().slice(-240)}`,
        ),
      );
    });
  });

  return {
    provider,
    publicUrl,
    async close() {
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
    throw new Error('未检测到 cloudflared，无法启动固定域名隧道');
  }
  const named = loadNamedTunnelConfig();
  if (!named) {
    throw new Error(`未找到固定隧道配置 (${getNamedTunnelConfigPath()})`);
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
      reject(new Error(`等待固定隧道 ${named.hostname} 连接超时`));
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
      reject(new Error(`固定隧道进程提前退出 (code=${code}): ${buffer.trim().slice(-240)}`));
    });
  });

  return {
    provider: 'named',
    publicUrl,
    async close() {
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
  };
}
