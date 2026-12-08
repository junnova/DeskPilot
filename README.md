# DeskPilot — 掌上操控桌面 AI Agent

**DeskPilot** 是一个轻量级本地 Bridge 服务 + 内嵌移动端优先 PWA 控制端，让你在离开电脑时，直接用手机通过 **文字、图片/文件或语音** 实时查看、控制并审批运行在电脑及远端 SSH 主机上的 **Antigravity**、**Codex** 与 **Claude Code** 任务。

## 界面预览

<p align="center">
  <img src="https://raw.githubusercontent.com/junnova/DeskPilot/main/docs/screenshots/demo.gif" alt="DeskPilot 移动端实机演示" width="340" />
  <br />
  <sub>多 Agent &amp; SSH 聚合筛选 · 文件 Diff 审批 · 实时流式对话 · 会中切模型/推理等级 · 只读 Git 改动 · 快捷指令</sub>
</p>

## 核心特性

- **一码直连，零装包体验**：电脑启动 `deskpilot` 后终端直接打印二维码；手机相机扫码打开即用（支持添加到主屏幕作为 PWA），首次配对后自动持久化令牌，下次打开秒连。
- **多 Agent + SSH 远端统一聚合**：单进程多 Adapter 架构，支持「最近会话 / 项目分组」双视图、「全部 / 运行中 / 待审批 / 已置顶」状态筛选与会话置顶，以及**会中动态切换模型、推理等级（`Low / Medium / High / XHigh / Max`）与 Claude 权限模式**，同时桥接本机与免密 SSH 远端主机上的：
  - **Antigravity**（复用本机 Google / Antigravity 订阅账号，无需 API Key；聚合本机与 SSH 远端 Antigravity 桌面端及 `agy` CLI 会话，读取摘要标题与实时运行状态，支持流式续聊）
  - **Codex**（原生 `codex app-server` v2 JSON-RPC 双向流式通信，聚合本机与 SSH 远端 Codex 会话，支持实时命令审批、文件修改审批与提问交互）
  - **Claude Code**（自动发现 `~/.claude/projects` 本地会话，支持 `--output-format stream-json` 实时流式续聊与中断）
  - 可选 `--ssh-hosts <host1,host2>` 额外挂载 SSH 远端主机，以及 `--demo` 沙箱模式离线体验审批与流式输出。
- **会话看图预览 + 手机发图 / 发文件（本地 & SSH）**：
  - 会话详情页直接渲染桌面端历史截图、Agent 回复中的 Markdown 图片以及手机上传的附件，点击可全屏放大预览（Lightbox）。
  - 输入框左侧 📎 按钮提供 **「图片 / 文件」** 选择菜单（桌面浏览器支持 `Ctrl+V` 直接粘贴截图），单条最多 5 个附件（图片 `PNG / JPG / WebP / GIF ≤ 10 MB`，PDF/日志/代码等普通文件 `≤ 20 MB`），支持纯附件发送。
  - 附件统一保存至 `~/.deskpilot/uploads/`（SSH 会话通过 SSH 管道直传远端 `$HOME/.deskpilot/uploads/`），不污染项目 `git status`；Codex 原生通过 `localImage` 视觉通道传入图片，Antigravity 与 Claude Code 自动追加 `--add-dir` 目录读取权限。
- **灵活语音输入（系统键盘语音 + 可选云端 ASR）**：
  - 默认推荐直接使用手机输入法自带语音（iOS / Android 全机型零兼容问题，中英混说与技术术语更准）。
  - 在电脑端配置 `OPENAI_API_KEY` 或 `GEMINI_API_KEY` 后，输入框自动解锁应用内 🎤 录音按钮（Whisper / Gemini 音频转写），并支持 **「预览后发 / 说完直发」** 与 **语音口令控制**（如「停止任务」「新建 Codex 会话」「切换到 xxx」「刷新列表」）。
