import { describe, expect, it } from 'vitest';
import {
  computeTunnelBackoffMs,
  extractTunnelUrl,
  formatTunnelFailureAdvice,
  resolveAutoTunnelOrder,
  startSupervisedTunnel,
  type TunnelHandle,
} from '../tunnel.js';
import {
  isValidTunnelHostname,
  normalizeTunnelHostname,
  parseSetupTunnelArgs,
  suggestTunnelName,
} from '../tunnelSetup.js';

describe('extractTunnelUrl', () => {
  it('extracts Cloudflare trycloudflare.com HTTPS URL', () => {
    const sample = `
2026-12-03T04:15:00Z INF +--------------------------------------------------------------------------------------------+
2026-12-03T04:15:00Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-03T04:15:00Z INF |  https://gentle-breeze-4219.trycloudflare.com                                            |
2026-12-03T04:15:00Z INF +--------------------------------------------------------------------------------------------+
`;
    expect(extractTunnelUrl('cloudflare', sample)).toBe(
      'https://gentle-breeze-4219.trycloudflare.com',
    );
  });

  it('extracts real Pinggy tunnel URL while ignoring dashboard.pinggy.io', () => {
    const sample = `
You are not authenticated.
Your tunnel will expire in 60 minutes. Upgrade to Pinggy Pro to get unrestricted tunnels. https://dashboard.pinggy.io
https://qpqia-104-247-212-9.free.pinggy.net
https://wwgmm-104-247-212-9.run.pinggy-free.link
`;
    expect(extractTunnelUrl('pinggy', sample)).toBe(
      'https://qpqia-104-247-212-9.free.pinggy.net',
    );
  });

  it('extracts ngrok HTTPS URL', () => {
    const sample = `t=2026-12-03 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://localhost:3890 url=https://abc123.ngrok-free.app`;
    expect(extractTunnelUrl('ngrok', sample)).toBe('https://abc123.ngrok-free.app');
  });
});

describe('setup-tunnel helpers', () => {
  it('normalizes and validates custom hostnames', () => {
    expect(normalizeTunnelHostname('  HTTPS://Home.Example.Dev/path/  ')).toBe('home.example.dev');
    expect(isValidTunnelHostname('home.example.dev')).toBe(true);
    expect(isValidTunnelHostname('pilot.sub.example.com')).toBe(true);
    expect(isValidTunnelHostname('localhost')).toBe(false);
    expect(isValidTunnelHostname('192.168.1.10')).toBe(false);
    expect(isValidTunnelHostname('bad host.com')).toBe(false);
  });

  it('suggests per-host tunnel names and parses CLI flags', () => {
    expect(suggestTunnelName('home.example.dev')).toBe('deskpilot-home');
    expect(suggestTunnelName('work-mac.example.dev')).toBe('deskpilot-work-mac');
    expect(parseSetupTunnelArgs(['home.example.dev', '--name', 'dp-home'])).toEqual({
      hostname: 'home.example.dev',
      name: 'dp-home',
      show: false,
      clear: false,
      help: false,
    });
    expect(parseSetupTunnelArgs(['--show'])).toEqual({
      hostname: undefined,
      name: undefined,
      show: true,
      clear: false,
      help: false,
    });
  });
});

