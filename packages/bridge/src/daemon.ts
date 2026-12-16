import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfigDir, loadOrCreateConfig } from './config.js';
import { getBridgeLocale, tr } from './i18n.js';
import { requestDaemonStop } from './daemonControl.js';
import { loadNamedTunnelConfig } from './tunnel.js';

export type DaemonAction =
  | 'start'
  | 'stop'
  | 'restart'
  | 'status'
  | 'pair'
  | 'logs'
  | 'install'
  | 'uninstall'
  | 'help';

export interface DaemonSavedConfig {
  args: string[];
  cwd: string;
  updatedAt: string;
}

export interface DaemonPidInfo {
  instance?: string;
  pid: number;
  port: number;
  startedAt: string;
  args: string[];
  logFile: string;
}

const WINDOWS_TASK_NAME = 'DeskPilotBridge';
const MACOS_PLIST_LABEL = 'dev.deskpilot.bridge';
const LINUX_SERVICE_NAME = 'deskpilot.service';

export function getDaemonConfigPath(): string {
  return path.join(getConfigDir(), 'daemon.json');
}

export function getDaemonPidPath(): string {
  return path.join(getConfigDir(), 'daemon.pid');
}

export function getDaemonLogPath(): string {
  return path.join(getConfigDir(), 'logs', 'bridge.log');
}

export function getDaemonCliEntryPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, 'cli.js');
}

export function parseDaemonArgs(argv: string[]): {
  action: DaemonAction;
  bridgeArgs: string[];
  lines: number;
} {
  const first = (argv[0] || 'status').toLowerCase();
  const validActions = new Set<DaemonAction>([
    'start',
    'stop',
    'restart',
    'status',
    'pair',
    'logs',
    'install',
    'uninstall',
    'help',
  ]);
  if (first === '-h' || first === '--help') {
    return { action: 'help', bridgeArgs: [], lines: 60 };
  }
  const action: DaemonAction = validActions.has(first as DaemonAction)
    ? (first as DaemonAction)
    : 'help';
  const rest = argv.slice(1);
  let lines = 60;
  const bridgeArgs: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if ((arg === '--lines' || arg === '-n') && rest[i + 1]) {
      const n = Number.parseInt(rest[++i], 10);
      if (Number.isFinite(n) && n > 0) lines = Math.min(n, 500);
    } else if (arg === '-h' || arg === '--help') {
      return { action: 'help', bridgeArgs: [], lines };
    } else {
      bridgeArgs.push(arg);
    }
  }

  return { action, bridgeArgs, lines };
}

export function extractPortFromArgs(args: string[], fallbackPort = 3890): number {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const p = Number(args[i + 1]);
      if (Number.isFinite(p) && p > 0 && p < 65536) return p;
    }
  }
  return fallbackPort;
}