- **代码 Diff 审批 + 只读 Git 改动抽屉 + 文本附件预览**：
  - Codex 文件修改审批卡片与工具调用步骤直接渲染红删绿增 Unified Diff，拒绝盲批；聊天页顶栏支持一键打开只读 **「Git 改动」抽屉**（支持本机与 SSH 远端随时查看分支状态与单文件 Diff）。
  - 输入区支持按会话隔离草稿与可收起 ⚡ 快捷 Prompt 胶囊，点击 Markdown / 日志 / 代码文件附件可在手机端弹窗只读预览。
- **离屏推送提醒 + 隧道自愈 + 后台守护**：
  - 手机锁屏或切后台不会中断电脑上的 Agent；支持在设置页可视化配置 **Bark / ntfy / 飞书 / Telegram / Webhook** 离屏推送（内置 15 分钟单次有效安全跳转票据，即使在飞书内置浏览器也能免输 Token 一键直达目标会话）。
  - 公网隧道内置运行期断线自动重连；支持 `deskpilot daemon start / stop / status / install` 静默后台运行与跨平台开机自启。

## 快速开始

### 1. 使用前准备（前置条件）

> DeskPilot 本身不是 AI 模型，而是运行在你电脑上的**本地桥接遥控器**——它会直接复用你电脑上已经安装并登录好的 Agent CLI 账号与订阅（**无需额外填写 API Key，不经过任何第三方中转服务器**）。

1. **基础运行环境**
   - **Node.js `>= 20.10`**（推荐最新 LTS 版本，终端执行 `node -v` 检查）

2. **至少安装并登录以下任意一种 Agent CLI**（想用哪个就装哪个，装 1 个即可开始）：

