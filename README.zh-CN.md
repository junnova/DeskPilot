# DeskPilot

[English](./README.md) | **简体中文**

[![CI](https://github.com/junnova/DeskPilot/actions/workflows/ci.yml/badge.svg)](https://github.com/junnova/DeskPilot/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/deskpilot-cli?color=0ea5e9&label=npm)](https://www.npmjs.com/package/deskpilot-cli)
[![npm downloads](https://img.shields.io/npm/dm/deskpilot-cli?color=10b981&label=downloads)](https://www.npmjs.com/package/deskpilot-cli)
[![license](https://img.shields.io/github/license/junnova/DeskPilot?color=6366f1)](https://github.com/junnova/DeskPilot/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20.10-339933)](#1-前置准备)

> **离开电脑也能随时操控 AI 写代码：用手机远程管理本机及 SSH 主机上的 Antigravity / Codex / Claude Code**  
> 纯本地自托管 · 复用本机订阅账号（无需 API Key）· 手机免装 App 扫码直连

<p align="center">
  <img src="https://raw.githubusercontent.com/junnova/DeskPilot/main/docs/screenshots/demo.gif" alt="DeskPilot 移动端实机演示" width="340" />
  <br />
  <sub>左侧导航与多 Agent 聚合 · 文件 Diff 审批 · 流式对话 · 会中切模型/推理等级 · 只读 Git 改动 · 快捷指令</sub>
</p>

> ⚡ **30 秒免配置试玩**：无需安装或登录任何 Agent，终端运行一行命令即可在手机上体验完整交互界面：
> ```bash
> npx deskpilot-cli --demo
> ```

## 核心亮点

- **一码直连，零装包**：终端扫码即开移动端 PWA（支持添加到主屏幕，内置中英双语自动适配），自动持久化令牌，下次秒连。
- **多 Agent & SSH 聚合**：统一管理本机与免密 SSH 主机上的 **Antigravity**、**Codex** 与 **Claude Code**，支持状态筛选、置顶、交互式审批与**会中动态切换模型 / 推理等级 / Claude 权限模式**。
- **可视化 Diff 与 Git Review**：审批卡片和工具步骤直接渲染红删绿增 Diff；顶栏一键打开只读 **「Git 改动」抽屉** 随时审查改动。
- **图文、文件与快捷输入**：支持手机发图/发文件（不污染 `git status`）、Markdown/日志只读预览、按会话草稿隔离、⚡ 快捷 Prompt 胶囊与系统/云端语音输入。
- **离屏推送直达**支持 **Bark / ntfy / 飞书 / Telegram / Webhook**。已配对的浏览器可打开对应会话，未配对的浏览器可查看限时只读预览。
- **7×24 稳健运行**：任务生命周期归电脑（锁屏不断）；公网隧道支持断线自动重连，并提供 `deskpilot daemon` 后台静默与开机自启。

## 为什么选 DeskPilot？

| 维度 | DeskPilot | 手机 SSH 终端（如 Termius） | 单一 Agent 官方远程方案 |
| :--- | :--- | :--- | :--- |
| **多 Agent & 多机聚合** | ✅ Antigravity + Codex + Claude Code + SSH 远端一屏管理 | ⚠️ 需手敲命令切 tmux / 会话 | ❌ 仅限单一生态 |
| **订阅复用（零 API Key）** | ✅ 直接复用本机已登录订阅账号 | ✅ 复用本机登录态 | ✅ 复用对应订阅 |
| **手机小屏与 Diff 审批** | ✅ 移动端 PWA、红绿 Diff 卡片、只读 Git 改动抽屉 | ❌ 小屏敲命令、纯文本 Diff 难阅读 | ⚠️ 体验随客户端而异 |
| **离屏提醒直达** | ✅ 飞书 / Bark / ntfy / Telegram，点开免输 Token 直达 | ❌ 锁屏易断线、无审批推送 | ⚠️ 推送渠道受限 |
| **隐私与可控性** | ✅ 纯本地自托管、MIT 开源、无中心中转服务器 | ✅ 直连主机 | ❌ 依赖官方云端中转 |

---

## 快速开始

### 1. 前置准备

- **Node.js `>= 20.10`**
- **至少安装并登录 1 个 Agent CLI**（复用本机账号，无需额外 API Key）：

| Agent | 安装与自检 | 备注 |
| :--- | :--- | :--- |
| **Antigravity (`agy`)** | 参考 [官方文档](https://antigravity.google/docs/cli/reference) 安装并登录，`agy --version` | 桌面端可看历史；手机发消息需安装 `agy` CLI |
| **Codex (`codex`)** | `npm install -g @openai/codex` 并运行 `codex` 登录 | 双向同步线程，支持命令/文件 Diff 审批 |
| **Claude Code (`claude`)** | `npm install -g @anthropic-ai/claude-code` 并运行 `claude` 登录 | 本机/SSH 双向同步，支持命令/Diff 逐条审批、`AskUserQuestion` 交互与权限模式切换 |

### 2. 安装并启动

**第一步：安装 `cloudflared`（强烈推荐，5G 公网远程稳定必备）**

免费、无需注册即可用 Cloudflare Quick Tunnel（无时长限制、办公网更稳；未安装时会自动降级为 60 分钟限时的 Pinggy 兜底）：

```bash
# Windows（安装后重开终端生效）
winget install --id Cloudflare.cloudflared

# macOS
brew install cloudflared
```

**第二步：安装并启动 DeskPilot**

```bash
npm install -g deskpilot-cli
deskpilot --tunnel
```

启动后用手机相机扫描终端二维码即可直接操控（也可免安装体验：`npx deskpilot-cli --tunnel`）。

---

## 常用命令速查

| 场景 | 命令 |
| :--- | :--- |
| **5G 公网远程控制（推荐）** | `deskpilot --tunnel` |
| **局域网 Wi-Fi 直连** | `deskpilot` |
| **绑定自有域名（永久地址）** | `deskpilot setup-tunnel` |
| **后台静默运行 / 查看状态 / 停止** | `deskpilot daemon start --tunnel` / `status` / `stop` / `logs` |
| **显示含主令牌的后台配对链接** | 在本机交互式终端运行 `deskpilot daemon pair`，请勿分享输出 |
| **注册 / 取消开机自启（Win/macOS/Linux）** | `deskpilot daemon install --tunnel` / `uninstall` |
| **额外挂载 SSH 远端主机** | `deskpilot --tunnel --ssh-hosts dev-server,gpu-box` |
| **Tailscale 私有内网直连** | `deskpilot --tailscale` |
| **指定终端语言（en / zh）** | `deskpilot --lang zh`（默认跟随系统语言） |
| **重置访问令牌** | `deskpilot --reset-token` |

**升级后台服务时**，先确认并停止旧实例。新版通过实例专属的本地请求停止服务，无法确认身份时会拒绝停止。若旧日志、配对链接或旧版推送可能已对外分享，请停服后重置令牌、重新启动并重新配对。以前在自启参数中指定过令牌的用户，请重新注册自启并检查旧日志文件。

**新建会话时**，请确认执行主机和工作目录。SSH 主机必须已连接且可写。Antigravity 沿用目标主机的 CLI 权限配置，手机无法代为交互式审批，遇到审批提示请在主机上处理。

---

## 进阶配置与常见问题

<details>
<summary><strong>离屏推送提醒（飞书 / Bark / ntfy / Telegram / Webhook）</strong></summary>

1. 手机打开 DeskPilot → 左上角 ☰ → **设置** → 展开 **「离屏推送提醒（锁屏可达）」**。
2. 选择常用渠道（iPhone 推荐 **Bark**，全平台推荐 **飞书自定义机器人** 或 **ntfy**）粘贴地址，保存并点击 **「测试推送」** 即可。
3. 飞书机器人安全设置可留空，或仅勾选 **自定义关键词** 填入 `DeskPilot`（无需勾选 IP 白名单与签名校验）。
4. 建议勾选 **「仅手机未连接时推送」**，仅在锁屏或切出页面后提醒。

会话推送链接仅可兑换一次，预览权限在票据签发 15 分钟后到期。未配对的浏览器最多可查看该会话最近 10 条用户和助手的文本消息，点击「前往配对」即撤销预览。回复、审批或访问其他会话需要单独配对。测试推送和隧道恢复通知不含预览票据。

</details>

<details>
<summary><strong>绑定个人固定域名 & 多台电脑切换</strong></summary>

1. 确保已安装 `cloudflared`，且域名已免费托管在 Cloudflare DNS（支持任意注册商购买的域名，无需转入）。
2. 每台电脑各自执行一次 `deskpilot setup-tunnel`（例如公司绑定 `work.example.com`，家里绑定 `home.example.com`）。
3. 之后运行 `deskpilot --tunnel`（或 `deskpilot daemon install --tunnel`）即自动启用永久 HTTPS 域名，手机设置页可一键切换多台电脑。

</details>

<details>
<summary><strong>常见问题（同步机制 / 语音输入 / 附件位置 / 安全说明）</strong></summary>

- **上下文同步**：Codex 与 Claude Code 100% 双向同步；Antigravity CLI 会话完全同步，桌面端会话支持实时查看并在手机追问时由 `agy` CLI 接力执行。
- **语音输入**：默认推荐使用手机输入法自带语音（中英混说与术语更准）；在电脑终端配置 `OPENAI_API_KEY` 或 `GEMINI_API_KEY` 后，会自动解锁应用内 🎤 录音转写与语音口令。
- **附件与缓存**：上传的图片（≤10 MB）与文件（≤20 MB）统一存放在 `~/.deskpilot/uploads/`（SSH 会话存远端同路径），**不污染项目 `git status`**；启动时自动清理 14 天前旧文件，也可在设置页一键清空。
- **安全架构**：纯本地自托管、无中心中转服务器；访问令牌保存于 `~/.deskpilot/config.json`（`0600`），鉴权采用恒定时间比对与防爆破限流，推送链接仅携带 15 分钟单次跳转票据，不泄露主 Token。

</details>

<details>
<summary><strong>从源码构建 & 项目结构</strong></summary>

```bash
git clone https://github.com/junnova/DeskPilot.git
cd DeskPilot
pnpm install && pnpm build
pnpm start -- --tunnel
```

```text
deskpilot/
├── packages/protocol/  # 统一 WebSocket JSON 协议与领域类型
├── packages/bridge/    # deskpilot-cli 本地守护、隧道、推送、Git 与多 Agent Adapters
└── packages/web/       # 内嵌移动端优先 PWA（React + Vite + TypeScript）
```

</details>

---

## 反馈与交流

如果 DeskPilot 帮你省下了守在电脑前等 Agent 跑完的时间，欢迎点一个 ⭐ Star 支持！  
遇到兼容问题、有新 Agent 适配想法或功能建议，欢迎直接提交 [Issue](https://github.com/junnova/DeskPilot/issues) 或发起 [Discussions](https://github.com/junnova/DeskPilot/discussions)。

MIT © [junnova](https://github.com/junnova)