export function loadDaemonConfig(): DaemonSavedConfig | null {
  const cfgPath = getDaemonConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<DaemonSavedConfig>;
    if (!Array.isArray(parsed.args)) return null;
    return {
      args: parsed.args.filter((a): a is string => typeof a === 'string'),
      cwd: typeof parsed.cwd === 'string' && parsed.cwd ? parsed.cwd : os.homedir(),
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveDaemonConfig(args: string[], cwd: string): DaemonSavedConfig {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  const data: DaemonSavedConfig = {
    args: splitDaemonArgs(args).args,
    cwd,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(getDaemonConfigPath(), JSON.stringify(data, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return data;
}

export function readPidInfo(): DaemonPidInfo | null {
  const pidPath = getDaemonPidPath();
  if (!fs.existsSync(pidPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as Partial<DaemonPidInfo>;
    if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
    return {
      pid: parsed.pid,
      instance: typeof parsed.instance === 'string' ? parsed.instance : undefined,
      port: typeof parsed.port === 'number' ? parsed.port : 3890,
      startedAt: parsed.startedAt || '',
      args: Array.isArray(parsed.args) ? parsed.args : [],
      logFile: parsed.logFile || getDaemonLogPath(),
    };
  } catch {
    return null;
  }
}

export function writeCurrentDaemonPid(port: number, args: string[], instance: string): void {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  const pidInfo: DaemonPidInfo = {
    pid: process.pid,
    instance,
    port,
    startedAt: new Date().toISOString(),
    args: splitDaemonArgs(args).args,
    logFile: getDaemonLogPath(),
  };
  fs.writeFileSync(getDaemonPidPath(), JSON.stringify(pidInfo, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function clearCurrentDaemonPidIfSelf(instance: string): void {
  const existing = readPidInfo();
  if (existing && existing.pid === process.pid && existing.instance === instance) {
    try {
      fs.unlinkSync(getDaemonPidPath());
    } catch {
      // ignore
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM' || code === 'EACCES') return true;
    throw err;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function quoteCmdArg(value: string): string {
  if (!value) return '""';
  if (/[\s"&|<>^]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function quoteSystemdArg(value: string): string {
  if (/[\s"\\]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function generateMacOsLaunchAgentPlist(options: {
  nodePath: string;
  cliPath: string;
  args: string[];
  cwd: string;
  logFile: string;
  envPath?: string;
}): string {
  const programArgs = [options.nodePath, options.cliPath, ...options.args]
    .map((a) => `    <string>${escapeXml(a)}</string>`)
    .join('\n');
  const envPath = options.envPath || process.env.PATH || '/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(options.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.logFile)}</string>
</dict>
</plist>
`;
}

export function generateLinuxSystemdService(options: {
  nodePath: string;
  cliPath: string;
  args: string[];
  cwd: string;
  logFile: string;
  envPath?: string;
}): string {
  const execStart = [options.nodePath, options.cliPath, ...options.args]
    .map(quoteSystemdArg)
    .join(' ');
  const envPath = options.envPath || process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  return `[Unit]
Description=DeskPilot Local AI Agent Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${options.cwd}
Environment="PATH=${envPath.replace(/"/g, '\\"')}"
ExecStart=${execStart}
Restart=always
RestartSec=5
StandardOutput=append:${options.logFile}
StandardError=append:${options.logFile}

[Install]
WantedBy=default.target
`;
}

export function generateWindowsLauncherScripts(options: {
  nodePath: string;
  cliPath: string;
  args: string[];
  cwd: string;
  logFile: string;
  cmdPath: string;
}): { cmdContent: string; vbsContent: string } {
  const argLine = [quoteCmdArg(options.nodePath), quoteCmdArg(options.cliPath), ...options.args.map(quoteCmdArg)].join(' ');
  const cmdContent = [
    '@echo off',
    `cd /d ${quoteCmdArg(options.cwd)}`,
    `${argLine} >> ${quoteCmdArg(options.logFile)} 2>&1`,
    '',
  ].join('\r\n');

  const vbsCmd = options.cmdPath.replace(/"/g, '""');
  const vbsContent = [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${vbsCmd}""", 0, False`,
    '',
  ].join('\r\n');

  return { cmdContent, vbsContent };
}

async function queryBridgeInfo(port: number, token: string): Promise<{
  ok: boolean;
  hostName?: string;
  pairUrl?: string;
  networkMode?: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/pair-info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false };
    const json = (await res.json()) as {
      hostName?: string;
      pairUrl?: string;
      networkMode?: string;
    };
    return { ok: true, ...json };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// Tokens live in the private bridge config, never in saved argv, startup scripts or logs.
export function splitDaemonArgs(input: string[]) {
  const args: string[] = [];
  let token: string | undefined;
  let resetToken = false;
  for (let i = 0; i < input.length; i++) {
    const arg = input[i];
    if (arg === '--token' || arg.startsWith('--token=')) {
      token = arg === '--token' ? input[++i] : arg.slice('--token='.length);
      if (!token?.trim()) throw new Error(tr('Missing token', '缺少访问令牌'));
    } else if (arg === '--reset-token') {
      resetToken = true;
    } else {
      args.push(arg);
    }
  }
  return { args, token, resetToken };
}

function prepareDaemon(passedArgs: string[]) {
  const options = resolveEffectiveArgs(passedArgs);
  const { args, token, resetToken } = splitDaemonArgs(options.args);
  if (token || resetToken) {
    const active = readPidInfo();
    if (active && isProcessAlive(active.pid)) {
      throw new Error(tr('Stop the daemon before changing its token.', '请先停止后台服务再修改令牌。'));
    }
  }
  const config = loadOrCreateConfig({ token, resetToken });
  saveDaemonConfig(args, options.cwd);
  const logFile = getDaemonLogPath();
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(logFile, 'a', 0o600));
  if (process.platform !== 'win32') fs.chmodSync(logFile, 0o600);
  return { args, cwd: options.cwd, config, logFile };
}

function resolveEffectiveArgs(passedArgs: string[]): { args: string[]; cwd: string } {
  const saved = loadDaemonConfig();
  if (passedArgs.length > 0) {
    return { args: passedArgs, cwd: process.cwd() };
  }
  if (saved) {
    return { args: saved.args, cwd: saved.cwd };
  }
  // If the user configured a permanent Cloudflare tunnel, default daemon mode to --tunnel
  const defaultArgs = loadNamedTunnelConfig() ? ['--tunnel'] : [];
  return { args: defaultArgs, cwd: process.cwd() };
}

async function startBackgroundDaemon(passedArgs: string[]): Promise<void> {
  const existing = readPidInfo();
  if (existing && isProcessAlive(existing.pid)) {
    console.log(
      tr(
        `DeskPilot background service is already running (PID=${existing.pid}, port=${existing.port})`,
        `DeskPilot 后台服务已在运行中 (PID=${existing.pid}, 端口=${existing.port})`,
      ),
    );
    console.log(tr('  To pair: deskpilot daemon pair', '  配对请运行 deskpilot daemon pair'));
    console.log(`  ${tr('Log file', '日志文件')}: ${existing.logFile}`);
    return;
  }

  const { args, cwd, config: cfg, logFile } = prepareDaemon(passedArgs);
  const port = extractPortFromArgs(args, cfg.port);
  const logFd = fs.openSync(logFile, 'a', 0o600);
  const cliPath = getDaemonCliEntryPath();
  const child = spawn(process.execPath, [cliPath, '--daemon-child', ...args], {
    cwd,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);

  if (!child.pid) {
    throw new Error(tr('Failed to start DeskPilot background process', '无法拉起 DeskPilot 后台进程'));
  }

  // The child publishes its own instance ID once its stop listener is ready.
  child.unref();

  console.log(
    tr(
      `Starting DeskPilot Bridge in background (PID=${child.pid})...`,
      `正在后台启动 DeskPilot Bridge (PID=${child.pid})...`,
    ),
  );
  const waitTunnel = args.includes('--tunnel') || args.includes('--expose');
  const deadline = Date.now() + (waitTunnel ? 25_000 : 10_000);
  let lastInfo: { ok: boolean; hostName?: string; pairUrl?: string; networkMode?: string } = {
    ok: false,
  };

  while (Date.now() < deadline) {
    if (!isProcessAlive(child.pid)) {
      console.error(
        tr(
          '❌ DeskPilot background process exited early. Check logs with: deskpilot daemon logs',
          '❌ DeskPilot 后台进程已提前退出，请查看日志：deskpilot daemon logs',
        ),
      );
      process.exitCode = 1;
      return;
    }
    const info = await queryBridgeInfo(port, cfg.token);
    if (info.ok) {
      lastInfo = info;
      const tunnelReady = !waitTunnel || Boolean(info.networkMode?.startsWith('tunnel:'));
      if (tunnelReady) break;
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  if (lastInfo.ok) {
    console.log(
      tr(
        `✅ DeskPilot is running in the background (PID=${child.pid})`,
        `✅ DeskPilot 已在后台就绪 (PID=${child.pid})`,
      ),
    );
    console.log(`  ${tr('Network ', '网络模式')}: ${lastInfo.networkMode || 'LAN'}`);
    console.log(`  ${tr('Log file', '日志文件')}: ${logFile}`);
    console.log(
      tr(
        '  Commands: deskpilot daemon pair | status | logs | stop',
        '  常用命令: deskpilot daemon pair | status | logs | stop',
      ),
    );
  } else {
    console.log(
      tr(
        `🟡 Background process started (PID=${child.pid}); tunnel or adapters are still initializing.`,
        `🟡 后台进程已启动 (PID=${child.pid})，隧道或适配器仍在初始化中。`,
      ),
    );
    console.log(
      tr(
        '  Run `deskpilot daemon status` or `deskpilot daemon logs` shortly to check.',
        '  可稍后运行 deskpilot daemon status 或 deskpilot daemon logs 查看状态。',
      ),
    );
  }
}

async function stopBackgroundDaemon(): Promise<boolean> {
  const existing = readPidInfo();
  if (!existing) {
    console.log(
      tr(
        'DeskPilot background service is not running (no PID file found).',
        'DeskPilot 后台服务当前未运行（未找到 PID 文件）。',
      ),
    );
    return false;
  }

  if (!isProcessAlive(existing.pid)) {
    try {
      fs.unlinkSync(getDaemonPidPath());
    } catch {
      // ignore
    }
    console.log(
      tr(
        `Removed stale PID=${existing.pid} (process no longer exists).`,
        `检测到残留 PID=${existing.pid}（进程已不存在），已清理状态文件。`,
      ),
    );
    return false;
  }

  await requestDaemonStop(existing.instance || '', () =>
    !isProcessAlive(existing.pid) && readPidInfo()?.instance !== existing.instance,
  );
  // Only the owner clears its PID file. Never delete a replacement daemon's file.
  console.log(
    tr(
      `✅ Stopped DeskPilot background service (PID=${existing.pid})`,
      `✅ 已停止 DeskPilot 后台服务 (PID=${existing.pid})`,
    ),
  );
  return true;
}

function isAutostartInstalled(): boolean {
  if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/Query', '/TN', WINDOWS_TASK_NAME], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    return fs.existsSync(
      path.join(os.homedir(), 'Library', 'LaunchAgents', `${MACOS_PLIST_LABEL}.plist`),
    );
  }
  return fs.existsSync(
    path.join(os.homedir(), '.config', 'systemd', 'user', LINUX_SERVICE_NAME),
  );
}

async function installAutostart(passedArgs: string[]): Promise<void> {
  const { args, cwd, logFile } = prepareDaemon(passedArgs);
  const cliPath = getDaemonCliEntryPath();

  if (process.platform === 'win32') {
    const cmdPath = path.join(getConfigDir(), 'daemon-launch.cmd');
    const vbsPath = path.join(getConfigDir(), 'daemon-launch.vbs');
    const { cmdContent, vbsContent } = generateWindowsLauncherScripts({
      nodePath: process.execPath,
      cliPath,
      args: ['--daemon-child', ...args],
      cwd,
      logFile,
      cmdPath,
    });
    fs.writeFileSync(cmdPath, cmdContent, 'utf8');
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');
    execFileSync(
      'schtasks',
      [
        '/Create',
        '/F',
        '/SC',
        'ONLOGON',
        '/TN',
        WINDOWS_TASK_NAME,
        '/TR',
        `wscript.exe "${vbsPath}"`,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    console.log(
      tr(
        `✅ Registered Windows login autostart task (${WINDOWS_TASK_NAME}, silent)`,
        `✅ 已注册 Windows 登录自动启动任务 (${WINDOWS_TASK_NAME}，静默无窗口)`,
      ),
    );
    console.log(
      `  ${tr('Args    ', '启动参数')}: ${args.length > 0 ? args.join(' ') : tr('(default LAN mode)', '(默认局域网模式)')}`,
    );
    await startBackgroundDaemon(args);
    return;
  }

  if (process.platform === 'darwin') {
    const agentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const plistPath = path.join(agentsDir, `${MACOS_PLIST_LABEL}.plist`);
    fs.writeFileSync(
      plistPath,
      generateMacOsLaunchAgentPlist({
        nodePath: process.execPath,
        cliPath,
        args: ['--daemon-child', ...args],
        cwd,
        logFile,
      }),
      'utf8',
    );
    try {
      execFileSync('launchctl', ['unload', plistPath], { stdio: 'ignore' });
    } catch {
      // ignore if not loaded yet
    }
    execFileSync('launchctl', ['load', '-w', plistPath], { stdio: 'pipe' });
    console.log(
      tr(
        `✅ Installed and started macOS LaunchAgent (${plistPath})`,
        `✅ 已安装并启动 macOS LaunchAgent (${plistPath})`,
      ),
    );
    console.log(
      `  ${tr('Args    ', '启动参数')}: ${args.length > 0 ? args.join(' ') : tr('(default LAN mode)', '(默认局域网模式)')}`,
    );
    console.log(`  ${tr('Log file', '日志文件')}: ${logFile}`);
    return;
  }

  const systemdDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(systemdDir, { recursive: true });
  const servicePath = path.join(systemdDir, LINUX_SERVICE_NAME);
  fs.writeFileSync(
    servicePath,
    generateLinuxSystemdService({
      nodePath: process.execPath,
      cliPath,
      args: ['--daemon-child', ...args],
      cwd,
      logFile,
    }),
    'utf8',
  );
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
  execFileSync('systemctl', ['--user', 'enable', '--now', LINUX_SERVICE_NAME], { stdio: 'pipe' });
  console.log(
    tr(
      `✅ Installed and started Linux systemd user service (${servicePath})`,
      `✅ 已安装并启动 Linux systemd 用户服务 (${servicePath})`,
    ),
  );
  console.log(`  ${tr('Log file', '日志文件')}: ${logFile}`);
}

async function uninstallAutostart(): Promise<void> {
  if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME], {
        stdio: 'ignore',
        windowsHide: true,
      });
      console.log(
        tr(
          `✅ Removed Windows autostart task (${WINDOWS_TASK_NAME})`,
          `✅ 已移除 Windows 开机自启任务 (${WINDOWS_TASK_NAME})`,
        ),
      );
    } catch {
      console.log(
        tr(
          'No installed Windows autostart task found.',
          '未检测到已安装的 Windows 开机自启任务。',
        ),
      );
    }
    await stopBackgroundDaemon();
    return;
  }

  if (process.platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${MACOS_PLIST_LABEL}.plist`);
    if (fs.existsSync(plistPath)) {
      try {
        execFileSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
      } catch {
        // ignore
      }
      fs.unlinkSync(plistPath);
      console.log(
        tr(
          `✅ Uninstalled macOS LaunchAgent (${plistPath})`,
          `✅ 已卸载 macOS LaunchAgent (${plistPath})`,
        ),
      );
    } else {
      console.log(tr('No installed macOS LaunchAgent found.', '未检测到已安装的 macOS LaunchAgent。'));
    }
    await stopBackgroundDaemon();
    return;
  }

  const servicePath = path.join(os.homedir(), '.config', 'systemd', 'user', LINUX_SERVICE_NAME);
  if (fs.existsSync(servicePath)) {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE_NAME], {
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
    fs.unlinkSync(servicePath);
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    console.log(
      tr(
        `✅ Uninstalled Linux systemd service (${servicePath})`,
        `✅ 已卸载 Linux systemd 服务 (${servicePath})`,
      ),
    );
  } else {
    console.log(tr('No installed systemd service found.', '未检测到已安装的 systemd 服务。'));
  }
  await stopBackgroundDaemon();
}

async function showDaemonStatus(): Promise<void> {
  const cfg = loadOrCreateConfig();
  const saved = loadDaemonConfig();
  const pidInfo = readPidInfo();
  const port = pidInfo?.port ?? (saved ? extractPortFromArgs(saved.args, cfg.port) : cfg.port);
  const pidAlive = Boolean(pidInfo && isProcessAlive(pidInfo.pid));
  const liveInfo = await queryBridgeInfo(port, cfg.token);
  const autostart = isAutostartInstalled();

  console.log(tr('DeskPilot Daemon Status:', 'DeskPilot 后台守护状态:'));
  console.log(
    `  ${tr('Status   ', '运行状态 ')} : ${
      liveInfo.ok
        ? tr('✅ Running', '✅ 运行中')
        : pidAlive
          ? tr('🟡 Starting', '🟡 启动中')
          : tr('⚪ Stopped', '⚪ 未运行')
    }`,
  );
  if (pidInfo && pidAlive) {
    console.log(`  ${tr('PID      ', '进程 PID ')} : ${pidInfo.pid}`);
    if (pidInfo.startedAt) {
      console.log(`  ${tr('Started  ', '启动时间 ')} : ${pidInfo.startedAt}`);
    }
  }
  console.log(
    `  ${tr('Autostart', '开机自启 ')} : ${autostart ? tr('Installed', '已安装') : tr('Not installed', '未安装')}`,
  );
  console.log(
    `  ${tr('Arguments', '配置参数 ')} : ${saved?.args?.length ? splitDaemonArgs(saved.args).args.join(' ') : tr('(default)', '(默认)')}`,
  );
  if (liveInfo.ok) {
    console.log(`  ${tr('Network  ', '网络模式 ')} : ${liveInfo.networkMode || 'LAN'}`);
  }
  console.log(`  ${tr('Log file ', '日志文件 ')} : ${getDaemonLogPath()}`);
}

// Also protect users viewing logs created by older releases.
export function redactDaemonLog(text: string): string {
  return text
    .replace(/([?&]token=)[^&\s]+/gi, '$1[redacted]')
    .replace(/((?:Token|访问令牌)[ \t]*[:：][ \t]*|--token[= \t]+).*/gi, '$1[redacted]')
    .split('\n')
    .filter((line) => !/[▀▄█]|\x1b\[(?:40|47)m/.test(line))
    .join('\n');
}

function showDaemonLogs(lines: number): void {
  const logFile = getDaemonLogPath();
  if (!fs.existsSync(logFile)) {
    console.log(tr(`Log file not found: ${logFile}`, `日志文件不存在：${logFile}`));
    return;
  }
  const content = fs.readFileSync(logFile, 'utf8');
  const allLines = content.replace(/\r\n/g, '\n').split('\n');
  const tail = redactDaemonLog(allLines.slice(-lines).join('\n'));
  console.log(tail);
}

function printDaemonHelp(): void {
  if (getBridgeLocale() === 'zh') {
    console.log(`
DeskPilot 后台守护与开机自启管理

用法:
  deskpilot daemon start [Bridge选项...]      # 在后台静默启动（如 deskpilot daemon start --tunnel）
  deskpilot daemon stop                       # 停止后台服务
  deskpilot daemon restart [Bridge选项...]    # 重启后台服务
  deskpilot daemon status                     # 查看后台运行状态
  deskpilot daemon pair                       # 仅在交互式终端显示含访问令牌的配对地址
  deskpilot daemon logs [--lines 80]          # 查看后台运行日志
  deskpilot daemon install [Bridge选项...]    # 注册登录开机自启并立即后台启动（Win/macOS/Linux）
  deskpilot daemon uninstall                  # 取消开机自启并停止后台服务

示例:
  deskpilot daemon install --tunnel
  deskpilot daemon start --tunnel --ssh-hosts dev-server
`);
    return;
  }

  console.log(`
DeskPilot Background Daemon & Autostart Manager

Usage:
  deskpilot daemon start [bridge options...]    # Start silently in the background (e.g. --tunnel)
  deskpilot daemon stop                         # Stop background service
  deskpilot daemon restart [bridge options...]  # Restart background service
  deskpilot daemon status                       # Show background service status
  deskpilot daemon pair                         # Reveal the pairing URL in an interactive terminal
  deskpilot daemon logs [--lines 80]            # View recent background logs
  deskpilot daemon install [bridge options...]  # Register login autostart & start now (Win/macOS/Linux)
  deskpilot daemon uninstall                    # Remove autostart & stop background service

Examples:
  deskpilot daemon install --tunnel
  deskpilot daemon start --tunnel --ssh-hosts dev-server
`);
}

export async function runDaemonCommand(argv: string[]): Promise<void> {
  const parsed = parseDaemonArgs(argv);
  switch (parsed.action) {
    case 'start':
      await startBackgroundDaemon(parsed.bridgeArgs);
      break;
    case 'stop':
      await stopBackgroundDaemon();
      break;
    case 'restart':
      await stopBackgroundDaemon();
      await startBackgroundDaemon(parsed.bridgeArgs);
      break;
    case 'status':
      await showDaemonStatus();
      break;
    case 'pair': {
      if (!process.stdout.isTTY) {
        throw new Error(tr('Pairing requires an interactive terminal.', '请在交互式终端查看配对地址。'));
      }
      const pidInfo = readPidInfo();
      const info = pidInfo && isProcessAlive(pidInfo.pid)
        ? await queryBridgeInfo(pidInfo.port, loadOrCreateConfig().token)
        : null;
      if (!info?.ok || !info.pairUrl) {
        throw new Error(tr('Cannot reach the daemon.', '无法连接到后台服务。'));
      }
      console.log(`  ${tr('Pair URL', '访问地址')}: ${info.pairUrl}`);
      break;
    }
    case 'logs':
      showDaemonLogs(parsed.lines);
      break;
    case 'install':
      await installAutostart(parsed.bridgeArgs);
      break;
    case 'uninstall':
      await uninstallAutostart();
      break;
    case 'help':
    default:
      printDaemonHelp();
      break;
  }
}
