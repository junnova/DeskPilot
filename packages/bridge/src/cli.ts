#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import qrcodeTerminal from 'qrcode-terminal';
import type { ProviderId } from '@deskpilot/protocol';
import { AntigravityAdapter } from './adapters/antigravity.js';
import { ClaudeAdapter } from './adapters/claude.js';
import { CodexAdapter } from './adapters/codex.js';
import { DemoAdapter } from './adapters/demo.js';
import { GeminiAdapter } from './adapters/gemini.js';
import type { AgentAdapter } from './adapters/types.js';
import { loadOrCreateConfig, resolveNetworkTarget } from './config.js';
import {
  clearCurrentDaemonPidIfSelf,
  runDaemonCommand,
  writeCurrentDaemonPid,
} from './daemon.js';
import { listenForStop } from './daemonControl.js';
import { SessionHub } from './hub.js';
import { applyBridgeLocaleOverride, getBridgeLocale, tr } from './i18n.js';
import { cleanupExpiredUploads } from './media.js';
import { ExternalNotifier } from './notifier.js';
import { JumpTicketStore } from './security.js';
import { startBridgeServer, type BridgeServerHandle } from './server.js';
import {
  resolveCloudflaredBinary,
  startSupervisedTunnel,
  TunnelStartError,
  type TunnelHandle,
  type TunnelProvider,
} from './tunnel.js';
import { runSetupTunnelCommand } from './tunnelSetup.js';

interface CliArgs {
  port?: number;
  host?: string;
  token?: string;
  resetToken: boolean;
  tailscale: boolean;
  tunnel?: TunnelProvider;
  demo: boolean;
  cwd?: string;
  sshHosts: string[];
  providers?: ProviderId[];
  lang?: string;
  daemonChild: boolean;
  version: boolean;
  help: boolean;
}

function getCliPackageVersion(): string {
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(thisDir, '../package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return raw.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    resetToken: false,
    tailscale: false,
    demo: false,
    sshHosts: [],
    daemonChild: false,
    version: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === 'start') continue;
    if (arg === '-h' || arg === '--help') {
      args.help = true;
    } else if (arg === '-v' || arg === '--version') {
      args.version = true;
    } else if (arg === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (arg === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    } else if (arg === '--token' && argv[i + 1]) {
      args.token = argv[++i];
    } else if (arg === '--reset-token') {
      args.resetToken = true;
    } else if (arg === '--tailscale') {
      args.tailscale = true;
    } else if (arg === '--tunnel' || arg === '--expose') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        const lower = next.toLowerCase();
        if (
          lower === 'auto' ||
          lower === 'named' ||
          lower === 'cloudflare' ||
          lower === 'pinggy' ||
          lower === 'ngrok'
        ) {
          args.tunnel = lower;
          i++;
        } else {
          throw new Error(
            tr(
              `Unsupported tunnel mode "${next}". Valid options: auto, named, cloudflare, pinggy, ngrok`,
              `不支持的隧道类型 "${next}"，可选值：auto、named、cloudflare、pinggy、ngrok`,
            ),
          );
        }
      } else {
        args.tunnel = 'auto';
      }
    } else if (arg === '--demo') {
      args.demo = true;
    } else if (arg === '--daemon-child') {
      args.daemonChild = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      args.cwd = argv[++i];
    } else if (arg === '--ssh-hosts' && argv[i + 1]) {
      args.sshHosts = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--lang' && argv[i + 1]) {
      args.lang = argv[++i];
    } else if (arg === '--providers' && argv[i + 1]) {
      args.providers = argv[++i]
        .split(',')
        .map((s) => s.trim().toLowerCase() as ProviderId)
        .filter(
          (s) =>
            s === 'antigravity' ||
            s === 'codex' ||
            s === 'claude' ||
            s === 'gemini' ||
            s === 'demo',
        );
    }
  }
  return args;
}

