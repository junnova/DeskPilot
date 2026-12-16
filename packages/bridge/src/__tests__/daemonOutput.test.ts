import { expect, it, vi } from 'vitest';
import qrcode from 'qrcode-terminal';

const token = 'private /+?value';
const pairUrl = 'https://bridge.invalid/?token=' + encodeURIComponent(token);
const setPublicBaseUrl = vi.fn();
vi.mock('qrcode-terminal', () => ({ default: { generate: vi.fn() } }));
vi.mock('../config.js', () => ({
  loadOrCreateConfig: () => ({ token, hostName: 'test', port: 3890 }),
  resolveNetworkTarget: () => ({ mode: 'lan' }),
}));
vi.mock('../daemon.js', () => ({ writeCurrentDaemonPid: vi.fn() }));
vi.mock('../daemonControl.js', () => ({ listenForStop: () => ({ instance: 'test' }) }));
vi.mock('../hub.js', () => ({ SessionHub: class {
  async start() {}
  getProviderStatuses() { return []; }
} }));
vi.mock('../notifier.js', () => ({ ExternalNotifier: class { async notify() {} } }));
vi.mock('../media.js', () => ({ cleanupExpiredUploads: async () => ({ deletedFiles: 0 }) }));
vi.mock('../server.js', () => ({
  startBridgeServer: async () => ({ pairUrl, wsUrl: pairUrl, setPublicBaseUrl }),
}));
vi.mock('../tunnel.js', () => ({
  startSupervisedTunnel: async ({ onReconnected }: { onReconnected: (event: unknown) => void }) => {
    const tunnel = { provider: 'cloudflare', publicUrl: 'https://bridge.invalid' };
    onReconnected({ ...tunnel, urlChanged: true });
    return tunnel;
  },
}));

it('keeps pairing credentials and QR codes out of daemon startup and recovery output', async () => {
  const argv = process.argv;
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const existing = new Set(signals.flatMap((name) => process.rawListeners(name)));
  const output: string[] = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => { output.push(args.join(' ')); });
  }
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    process.argv = ['node', 'cli.js', '--daemon-child', '--tunnel', '--providers', 'demo', '--lang', 'en'];
    await import('../cli.js');
    await vi.waitFor(() => expect(output.join('\n')).toContain('ready'));
    expect(exit).not.toHaveBeenCalled();
    expect(setPublicBaseUrl).toHaveBeenCalledTimes(2);
    expect(output.join('\n')).toContain('Tunnel recovered');
    expect(output.join('\n')).not.toMatch(/private|value|token=|[▀█▄]/);
    expect(qrcode.generate).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
    for (const name of signals) {
      for (const listener of process.rawListeners(name)) {
        if (!existing.has(listener)) process.removeListener(name, listener as () => void);
      }
    }
    vi.restoreAllMocks();
  }
});
