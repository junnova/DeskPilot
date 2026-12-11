import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { getBridgeLocale, tr } from './i18n.js';
import {
  getNamedTunnelConfigPath,
  loadNamedTunnelConfig,
  resolveCloudflaredBinary,
  type NamedTunnelConfig,
} from './tunnel.js';
import type { ResolvedCli } from './utils/cliSpawn.js';

export interface SetupTunnelArgs {
  hostname?: string;
  name?: string;
  show: boolean;
  clear: boolean;
  help: boolean;
}

interface CloudflaredTunnelListItem {
  id: string;
  name: string;
  deleted_at?: string | null;
}

export function normalizeTunnelHostname(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
  return cleaned;
}

export function isValidTunnelHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}

export function suggestTunnelName(hostname: string): string {
  const firstLabel = hostname.split('.')[0] || 'node';
  const safe = firstLabel
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return safe ? `deskpilot-${safe}` : 'deskpilot';
}

export function parseSetupTunnelArgs(argv: string[]): SetupTunnelArgs {
  const args: SetupTunnelArgs = {
    show: false,
    clear: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      args.help = true;
    } else if (arg === '--show' || arg === '--status') {
      args.show = true;
    } else if (arg === '--clear' || arg === '--reset') {
      args.clear = true;
    } else if ((arg === '--hostname' || arg === '--domain') && argv[i + 1]) {
      args.hostname = argv[++i];
    } else if ((arg === '--name' || arg === '--tunnel-name') && argv[i + 1]) {
      args.name = argv[++i];
    } else if (!arg.startsWith('-') && !args.hostname) {
      args.hostname = arg;
    }
  }
  return args;
}

function printSetupHelp(): void {
  if (getBridgeLocale() === 'zh') {
    console.log(`
DeskPilot — Cloudflare 固定域名隧道一键配置向导

用法:
  deskpilot setup-tunnel [选项]
  deskpilot setup-tunnel <子域名> [--name <隧道名>]

示例:
  deskpilot setup-tunnel                                 # 交互式向导
  deskpilot setup-tunnel home.example.com                # 直接为第二台电脑绑定子域名
  deskpilot setup-tunnel work.example.com --name dp-work # 指定自定义隧道名称
  deskpilot setup-tunnel --show                          # 查看当前本机已绑定的固定域名配置
  deskpilot setup-tunnel --clear                         # 清除本机固定域名绑定（恢复公共隧道）

说明:
  - 同一主域名（如 example.com）下可免费绑定任意多个子域名，每台电脑建议各自使用独立子域名与隧道名。
  - 配置完成后，直接运行 deskpilot --tunnel 即可自动使用固定 HTTPS 域名。
`);
    return;
  }

  console.log(`
DeskPilot — Cloudflare Named Tunnel Setup Wizard

Usage:
  deskpilot setup-tunnel [options]
  deskpilot setup-tunnel <hostname> [--name <tunnel-name>]

Examples:
  deskpilot setup-tunnel                                 # Interactive setup wizard
  deskpilot setup-tunnel home.example.com                # Bind a subdomain for this machine
  deskpilot setup-tunnel work.example.com --name dp-work # Use a custom tunnel name
  deskpilot setup-tunnel --show                          # Show current custom domain config
  deskpilot setup-tunnel --clear                         # Remove custom domain binding

Notes:
  - You can bind unlimited subdomains under one Cloudflare DNS zone (e.g. work.example.com, home.example.com).
  - Once configured, running \`deskpilot --tunnel\` automatically uses your permanent HTTPS domain.
`);
}

function runCloudflaredSync(
  bin: ResolvedCli,
  args: string[],
  inheritStdio = false,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(bin.command, [...bin.argsPrefix, ...args], {
    encoding: 'utf8',
    stdio: inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    windowsHide: !inheritStdio,
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
  };
}

function listExistingCloudflaredTunnels(bin: ResolvedCli): CloudflaredTunnelListItem[] {
  const res = runCloudflaredSync(bin, ['tunnel', 'list', '--output', 'json']);
  if (res.status !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CloudflaredTunnelListItem =>
        Boolean(item) &&
        typeof (item as CloudflaredTunnelListItem).id === 'string' &&
        typeof (item as CloudflaredTunnelListItem).name === 'string' &&
        !(item as CloudflaredTunnelListItem).deleted_at,
    );
  } catch {
    return [];
  }
}