function printHelp(): void {
  if (getBridgeLocale() === 'zh') {
    console.log(`
DeskPilot — 轻量本地 AI Agent 桥接服务 (Antigravity / Codex / Claude Code)

用法:
  deskpilot [start] [选项]
  deskpilot setup-tunnel [子域名] [--name <隧道名>]   # 一键配置 Cloudflare 固定域名隧道（支持多台电脑各自绑定子域名）
  deskpilot daemon <install|start|stop|status|pair|logs>   # 后台静默运行与开机自启管理（支持 Windows / macOS / Linux）

选项:
  --port <端口>            监听端口（默认 3890）
  --host <IP>              指定对外展示的 IP 地址
  --tunnel [模式]          开启公网 HTTPS 加密隧道，手机 5G 免装 App 直接扫码即用
                           可选模式：auto（默认，优先已配置固定域名 named，其次 cloudflare / pinggy / ngrok）、
                           named、cloudflare、pinggy、ngrok（同 --expose）
  --tailscale              优先使用 Tailscale 私有网络 IP（需手机和电脑登录同一 Tailscale）
  --token <自定义Token>    指定固定访问令牌（默认自动生成并持久化在 ~/.deskpilot/config.json）
  --reset-token            重新生成新的访问令牌（旧令牌立即失效）
  --cwd <目录>             新建会话的默认工作目录（默认为当前终端所在目录）
  --ssh-hosts <主机列表>   额外挂载的 SSH 远端主机（Codex / Antigravity / Claude 共用；默认自动发现已配 SSH）
  --providers <列表>       指定启用的适配器，逗号分隔（如 antigravity,codex,claude）
  --lang <en|zh>           指定终端与演示语言（默认自动跟随系统语言，也可用 DESKPILOT_LANG）
  --demo                   额外开启 Demo Sandbox 演示适配器（用于离线测试审批与流式输出）
  -v, --version            显示当前版本号
  -h, --help               显示帮助信息
`);
    return;
  }

  console.log(`
DeskPilot — Lightweight local bridge for AI coding agents (Antigravity / Codex / Claude Code)

Usage:
  deskpilot [start] [options]
  deskpilot setup-tunnel [hostname] [--name <name>]   # Configure a permanent Cloudflare Named Tunnel
  deskpilot daemon <install|start|stop|status|pair|logs>   # Background service & auto-start (Win / macOS / Linux)

Options:
  --port <port>            HTTP/WS listening port (default: 3890)
  --host <ip>              Override advertised host IP address
  --tunnel [mode]          Expose via HTTPS tunnel for 5G remote access (scan QR, no app install)
                           Modes: auto (default: named -> cloudflare -> pinggy -> ngrok),
                           named, cloudflare, pinggy, ngrok (alias: --expose)
  --tailscale              Bind/advertise your Tailscale private network IP
  --token <token>          Set a custom access token (default: generated & saved in ~/.deskpilot/config.json)
  --reset-token            Rotate the access token (immediately invalidates the old one)
  --cwd <dir>              Default working directory for new sessions (default: current directory)
  --ssh-hosts <hosts>      Extra SSH hosts to mount (comma-separated; Codex / Antigravity / Claude)
  --providers <list>       Adapters to enable, comma-separated (e.g. antigravity,codex,claude)
  --lang <en|zh>           CLI & demo language (auto-detected by default; or set DESKPILOT_LANG)
  --demo                   Enable the Demo Sandbox adapter to try DeskPilot without any agent CLI
  -v, --version            Print version number
  -h, --help               Show this help message
`);
}

