# DeskPilot

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/junnova/DeskPilot/actions/workflows/ci.yml/badge.svg)](https://github.com/junnova/DeskPilot/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/deskpilot-cli?color=0ea5e9&label=npm)](https://www.npmjs.com/package/deskpilot-cli)
[![npm downloads](https://img.shields.io/npm/dm/deskpilot-cli?color=10b981&label=downloads)](https://www.npmjs.com/package/deskpilot-cli)
[![license](https://img.shields.io/github/license/junnova/DeskPilot?color=6366f1)](https://github.com/junnova/DeskPilot/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20.10-339933)](#1-prerequisites)

> **Control your AI coding agents from your phone — monitor, steer, and approve Antigravity, Codex, and Claude Code on your desktop & SSH servers.**  
> 100% local & self-hosted · Reuses your existing subscriptions (no API keys) · Zero-install mobile PWA via QR scan

<p align="center">
  <img src="https://raw.githubusercontent.com/junnova/DeskPilot/main/docs/screenshots/demo-en.gif" alt="DeskPilot mobile demo" width="340" />
  <br />
  <sub>Multi-Agent Sidebar · File Diff Approvals · Streaming Chat · Live Model/Effort Switching · Read-Only Git Review · Quick Prompts</sub>
</p>

> ⚡ **30-Second Zero-Setup Demo**: Try the full mobile experience without installing or signing into any agent CLI:
> ```bash
> npx deskpilot-cli --demo
> ```

## Highlights

- **Scan Once, Zero App Install**: Scan the terminal QR code to open the mobile-first PWA (installable to your home screen, auto English/Chinese UI). Tokens persist locally for instant reconnects.
- **Multi-Agent & SSH Hub**: Manage **Antigravity**, **Codex**, and **Claude Code** sessions across your local machine and SSH hosts in one feed — with status filters, pinning, interactive approvals, and **live mid-session switching for models, reasoning effort, and Claude permission modes**.
- **Visual Diffs & Git Review**: Approval cards and tool steps render color-coded unified diffs; tap the top-bar **Git Changes drawer** anytime for a read-only working tree review.
- **Images, Files & Mobile Ergonomics**: Upload screenshots or files from your phone (stored outside your repo so `git status` stays clean), preview Markdown/logs read-only, enjoy per-session drafts, ⚡ quick-prompt chips, and keyboard or cloud voice dictation.
- **Off-Screen Push Notifications** via **ntfy / Telegram / Bark / Feishu / Webhook** open the session in a paired browser. Other browsers get a temporary read-only preview.
- **Built for 24/7 Runs**: Tasks run on your computer (locking your phone never interrupts them). Public HTTPS tunnels auto-reconnect via a built-in watchdog, and `deskpilot daemon` handles background execution & login autostart.

## Why DeskPilot?

| Capability | DeskPilot | Mobile SSH Client (e.g. Termius) | Single-Agent Official Remote |
| :--- | :--- | :--- | :--- |
| **Multi-Agent & SSH Aggregation** | ✅ Antigravity + Codex + Claude Code + SSH hosts in one feed | ⚠️ Manual tmux / terminal juggling | ❌ Locked to one vendor |
| **Reuse Existing Subscriptions** | ✅ Uses your local CLI logins — zero extra API keys | ✅ Uses local logins | ✅ Uses that vendor's plan |
| **Mobile UX & Diff Approvals** | ✅ Mobile PWA, red/green Diff cards, read-only Git drawer | ❌ Tiny terminal, hard-to-read raw diffs | ⚠️ Varies by client |
| **Off-Screen Push Deep Links** | ✅ ntfy / Telegram / Bark / Feishu with one-tap session jump | ❌ Drops on lock screen, no alerts | ⚠️ Limited channels |
| **Privacy & Control** | ✅ 100% self-hosted, MIT open source, no central relay server | ✅ Direct connection | ❌ Cloud-relayed |

---

## Quick Start

### 1. Prerequisites

- **Node.js `>= 20.10`**
- **At least one Agent CLI installed and logged in** (DeskPilot reuses your local subscription — no API keys needed):

| Agent | Install & Verify | Notes |
| :--- | :--- | :--- |
| **Antigravity (`agy`)** | Install & log in via the [official docs](https://antigravity.google/docs/cli/reference), verify with `agy --version` | View desktop history live; sending from phone uses `agy` CLI |
| **Codex (`codex`)** | `npm install -g @openai/codex` then run `codex` to sign in | Two-way thread sync, command & file diff approvals |
| **Claude Code (`claude`)** | `npm install -g @anthropic-ai/claude-code` then run `claude` to sign in | Two-way local & SSH sync, per-tool Diff/command approvals, `AskUserQuestion`, permission mode switching |

### 2. Install & Run

**Step 1: Install `cloudflared` (strongly recommended for reliable 5G remote access)**

Free with no account required via Cloudflare Quick Tunnel (no session time limit and works well behind strict firewalls; if absent, DeskPilot falls back to Pinggy's 60-minute free tunnel):

```bash
# macOS
brew install cloudflared

# Windows (reopen terminal after installing)
winget install --id Cloudflare.cloudflared
```

**Step 2: Install and start DeskPilot**

```bash
npm install -g deskpilot-cli
deskpilot --tunnel
```

Scan the QR code printed in your terminal with your phone camera to connect right away (or run without global install via `npx deskpilot-cli --tunnel`).

---

## Command Cheatsheet

| Use Case | Command |
| :--- | :--- |
| **5G remote access via HTTPS tunnel (Recommended)** | `deskpilot --tunnel` |
| **Local Wi-Fi / LAN direct access** | `deskpilot` |
| **Bind your own custom domain (permanent URL)** | `deskpilot setup-tunnel` |
| **Run silently in background / status / stop / logs** | `deskpilot daemon start --tunnel` / `status` / `stop` / `logs` |
| **Show the daemon pairing URL with the main token** | Run `deskpilot daemon pair` in a local interactive terminal. Keep its output private. |
| **Install / remove login autostart (Win/macOS/Linux)** | `deskpilot daemon install --tunnel` / `uninstall` |
| **Mount extra SSH remote hosts** | `deskpilot --tunnel --ssh-hosts dev-server,gpu-box` |
| **Tailscale private network access** | `deskpilot --tailscale` |
| **Force CLI language (`en` or `zh`)** | `deskpilot --lang en` (auto-detected by default) |
| **Rotate access token** | `deskpilot --reset-token` |

**When upgrading**, identify and stop the old daemon first. The new stop command uses an instance-specific local request and refuses to stop an unverified process. If older logs, pairing links or push notifications may have been shared, stop the service, rotate the token, restart and pair again. Reinstall autostart if its arguments included a token and review existing log files.

**When creating a session**, check the execution host and working directory. SSH hosts must be connected and writable. Antigravity uses the host CLI permission settings. Handle interactive approval requests on the host.

---

## Advanced Setup & FAQ

<details>
<summary><strong>Off-Screen Push Alerts (ntfy / Telegram / Bark / Feishu / Webhook)</strong></summary>

1. Open DeskPilot on your phone → top-left ☰ → **Settings** → expand **Off-Screen Push Alerts**.
2. Choose a channel (**ntfy** works cross-platform, **Telegram Bot** adds an inline open button, **Bark** supports iOS time-sensitive notifications), paste your endpoint/credentials, save, and tap **Send Test**.
3. Enable **Only push when phone is disconnected** to avoid duplicate notifications while actively watching.
4. For Feishu/Lark bots, security settings can be left empty or configured with custom keyword `DeskPilot`.

Each session link can be redeemed once. Preview access expires 15 minutes after the ticket was issued. An unpaired browser can read up to the last 10 user and assistant text messages in that session. Selecting **Go to pairing** revokes the preview. Pair separately to reply, approve actions or open other sessions. Test and tunnel recovery notifications contain no preview ticket.

</details>

<details>
<summary><strong>Permanent Custom Domain & Multi-Machine Switching</strong></summary>

1. Make sure `cloudflared` is installed and your domain uses free Cloudflare DNS (any registrar works — no domain transfer required).
2. Run `deskpilot setup-tunnel` once per computer (e.g. `work.example.com` at the office and `home.example.com` at home).
3. Future `deskpilot --tunnel` (or `deskpilot daemon install --tunnel`) runs automatically bind your permanent HTTPS URL, and you can switch between saved computers inside mobile Settings.

</details>

<details>
<summary><strong>FAQ (Sync / Voice Input / Attachments / Security)</strong></summary>

- **Session Sync**: Codex and Claude Code sync bidirectionally. Antigravity CLI sessions sync both ways; desktop sessions stream live and seamlessly hand off follow-ups to `agy` CLI.
- **Voice Input**: Your phone keyboard's native dictation works out of the box. Setting `OPENAI_API_KEY` or `GEMINI_API_KEY` in the bridge environment unlocks in-app 🎤 cloud transcription and voice command routing (`stop task`, `new session`, `switch to ...`).
- **Attachments & Cache**: Uploaded images (≤10 MB) and files (≤20 MB) are saved under `~/.deskpilot/uploads/` (or the same path on SSH hosts) so your repo's `git status` stays untouched. Files older than 14 days are auto-pruned on startup, or clear anytime in Settings.
- **Security**: Purely self-hosted with no central relay server. Access tokens are stored in `~/.deskpilot/config.json` (`0600`) with constant-time verification and brute-force rate limiting. Push deep links carry single-use 15-minute jump tickets instead of your main token.

</details>

<details>
<summary><strong>Build from Source & Project Layout</strong></summary>

```bash
git clone https://github.com/junnova/DeskPilot.git
cd DeskPilot
pnpm install && pnpm build
pnpm start -- --tunnel
```

```text
deskpilot/
├── packages/protocol/  # Shared WebSocket JSON protocol & domain types
├── packages/bridge/    # deskpilot-cli daemon, tunnels, push, Git & agent adapters
└── packages/web/       # Embedded mobile-first PWA (React + Vite + TypeScript)
```

</details>

---

## Feedback & Community

If DeskPilot saves you from hovering over your desk waiting for an agent run to finish, consider dropping a ⭐ Star!  
Found a compatibility issue, want a new agent adapter, or have a feature idea? Open an [Issue](https://github.com/junnova/DeskPilot/issues) or start a [Discussion](https://github.com/junnova/DeskPilot/discussions).

MIT © [junnova](https://github.com/junnova)