| Agent | 安装方式 | 首次登录与自检 | 说明 |
| :--- | :--- | :--- | :--- |
| **Antigravity (`agy`)** | 参考 [Antigravity CLI 官方文档](https://antigravity.google/docs/cli/reference) 安装 `agy` | 终端运行 `agy` 完成 Google 账号登录；`agy --version` 有输出即可 | 仅安装 Antigravity 桌面客户端只能查看历史；**需安装 `agy` CLI 才能从手机发消息/新建会话** |
| **Codex (`codex`)** | `npm install -g @openai/codex` | 终端运行 `codex` 完成账号登录；`codex --version` 有输出即可 | 与电脑端 Codex 共享同一会话线程，支持命令/文件审批 |
| **Claude Code (`claude`)** | `npm install -g @anthropic-ai/claude-code` | 终端运行 `claude` 完成账号登录；`claude --version` 有输出即可 | 与本地 `~/.claude/projects` 共用会话，支持流式续聊 |

> 💡 **还没装任何 CLI、想先体验手机界面？** 直接运行 `npx deskpilot-cli --demo` 即可用内置沙箱体验完整对话、附件与审批流程。

3. **强烈推荐：安装 Cloudflare Tunnel (`cloudflared`)（5G 远程控制稳定必备）**
   - 如果需要出门用手机 5G 远程访问（`deskpilot --tunnel`），**强烈建议先装 `cloudflared`**：免费、**无需注册账号**即可使用 Cloudflare Quick Tunnel（走 HTTP/2、无 60 分钟时长限制、办公网更稳、延迟更低），后续绑定个人固定域名（`deskpilot setup-tunnel`）也需要它。
   - 一行安装命令：
     - **Windows**：`winget install --id Cloudflare.cloudflared`（安装后重开终端生效）
     - **macOS**：`brew install cloudflared`
     - **Linux**：参考 [Cloudflare 官方下载页](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
   - *说明：若暂未安装 `cloudflared`，`deskpilot --tunnel` 会自动回退到系统自带 `ssh` 的 Pinggy 免费通道作为兜底（有 60 分钟限时，且部分公司网络会拦截 443 SSH，仅建议临时应急）。*

4. **可选前置（按需准备）**
   - **SSH 远端主机聚合（`--ssh-hosts`）**：需先配置好本机到远端主机的 **SSH 免密登录**（`ssh <host>` 无需手输密码），且远端主机上也已安装并登录对应的 `codex` 或 `agy` CLI。

### 2. 安装方式

#### 方式 A：通过 npm 全局安装（推荐）
```bash
# 1. 先安装 cloudflared（强烈推荐，5G 远程连接更稳、无时长限制）
#    Windows: winget install --id Cloudflare.cloudflared
#    macOS:   brew install cloudflared

# 2. 安装并启动 DeskPilot
npm install -g deskpilot-cli
deskpilot --tunnel
```
或免安装直接体验：
```bash
npx deskpilot-cli --tunnel
```

#### 方式 B：从源码构建
```bash
git clone https://github.com/junnova/DeskPilot.git
cd DeskPilot
pnpm install
pnpm build
pnpm start -- --tunnel
```

### 3. 常用启动命令

```bash
# 局域网启动（手机和电脑在同一 Wi-Fi，端口 3890）
deskpilot

# 出门 5G 远程控制（推荐！自动拉起免费公网 HTTPS 加密隧道，手机零安装扫码即用）
deskpilot --tunnel
# 也可显式指定隧道：deskpilot --tunnel named / pinggy / cloudflare / ngrok

# 一键绑定自己的 Cloudflare 固定域名（永久免费，多台电脑可各自绑定不同子域名）
deskpilot setup-tunnel
# 非交互快捷方式：deskpilot setup-tunnel home.example.com

# 额外挂载 SSH 远端主机（Antigravity & Codex 共用；默认已自动发现 Codex 配好的 SSH）
deskpilot --tunnel --ssh-hosts dev-server,gpu-box

# 使用 Tailscale 私有网络跨网远程控制
deskpilot --tailscale

# 开启内置 Demo Sandbox 一起体验审批卡片与流式输出
deskpilot --demo
```

启动后，用手机扫描终端打印的二维码即可进入 DeskPilot 移动控制端。

## 出门 5G 远程访问与多电脑配置

> DeskPilot 采用**纯本地自托管架构**，没有公共中心中转服务器：每个用户都通过自己独立的隧道地址或私网 IP 直连各自电脑，互不干扰。

- **方案一：自有域名 Cloudflare 永久隧道（最稳定，零确认页，支持多台电脑）**
  1. 在电脑安装 `cloudflared`（Windows：`winget install --id Cloudflare.cloudflared`，macOS：`brew install cloudflared`）。
  2. 运行一键配置向导：
     ```bash
     deskpilot setup-tunnel
     ```
  3. 有多台电脑时，**同一主域名下可免费创建任意多个二级子域名**，每台电脑各自执行一次即可（例如公司电脑绑定 `work.example.com`，家里电脑绑定 `home.example.com`）。手机端扫码后可在设置页一键切换多台主机。
  4. 日常直接运行 `deskpilot --tunnel` 即可自动使用已绑定的永久 HTTPS 域名。
- **方案二：零配置 Cloudflare 免费临时隧道（推荐，免域名免注册）**
  1. 先按上方说明安装 `cloudflared`（仅需一次）。
  2. 直接运行：
     ```bash
     deskpilot --tunnel
     ```
  3. 自动优先启用 **Cloudflare Quick Tunnel**（`https://*.trycloudflare.com`，走 HTTP/2、无时长限制、手机无需装 App 扫码直连）。
  4. *兜底说明：若未安装 `cloudflared`，会自动降级为基于系统自带 `ssh` 的 **Pinggy** 免费通道（60 分钟限时、部分办公网易拦截），建议尽快安装 `cloudflared` 获得最佳体验。*
- **方案三：Tailscale 私有内网（固定地址，点对点加密）**
  1. 在电脑和手机上安装并登录同一个 [Tailscale](https://tailscale.com/) 账号。
  2. 电脑上运行 `deskpilot --tailscale`，手机扫码一次即可长期复用。

## 工作原理

```text
手机浏览器（PWA）
  │  HTTPS / WSS（携带本机访问 Token）
  ▼
各自独立的网络通道（免费随机临时隧道 / 个人域名隧道 / Tailscale / 局域网）
  │  无需公网 IP，无需中心中转服务器
  ▼
你电脑上的 DeskPilot Bridge（127.0.0.1:3890）
  │  本机直接调用或经免密 SSH 桥接
  ▼
Antigravity (`agy`) / Codex (`codex`) / Claude Code (`claude`)
```

## 常见问题（FAQ）

<details>
<summary><strong>1. 不同 Agent 在电脑端与手机端的上下文是完全同步的吗？</strong></summary>

- **Codex**：**100% 双向同步**（共用 `codex app-server` 线程，电脑与手机交替发消息完全互通）。
- **Claude Code**：**100% 双向同步**（共用 `~/.claude/projects/*.jsonl`，`--resume` 直接续写同一会话）。
- **Antigravity（手机/CLI 新建的会话）**：**完全一致**（全程运行在 `agy` CLI 会话库中，电脑终端可用 `agy --resume <id>` 接续）。
- **Antigravity（桌面端新建的会话）**：由于 Antigravity 桌面端与 `agy` CLI 存储目录相互隔离，DeskPilot 可实时同步查看桌面端进度；若从手机向桌面端会话追问，将由 `agy` CLI 携带最近上下文接力执行（代码修改落在同一工作目录，但手机追问记录不会反向写入桌面端窗口）。

</details>

<details>
<summary><strong>2. 为什么默认输入框里没有 🎤 麦克风按钮？如何开启？</strong></summary>

- 浏览器自带的 Web Speech API 在部分机型（如部分 Android 国产 ROM）缺少系统语音服务会报错，因此默认隐藏应用内 🎤 按钮，**推荐直接使用手机系统输入法自带语音**（全机型稳定，技术术语识别更准）。
- 如需应用内一键录音转写与「停止任务 / 新建会话 / 切换会话」语音口令控制，在启动 `deskpilot` 的终端设置 `OPENAI_API_KEY` 或 `GEMINI_API_KEY` 后，手机输入框会自动显示 🎤 按钮并走电脑端云转写。

</details>

<details>
<summary><strong>3. 手机发送的图片和文件存放在哪里？会污染 Git 仓库吗？</strong></summary>

- 本地会话统一保存在 `~/.deskpilot/uploads/<sessionId>/`，SSH 会话保存在远端主机的 `$HOME/.deskpilot/uploads/<sessionId>/`，**不写入项目目录，不会污染 `git status`**。
- 单条消息最多 5 个附件（视觉图片 `PNG / JPG / WebP / GIF ≤ 10 MB`，普通文件 `≤ 20 MB`）。

</details>

<details>
<summary><strong>4. 不同用户安装后，会访问到同一个域名吗？</strong></summary>

- **不会**。DeskPilot 是纯本地自托管工具，没有公共中心服务器。
- 默认 `deskpilot --tunnel` 会为每位用户现场分配独立的随机临时 HTTPS 域名；使用 `deskpilot setup-tunnel` 时则绑定到用户自己名下的个人域名，彼此完全隔离。

</details>

## 项目结构

```text
deskpilot/
├── packages/
│   ├── protocol/   # @deskpilot/protocol — 统一 WebSocket JSON 协议 (v1) 与领域类型
│   ├── bridge/     # deskpilot-cli       — 本地守护服务、CLI（含 setup-tunnel）、Voice 路由与 Agent Adapters
│   └── web/        # @deskpilot/web      — 内嵌移动端优先 PWA（React + Vite + TypeScript）
```

## 安全说明

- 访问令牌持久化在 `~/.deskpilot/config.json`（权限 `0600`），可用 `--reset-token` 随时吊销并重新生成。
- 拥有该令牌等同于操作本机 AI Agent，**请勿将二维码或包含 Token 的链接分享给他人**。
- 媒体代理接口 `/api/media` 与上传接口 `/api/uploads` 均强制校验令牌，预览接口仅放行常见图片后缀（非图片返回 `403`），SSH 远端文件读写严格限定在已配置的 SSH 主机列表中。
- Codex 命令与文件修改默认采用 `on-request` 审批策略，危险操作需在手机端手动确认放行。