function isLegacyWindowsConsole(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  // Modern terminals on Windows set one of these environment variables and
  // render Unicode half-block QR codes & emoji cleanly.
  if (env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuPID || env.TERM) {
    return false;
  }
  return true;
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const langIdx = rawArgv.indexOf('--lang');
  if (langIdx >= 0 && rawArgv[langIdx + 1]) {
    applyBridgeLocaleOverride(rawArgv[langIdx + 1]);
  }
  if (rawArgv[0] === 'setup-tunnel') {
    await runSetupTunnelCommand(rawArgv.slice(1));
    process.exit(0);
  }
  if (rawArgv[0] === 'daemon') {
    await runDaemonCommand(rawArgv.slice(1));
    process.exit(process.exitCode ?? 0);
  }

  const cli = parseArgs(rawArgv);
  if (cli.lang) {
    applyBridgeLocaleOverride(cli.lang);
  }
  const pkgVersion = getCliPackageVersion();
  if (cli.version) {
    console.log(`deskpilot-cli v${pkgVersion}`);
    process.exit(0);
  }
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  if (cli.tunnel && cli.tailscale) {
    console.error(
      tr(
        '[deskpilot] --tunnel and --tailscale cannot be used together. Please choose one.',
        '[deskpilot] --tunnel 不能与 --tailscale 同时使用，请二选一。',
      ),
    );
    process.exit(1);
  }

  const config = loadOrCreateConfig({
    port: cli.port,
    token: cli.token,
    resetToken: cli.resetToken,
    defaultCwd: cli.cwd,
  });

  const network = resolveNetworkTarget({
    host: cli.host,
    tailscale: cli.tailscale,
  });

  const enabled = new Set<ProviderId>(
    cli.providers || ['antigravity', 'codex', 'claude'],
  );
  if (cli.demo) enabled.add('demo');

  const adapters: AgentAdapter[] = [];
  if (enabled.has('antigravity'))
    adapters.push(new AntigravityAdapter({ extraSshHosts: cli.sshHosts }));
  if (enabled.has('codex')) adapters.push(new CodexAdapter({ extraSshHosts: cli.sshHosts }));
  if (enabled.has('claude')) adapters.push(new ClaudeAdapter({ extraSshHosts: cli.sshHosts }));
  if (enabled.has('gemini')) adapters.push(new GeminiAdapter());
  if (enabled.has('demo')) adapters.push(new DemoAdapter());

  let serverRef: BridgeServerHandle | null = null;
  const ticketStore = new JumpTicketStore();
  const notifier = new ExternalNotifier({
    hostName: config.hostName,
    getBaseUrl: () => serverRef?.publicBaseUrl || '',
    issueJumpTicket: (sessionKey) => ticketStore.issue({ sessionKey }).ticket,
  });

  // Quietly prune uploaded attachments older than 14 days on startup
  void cleanupExpiredUploads()
    .then((res) => {
      if (res.deletedFiles > 0) {
        const mb = (res.freedBytes / (1024 * 1024)).toFixed(1);
        console.log(
          tr(
            `[deskpilot] Pruned ${res.deletedFiles} expired uploaded attachments (freed ${mb} MB)`,
            `[deskpilot] 已自动清理 ${res.deletedFiles} 个过期上传附件（释放 ${mb} MB）`,
          ),
        );
      }
    })
    .catch(() => {});

  const hub = new SessionHub({
    token: config.token,
    hostName: config.hostName,
    defaultCwd: config.defaultCwd,
    adapters,
    onExternalNotify: (evt) => {
      void notifier.notify(
        {
          kind: evt.kind,
          title: evt.title,
          body: evt.body,
          provider: evt.provider,
          sessionId: evt.sessionId,
        },
        evt.hasActiveClients,
      );
    },
  });

  const legacyConsole = isLegacyWindowsConsole();

  console.log(
    legacyConsole
      ? tr('\n[>] Starting DeskPilot Bridge...\n', '\n[>] 正在启动 DeskPilot Bridge...\n')
      : tr('\n🚀 Starting DeskPilot Bridge...\n', '\n🚀 正在启动 DeskPilot Bridge...\n'),
  );
  await hub.start();

  const server = await startBridgeServer({
    config,
    network,
    hub,
    notifier,
    ticketStore,
    extraSshHosts: cli.sshHosts,
  });
  serverRef = server;

  let tunnel: TunnelHandle | null = null;
  let control: ReturnType<typeof listenForStop> | undefined;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    control?.dispose();
    console.log(tr('Shutting down DeskPilot Bridge...', '正在关闭 DeskPilot Bridge...'));
    try {
      await tunnel?.close();
      await server.close();
      await hub.stop();
      if (control) clearCurrentDaemonPidIfSelf(control.instance);
      process.exit(0);
    } catch (error) {
      console.error('[deskpilot] Shutdown failed', error);
      process.exit(1);
    }
  };
  if (cli.daemonChild) {
    control = listenForStop(() => void shutdown());
    writeCurrentDaemonPid(config.port, rawArgv.filter((a) => a !== '--daemon-child'), control.instance);
  }
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  if (cli.tunnel) {
    console.log(
      legacyConsole
        ? tr(
            `[>] Starting HTTPS tunnel (${cli.tunnel})...`,
            `[>] 正在建立公网 HTTPS 加密隧道 (${cli.tunnel})...`,
          )
        : tr(
            `🌐 Starting HTTPS tunnel (${cli.tunnel})...`,
            `🌐 正在建立公网 HTTPS 加密隧道 (${cli.tunnel})...`,
          ),
    );
    try {
      tunnel = await startSupervisedTunnel({
        requested: cli.tunnel,
        port: config.port,
        onDisconnected: (reason, retryDelayMs, attempt) => {
          const sec = Math.round(retryDelayMs / 1000);
          console.warn(
            tr(
              `[deskpilot] Tunnel disconnected (${reason}). Reconnecting in ${sec}s (attempt #${attempt})...`,
              `[deskpilot] 公网隧道已断开 (${reason})，${sec} 秒后进行第 ${attempt} 次自动重连...`,
            ),
          );
        },
        onRetryFailed: (reason, nextDelayMs, attempt) => {
          const sec = Math.round(nextDelayMs / 1000);
          console.warn(
            tr(
              `[deskpilot] Tunnel reconnect attempt #${attempt} failed (${reason}). Retrying in ${sec}s...`,
              `[deskpilot] 第 ${attempt} 次隧道重连失败 (${reason})，${sec} 秒后重试...`,
            ),
          );
        },
        onReconnected: ({ provider, publicUrl, urlChanged }) => {
          server.setPublicBaseUrl(publicUrl, `tunnel:${provider}`);
          if (urlChanged) {
            if (cli.daemonChild) {
              console.log(tr('[deskpilot] Tunnel recovered.', '[deskpilot] 公网隧道已恢复。'));
            } else {
              console.log(
                tr(
                  `\n[deskpilot] ✅ Tunnel recovered (${provider.toUpperCase()}). New URL: ${server.pairUrl}\n`,
                  `\n[deskpilot] ✅ 公网隧道已恢复 (${provider.toUpperCase()})，新访问地址：${server.pairUrl}\n`,
                ),
              );
              qrcodeTerminal.generate(server.pairUrl, { small: !legacyConsole });
            }
            void notifier.notify(
              {
                kind: 'tunnel_recovered',
                title: tr('Tunnel Reconnected', '公网隧道已自动恢复'),
                body: tr(
                  `Temporary tunnel URL updated to ${publicUrl}. Tap to open.`,
                  `临时隧道域名已更新为 ${publicUrl}，点击查看最新入口。`,
                ),
                overrideUrl: publicUrl,
              },
              false,
            );
          } else {
            console.log(
              tr(
                `[deskpilot] ✅ Named tunnel recovered (${publicUrl})`,
                `[deskpilot] ✅ 固定公网隧道已自动恢复 (${publicUrl})`,
              ),
            );
          }
        },
      });
      server.setPublicBaseUrl(tunnel.publicUrl, `tunnel:${tunnel.provider}`);
    } catch (err) {
      const prefix = legacyConsole ? '[!]' : '❌';
      const tipPrefix = legacyConsole ? '[*]' : '💡';
      if (err instanceof TunnelStartError) {
        console.error(
          tr(
            `\n${prefix} Failed to start tunnel: ${err.message}\n`,
            `\n${prefix} 公网隧道启动失败：${err.message}\n`,
          ),
        );
        if (err.suggestions.length > 0) {
          console.error(tr(`${tipPrefix} Suggested fixes:`, `${tipPrefix} 建议尝试以下方案：`));
          err.suggestions.forEach((s, idx) => {
            console.error(`  ${idx + 1}. ${s}`);
          });
          console.error('');
        }
      } else {
        console.error(
          tr(
            `\n${prefix} Failed to start tunnel: ${err instanceof Error ? err.message : String(err)}\n`,
            `\n${prefix} 公网隧道启动失败：${err instanceof Error ? err.message : String(err)}\n`,
          ),
        );
      }
      control?.dispose();
      if (control) clearCurrentDaemonPidIfSelf(control.instance);
      await server.close().catch(() => {});
      await hub.stop().catch(() => {});
      process.exit(1);
    }
  }

  const modeDisplay = tunnel
    ? tunnel.provider === 'named'
      ? tr(
          'CLOUDFLARE NAMED TUNNEL (permanent custom domain · 5G direct access)',
          'CLOUDFLARE 固定域名（永久地址 · 零确认页 · 手机 5G 直连）',
        )
      : tr(
          `TUNNEL (${tunnel.provider.toUpperCase()} · HTTPS encrypted · 5G zero-install PWA)`,
          `TUNNEL (${tunnel.provider.toUpperCase()} · HTTPS 加密，手机 5G 免装 App 直连)`,
        )
    : network.mode.toUpperCase();

  const localBase = `http://127.0.0.1:${config.port}`;

  console.log('==============================================================');
  console.log(
    tr(
      `  DeskPilot Bridge v${pkgVersion} ready  (${config.hostName})`,
      `  DeskPilot Bridge v${pkgVersion} 已就绪  (${config.hostName})`,
    ),
  );
  console.log('==============================================================');
  console.log(`  ${tr('Network  ', '网络模式 ')}: ${modeDisplay}`);
  if (!cli.daemonChild) {
    const encodedToken = encodeURIComponent(config.token);
    console.log(`  ${tr('Pair URL ', '扫码直达 ')}: ${server.pairUrl}`);
    console.log(`  ${tr('HD QR    ', '高清扫码 ')}: ${localBase}/pair?token=${encodedToken}`);
    console.log(`  ${tr('Local UI ', '本机打开 ')}: ${localBase}/?token=${encodedToken}`);
    console.log(`  ${tr('WS URL   ', 'WS 地址  ')}: ${server.wsUrl}`);
    console.log(`  ${tr('Token    ', '访问令牌 ')}: ${config.token}`);
  }
  if (!tunnel && network.tailscaleIp && network.mode !== 'tailscale') {
    console.log(
      tr(
        `  Tailscale: detected ${network.tailscaleIp} (pass --tailscale for private remote access)`,
        `  Tailscale: 检测到 ${network.tailscaleIp}（可加 --tailscale 跨网访问）`,
      ),
    );
  }
  if (!tunnel) {
    console.log(
      tr(
        '  Remote   : run `deskpilot --tunnel` for 5G remote access without installing an app',
        '  远程提示 : 外出用 5G 免装 App 直连，请运行 deskpilot --tunnel',
      ),
    );
  } else if (tunnel.provider === 'pinggy' && !resolveCloudflaredBinary()) {
    const installCmd =
      process.platform === 'win32'
        ? 'winget install --id Cloudflare.cloudflared'
        : process.platform === 'darwin'
          ? 'brew install cloudflared'
          : tr(
              'Install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)',
              '安装 cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)',
            );
    const warnIcon = legacyConsole ? '[!]' : '⚠️';
    console.log(
      tr(
        `  ${warnIcon} Tip      : cloudflared not found — fell back to free Pinggy (60-min limit / stricter firewalls)`,
        `  ${warnIcon} 体验提示 : 未检测到 cloudflared，当前已自动回退到 Pinggy 免费兜底（60 分钟限时/易受办公网限流）`,
      ),
    );
    console.log(
      tr(
        `             Install cloudflared for free, unlimited, more stable tunnels: ${installCmd}`,
        `             强烈建议安装 cloudflared（装完自动优先走 Cloudflare，免费且更稳）：${installCmd}`,
      ),
    );
  }
  console.log('--------------------------------------------------------------');
  console.log(tr('  Detected local agent adapters:', '  已检测的本机 Agent 适配器:'));
  for (const p of hub.getProviderStatuses()) {
    const icon = legacyConsole
      ? p.available
        ? p.connected
          ? '[OK]'
          : '[..]'
        : '[--]'
      : p.available
        ? p.connected
          ? '✅'
          : '🟡'
        : '⚪';
    const detail = p.available
      ? `${p.version || tr('installed', '已安装')}${p.reason ? ` (${p.reason})` : ''}`
      : p.reason || tr('not installed', '未安装');
    console.log(`   ${icon} ${p.displayName.padEnd(13)} ${detail}`);
  }
  console.log('--------------------------------------------------------------');
  if (cli.daemonChild) return;
  console.log(
    legacyConsole
      ? tr(
          '  [*] Scan the QR code below with your phone camera to connect:',
          '  [*] 用手机相机扫描下方二维码，即可一键连接并操控本机 Agent：',
        )
      : tr(
          '  📱 Scan the QR code below with your phone camera to connect:',
          '  📱 用手机相机扫描下方二维码，即可一键连接并操控本机 Agent：',
        ),
  );
  console.log(
    legacyConsole
      ? tr(
          '  [!] Never share this QR code or token (grants local execution access)',
          '  [!] 请勿将二维码或令牌分享给他人（令牌具有本机执行权限）',
        )
      : tr(
          '  🔒 Never share this QR code or token (grants local execution access)',
          '  🔒 请勿将二维码或令牌分享给他人（令牌具有本机执行权限）',
        ),
  );
  if (legacyConsole) {
    console.log(
      tr(
        '  [i] If the QR wraps in a narrow window, open the "HD QR" link above in your browser\n',
        '  [i] 如终端窗口过窄导致换行，请在浏览器打开上方「高清扫码」链接\n',
      ),
    );
  } else {
    console.log('');
  }

  // Legacy Windows conhost (cmd.exe) uses SimSun/GBK fonts where Unicode half-blocks break QR codes;
  // use pure ANSI background-colored spaces ({ small: false }) there for crisp scannable output.
  qrcodeTerminal.generate(server.pairUrl, { small: !legacyConsole });

  console.log(
    tr(
      '\n  Keep this window open. Press Ctrl+C to stop.\n',
      '\n  保持此窗口运行。按 Ctrl+C 停止服务。\n',
    ),
  );
}

main().catch((err) => {
  console.error(tr('[deskpilot] Startup failed:', '[deskpilot] 启动失败:'), err);
  process.exit(1);
});