export function saveNamedTunnelConfig(config: NamedTunnelConfig): string {
  const cfgPath = getNamedTunnelConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return cfgPath;
}

function printCloudflaredInstallHint(): void {
  console.error(
    tr(
      '\ncloudflared not found. Please install it and re-run `deskpilot setup-tunnel`:',
      '\n未检测到 cloudflared，请先安装后重新运行 deskpilot setup-tunnel：',
    ),
  );
  if (process.platform === 'win32') {
    console.error('  Windows : winget install --id Cloudflare.cloudflared');
  } else if (process.platform === 'darwin') {
    console.error('  macOS   : brew install cloudflared');
  } else {
    console.error('  Linux   : https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
  }
  console.error('');
}

export async function runSetupTunnelCommand(argv: string[]): Promise<void> {
  const args = parseSetupTunnelArgs(argv);
  if (args.help) {
    printSetupHelp();
    return;
  }

  const cfgPath = getNamedTunnelConfigPath();
  if (args.show) {
    const existing = loadNamedTunnelConfig();
    if (!existing) {
      console.log(
        tr(
          '\nNo Cloudflare named domain tunnel is configured on this machine.',
          '\n当前本机尚未配置 Cloudflare 固定域名隧道。',
        ),
      );
      console.log(
        tr(
          'Run `deskpilot setup-tunnel` to bind your custom domain.\n',
          '运行 deskpilot setup-tunnel 即可一键绑定自有域名。\n',
        ),
      );
      return;
    }
    console.log(
      tr(
        '\nCurrent Cloudflare named tunnel configuration:',
        '\n当前本机 Cloudflare 固定域名隧道配置：',
      ),
    );
    console.log(`  ${tr('Public URL ', '固定地址 ')}: https://${existing.hostname}`);
    console.log(`  ${tr('Tunnel Name', '隧道名称 ')}: ${existing.tunnelName}`);
    console.log(`  ${tr('Tunnel ID  ', '隧道 ID  ')}: ${existing.tunnelId}`);
    console.log(`  ${tr('Config File', '配置文件 ')}: ${cfgPath}\n`);
    return;
  }

  if (args.clear) {
    if (fs.existsSync(cfgPath)) {
      fs.unlinkSync(cfgPath);
      console.log(
        tr(
          `\nCleared custom domain binding (${cfgPath}). Future \`deskpilot --tunnel\` runs will use public tunnels.\n`,
          `\n已清除固定域名绑定配置（${cfgPath}）。下次 deskpilot --tunnel 将使用公共隧道。\n`,
        ),
      );
    } else {
      console.log(
        tr(
          '\nNo custom domain binding found on this machine.\n',
          '\n当前本机没有固定域名绑定配置，无需清除。\n',
        ),
      );
    }
    return;
  }

  const cfBin = resolveCloudflaredBinary();
  if (!cfBin) {
    printCloudflaredInstallHint();
    process.exit(1);
  }

  console.log('\n==============================================================');
  console.log(
    tr(
      '  DeskPilot · Cloudflare Named Domain Tunnel Setup',
      '  DeskPilot · Cloudflare 固定域名隧道一键配置',
    ),
  );
  console.log('==============================================================\n');

  const cloudflaredDir = path.join(os.homedir(), '.cloudflared');
  const certPath = path.join(cloudflaredDir, 'cert.pem');
  if (!fs.existsSync(certPath)) {
    console.log(
      tr(
        'Step 1/4: Cloudflare account not authorized yet. Opening browser to log in...',
        '步骤 1/4：检测到尚未授权 Cloudflare 账号，正在打开浏览器登录...',
      ),
    );
    console.log(
      tr(
        'Select your domain in the browser and click "Authorize".\n',
        '请在浏览器中选择你的域名并点击「Authorize」。\n',
      ),
    );
    const loginRes = runCloudflaredSync(cfBin, ['tunnel', 'login'], true);
    if (loginRes.status !== 0 || !fs.existsSync(certPath)) {
      console.error(
        tr(
          '\nCloudflare authorization did not complete. Please retry `deskpilot setup-tunnel`.',
          '\nCloudflare 授权未完成，请重试 deskpilot setup-tunnel。',
        ),
      );
      process.exit(1);
    }
    console.log(tr('\n✅ Cloudflare authorization complete.\n', '\n✅ Cloudflare 授权已完成。\n'));
  } else {
    console.log(
      tr(
        '✅ Step 1/4: Existing Cloudflare authorization certificate detected.\n',
        '✅ 步骤 1/4：已检测到本机 Cloudflare 授权证书。\n',
      ),
    );
  }

  let rawHostname = args.hostname || '';
  let rawTunnelName = args.name || '';

  const rl =
    !rawHostname || !rawTunnelName
      ? readline.createInterface({ input: process.stdin, output: process.stdout })
      : null;

  try {
    if (!rawHostname) {
      const existing = loadNamedTunnelConfig();
      const hint = existing
        ? tr(` (currently bound: ${existing.hostname})`, `（当前已绑定：${existing.hostname}）`)
        : '';
      rawHostname = await rl!.question(
        tr(
          `Step 2/4: Enter the subdomain to bind to this machine${hint} (e.g. home.example.com): `,
          `步骤 2/4：请输入要绑定到本机的子域名${hint}（例如 home.example.com）: `,
        ),
      );
    }

    const hostname = normalizeTunnelHostname(rawHostname);
    if (!isValidTunnelHostname(hostname)) {
      console.error(
        tr(
          `\n❌ Invalid hostname "${rawHostname}". Please enter a full subdomain (e.g. home.example.com).`,
          `\n❌ 无效的域名 "${rawHostname}"，请输入完整子域名（如 home.example.com）。`,
        ),
      );
      process.exit(1);
    }

    const defaultName = suggestTunnelName(hostname);
    if (!rawTunnelName) {
      if (args.hostname) {
        // Non-interactive mode with positional/flag hostname uses smart default name
        rawTunnelName = defaultName;
      } else {
        const answer = await rl!.question(
          tr(
            `Step 3/4: Enter tunnel name for this machine (press Enter for "${defaultName}"): `,
            `步骤 3/4：请输入本机隧道名称（直接回车默认 ${defaultName}）: `,
          ),
        );
        rawTunnelName = answer.trim() || defaultName;
      }
    }

    const tunnelName = rawTunnelName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!tunnelName) {
      console.error(tr('\n❌ Tunnel name cannot be empty.', '\n❌ 隧道名称不能为空。'));
      process.exit(1);
    }

    console.log(
      tr(
        `\nChecking/creating tunnel "${tunnelName}"...`,
        `\n正在检查/创建隧道 "${tunnelName}"...`,
      ),
    );
    const existingTunnels = listExistingCloudflaredTunnels(cfBin);
    const matched = existingTunnels.find((t) => t.name === tunnelName);

    let tunnelId: string;
    let credentialsFile: string;

    if (matched) {
      const localCreds = path.join(cloudflaredDir, `${matched.id}.json`);
      if (!fs.existsSync(localCreds)) {
        console.error(
          tr(
            `\n❌ A tunnel named "${tunnelName}" (ID: ${matched.id}) already exists in your Cloudflare account, but its credentials file is missing on this machine.`,
            `\n❌ Cloudflare 账号中已存在名为 "${tunnelName}" 的隧道（ID: ${matched.id}），但本机缺少凭证文件。`,
          ),
        );
        console.error(
          tr(
            'This usually means the tunnel is used by another machine. Please choose a different subdomain and tunnel name (e.g. home.example.com + deskpilot-home).\n',
            '这通常意味着该隧道已在你的另一台电脑上使用。为避免两台电脑互相抢占流量，请换一个新的子域名和隧道名称（例如 home.example.com + deskpilot-home）。\n',
          ),
        );
        process.exit(1);
      }
      tunnelId = matched.id;
      credentialsFile = localCreds;
      console.log(
        tr(
          `✅ Reusing existing local tunnel: ${tunnelName} (${tunnelId})`,
          `✅ 复用本机已有隧道：${tunnelName} (${tunnelId})`,
        ),
      );
    } else {
      const createRes = runCloudflaredSync(cfBin, ['tunnel', 'create', tunnelName]);
      if (createRes.status !== 0) {
        console.error(
          tr(
            `\n❌ Failed to create tunnel:\n${createRes.stderr || createRes.stdout}`,
            `\n❌ 创建隧道失败：\n${createRes.stderr || createRes.stdout}`,
          ),
        );
        process.exit(1);
      }
      const combined = `${createRes.stdout}\n${createRes.stderr}`;
      const idMatch = combined.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      if (!idMatch) {
        const refreshed = listExistingCloudflaredTunnels(cfBin).find((t) => t.name === tunnelName);
        if (!refreshed) {
          console.error(
            tr(
              `\n❌ Could not parse newly created tunnel ID:\n${combined}`,
              `\n❌ 无法解析新建隧道 ID：\n${combined}`,
            ),
          );
          process.exit(1);
        }
        tunnelId = refreshed.id;
      } else {
        tunnelId = idMatch[0];
      }
      credentialsFile = path.join(cloudflaredDir, `${tunnelId}.json`);
      if (!fs.existsSync(credentialsFile)) {
        console.error(
          tr(
            `\n❌ Generated tunnel credentials file not found: ${credentialsFile}`,
            `\n❌ 未找到生成的隧道凭证文件：${credentialsFile}`,
          ),
        );
        process.exit(1);
      }
      console.log(
        tr(
          `✅ Created new tunnel: ${tunnelName} (${tunnelId})`,
          `✅ 已创建新隧道：${tunnelName} (${tunnelId})`,
        ),
      );
    }

    console.log(
      tr(
        `\nStep 4/4: Binding DNS CNAME record -> ${hostname}...`,
        `\n步骤 4/4：正在绑定 DNS CNAME 记录 -> ${hostname}...`,
      ),
    );
    let routeRes = runCloudflaredSync(cfBin, [
      'tunnel',
      'route',
      'dns',
      '--overwrite-dns',
      tunnelId,
      hostname,
    ]);
    if (routeRes.status !== 0 && /flag provided but not defined|unknown flag/i.test(routeRes.stderr)) {
      routeRes = runCloudflaredSync(cfBin, ['tunnel', 'route', 'dns', tunnelId, hostname]);
    }
    if (routeRes.status !== 0) {
      const errOut = `${routeRes.stderr}\n${routeRes.stdout}`.trim();
      if (!/already exists/i.test(errOut)) {
        console.error(
          tr(
            `\n❌ Failed to bind DNS:\n${errOut}`,
            `\n❌ 绑定 DNS 失败：\n${errOut}`,
          ),
        );
        process.exit(1);
      }
      console.log(
        tr(
          `ℹ️  DNS record ${hostname} already exists; keeping existing route.`,
          `ℹ️  DNS 记录 ${hostname} 已存在，将保留现有路由。`,
        ),
      );
    } else {
      console.log(
        tr(
          `✅ DNS bound successfully: https://${hostname}`,
          `✅ DNS 绑定成功：https://${hostname}`,
        ),
      );
    }

    const savedPath = saveNamedTunnelConfig({
      tunnelId,
      tunnelName,
      hostname,
      credentialsFile,
    });

    console.log('\n==============================================================');
    console.log(
      tr(
        '  🎉 Cloudflare Named Domain Tunnel Ready!',
        '  🎉 Cloudflare 固定域名隧道配置完成！',
      ),
    );
    console.log('==============================================================');
    console.log(`  ${tr('Public URL ', '固定地址 ')}: https://${hostname}`);
    console.log(`  ${tr('Tunnel Name', '隧道名称 ')}: ${tunnelName}`);
    console.log(`  ${tr('Config File', '配置文件 ')}: ${savedPath}`);
    console.log(
      tr(
        '\n  Run the command below anytime to start with your permanent HTTPS domain:',
        '\n  接下来直接运行即可启用永久 HTTPS 固定域名：',
      ),
    );
    console.log('    deskpilot --tunnel\n');
  } finally {
    rl?.close();
  }
}