describe('tunnel auto order and failure advice', () => {
  it('prefers named then cloudflare over pinggy when cloudflared is installed', () => {
    expect(
      resolveAutoTunnelOrder({ named: true, cloudflare: true, pinggy: true, ngrok: true }),
    ).toEqual(['named', 'cloudflare', 'pinggy', 'ngrok']);
    expect(
      resolveAutoTunnelOrder({ named: false, cloudflare: true, pinggy: true, ngrok: false }),
    ).toEqual(['cloudflare', 'pinggy']);
    expect(
      resolveAutoTunnelOrder({ named: false, cloudflare: false, pinggy: true, ngrok: false }),
    ).toEqual(['pinggy']);
  });

  it('suggests installing cloudflared and explains SSH block when pinggy fails without cloudflared', () => {
    const tips = formatTunnelFailureAdvice({
      requested: 'auto',
      attempts: [
        {
          provider: 'pinggy',
          reason: 'pinggy 隧道进程提前退出 (code=255): kex_exchange_identification: Connection closed by remote host',
        },
      ],
      hasCloudflared: false,
      platform: 'win32',
      locale: 'zh',
    });
    expect(tips.some((t) => t.includes('443 端口 SSH'))).toBe(true);
    expect(tips.some((t) => t.includes('winget install Cloudflare.cloudflared'))).toBe(true);
    expect(tips.some((t) => t.includes('不加 --tunnel'))).toBe(true);

    const enTips = formatTunnelFailureAdvice({
      requested: 'auto',
      attempts: [
        {
          provider: 'pinggy',
          reason: 'pinggy exited (code=255): kex_exchange_identification: Connection closed',
        },
      ],
      hasCloudflared: false,
      platform: 'win32',
      locale: 'en',
    });
    expect(enTips.some((t) => t.includes('port 443'))).toBe(true);
    expect(enTips.some((t) => t.includes('winget install Cloudflare.cloudflared'))).toBe(true);
    expect(enTips.some((t) => t.includes('without --tunnel'))).toBe(true);
  });

  it('suggests checking network or pinggy fallback when cloudflare fails', () => {
    const tips = formatTunnelFailureAdvice({
      requested: 'auto',
      attempts: [{ provider: 'cloudflare', reason: 'cloudflare 隧道域名不可达' }],
      hasCloudflared: true,
      platform: 'darwin',
      locale: 'zh',
    });
    expect(tips.some((t) => t.includes('Cloudflare 隧道暂不可达'))).toBe(true);
    expect(tips.some((t) => t.includes('brew install cloudflared'))).toBe(false);
  });
});

describe('tunnel watchdog supervision', () => {
  it('computes exponential backoff with cap', () => {
    expect(computeTunnelBackoffMs(0, 3000, 30000)).toBe(3000);
    expect(computeTunnelBackoffMs(1, 3000, 30000)).toBe(6000);
    expect(computeTunnelBackoffMs(2, 3000, 30000)).toBe(12000);
    expect(computeTunnelBackoffMs(5, 3000, 30000)).toBe(30000);
  });

  it('auto-reconnects after unexpected exit and retries past transient failures', async () => {
    const triggers: Array<(reason: string) => void> = [];
    let callCount = 0;

    const launchFn = async (): Promise<TunnelHandle> => {
      callCount += 1;
      if (callCount === 2) {
        throw new Error('temporary network unreachable');
      }
      const url = callCount === 1 ? 'https://first.trycloudflare.com' : 'https://second.trycloudflare.com';
      return {
        provider: 'cloudflare',
        publicUrl: url,
        onUnexpectedExit(cb) {
          triggers.push(cb);
        },
        async close() {},
      };
    };

    let reconnectedUrl = '';
    let urlChanged = false;
    let retryFailCount = 0;
    let disconnectCount = 0;

    const supervised = await startSupervisedTunnel({
      requested: 'cloudflare',
      port: 3890,
      baseBackoffMs: 15,
      maxBackoffMs: 40,
      launchFn,
      onDisconnected: () => {
        disconnectCount += 1;
      },
      onRetryFailed: () => {
        retryFailCount += 1;
      },
      onReconnected: (info) => {
        reconnectedUrl = info.publicUrl;
        urlChanged = info.urlChanged;
      },
    });

    expect(supervised.publicUrl).toBe('https://first.trycloudflare.com');
    triggers[0]('connection dropped');

    await new Promise((resolve) => setTimeout(resolve, 140));

    expect(disconnectCount).toBe(1);
    expect(retryFailCount).toBe(1);
    expect(reconnectedUrl).toBe('https://second.trycloudflare.com');
    expect(urlChanged).toBe(true);
    expect(supervised.publicUrl).toBe('https://second.trycloudflare.com');

    await supervised.close();
  });
});
