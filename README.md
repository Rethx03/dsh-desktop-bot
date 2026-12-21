<div align="center">
  <img src="app/public/icon.png" width="88" alt="DSH Desktop Bot icon" />
  <h1>DSH Desktop Bot</h1>
  <p><strong>A Windows workbench for DeepSeek Harness</strong></p>
  <p>Delegate work to independent Bots, follow execution as it happens, and review approvals and deliverables in one place.</p>
  <p>
    <a href="https://github.com/Rethx03/dsh-desktop-bot/releases/latest"><img src="https://img.shields.io/github/v/release/Rethx03/dsh-desktop-bot?style=flat-square&amp;color=10a37f" alt="Latest release" /></a>
    <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-4b5563?style=flat-square" alt="Windows 10 and 11, x64" />
  </p>
  <p>
    <a href="https://github.com/Rethx03/dsh-desktop-bot/releases/latest"><strong>Download for Windows</strong></a>
    &nbsp;·&nbsp; <strong>English</strong>
    &nbsp;·&nbsp; <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

<p align="center">
  <img src="docs/imgs/ui-workbench-v0.2.png" width="920" alt="DSH Desktop Bot workbench showing a plan, tool activity, a deliverable, and a turn summary" />
</p>
<p align="center"><sub>The workbench showing a task from plan to delivery. The screenshot uses demo data.</sub></p>

## What you can do

| Feature | In the workbench |
| --- | --- |
| **Follow execution** | Read streamed Markdown alongside plans, tool calls, progress, and turn summaries. Approve tools or answer questions in place. Attach files or paste screenshots. |
| **Delegate to child Bots** | The main Bot can create, assign work to, and follow up with child Bots in independent DSH sessions. It can put them to sleep, wake them, or archive them. Watch each child conversation in the sidebar, or open it from a collapsible result card. Pending approvals are visible from the main workbench. |
| **Manage native DSH activity** | Stream Job output, manage Goal state, and follow Workflow member progress. Stop a Job or cancel a Workflow run from its card. Download workspace files surfaced by DSH's `present` tool from delivery cards. |
| **Work from the desktop** | Keep an optional, customizable companion on top when the workbench is minimized. Use `Ctrl+Shift+Space` to send a quick prompt, drop files to attach them on send, and respond to approvals or questions there. |
| **Resume with context** | Reopen past conversations, including tool activity and delivery cards. Recent messages load first, with older messages available on demand. Local memory and episode handoffs carry relevant context into new DSH sessions. |

Live Job, Goal, and Workflow controls require an active DSH connection. Use Goal controls to pause, resume, or clear a goal. In child conversations, you can view task activity, download deliverables, and handle pending approvals.

## Get started

You need **Windows 10 or 11 (x64)** and a full local installation of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Make sure your model provider is configured in DSH and sign in there if your provider requires it.

| Download | First launch |
| --- | --- |
| **Setup EXE** (recommended) | Run the installer. It defaults to a per-user installation and supports automatic updates through GitHub Releases. |
| **Portable ZIP** | Extract to a permanent directory and run `DSH Desktop Bot.exe`. If you move the directory later, rerun setup to repair the DSH profile's runtime path. |

[Choose a Windows download](https://github.com/Rethx03/dsh-desktop-bot/releases/latest)

1. Open the app and let the setup wizard detect DSH. The wizard creates or repairs a dedicated profile, `clawdev` by default.
2. Choose a workspace, a default model, and an approval policy. The default workspace is `~/.dsh-desktop-bot-worker`.
3. Open the workbench and send a prompt. To import provider configuration from the DSH Desktop `desktop` profile, open **Settings → Connection → Refresh** (`设置 → 连接 → 刷新`). Supported models also expose reasoning effort in the model picker.

For manual profile setup, install paths, and update behavior, see the [Windows installation and release guide](docs/RELEASE.md).

<details>
<summary>More screenshots</summary>

**First-run setup**

![Setup wizard for the DSH installation, workspace, and preferences](docs/imgs/ui-setup-wizard-v0.2.png)

**Connection settings**

![Connection settings with the grouped model picker](docs/imgs/ui-settings-connection-v0.2.png)

**Light theme**

![DSH Desktop Bot workbench in the light theme](docs/imgs/ui-theme-light-v0.3.png)

</details>

## Architecture

The desktop app manages conversations, delegation, memory, attachments, and replay. A runtime installed in a dedicated DSH profile executes each turn through DeepSeek Harness. DSH manages models, tools, credentials, and sandboxing.

```mermaid
flowchart LR
    UI["Electron workbench and companion"] --> Core["Local API and Bot core"]
    Core <-->|"JSON Lines over stdin/stdout"| Runtime["Runtime in the DSH profile"]
    Runtime --> DSH["DeepSeek Harness"]
    Core --> Data["Local conversation and memory store"]
```

| Path | Responsibility |
| --- | --- |
| [`electron/`](electron/) and [`app/`](app/) | Desktop windows, global input, and the local API and event stream |
| [`src/core/`](src/core/) and [`src/ui/`](src/ui/) | Bot orchestration, persistence, and presentation of runtime events |
| [`src/protocol/`](src/protocol/) and [`runtime/`](runtime/) | JSON Lines contract and the DSH profile plugin |

The profile plugin loads `@deepseek-ai/*` modules from the local DSH installation. [Runtime entry point](runtime/index.js)

On Windows, app data lives under `%APPDATA%\DSH Desktop Bot\data`. The app keeps conversations, memory, and referenced attachments for replay. **Settings → About** offers a confirmed cleanup of unreferenced uploads older than 24 hours.

## Develop and build

Use Node.js **22.12 or later**. To launch the Electron app with your local DSH installation, run these commands from the repository root.

```powershell
npm ci
npm run ui:build
npm run ui:electron
```

To preview the workbench with demo conversations, run the following after building the UI. The mock runtime runs without DSH or model access. Open `http://127.0.0.1:8787`.

```powershell
npm run ui:seed
$env:CLAW_MOCK = '1'
$env:CLAW_UI_DATA = '.tmp/ui-demo-data'
npm run ui:start
```

| Command | Purpose |
| --- | --- |
| `npm test` | Run unit and integration tests in an isolated environment. |
| `npm run e2e` | Verify the runtime transport with a new and a resumed DSH turn. |
| `npm run e2e:core` | Exercise the core conversation flow with a configured DSH model. |
| `npm run e2e:approval` | Exercise the approval round trip with a configured DSH model. |
| `npm run package:win:all` | Build the Windows installer and portable ZIP with checksums under `release/`. |

The GitHub release workflow validates the tag against `package.json`, runs the test suite, and publishes both Windows packages after uploading their assets. [Release workflow](.github/workflows/release.yml)

## Operating notes

- The local API listens on loopback and has no per-caller authentication. Other processes on the same machine can reach it.
- Each runtime executes one turn at a time. Up to two child Bots can run alongside the main Bot, which processes child results when it becomes idle.
- The current **自动执行** permission option maps to DSH's `approval_policy=never`. DSH declines operations that require approval under this policy.
- Default builds are unsigned, so Windows SmartScreen may display a warning. Unsigned builds also lack publisher signature verification for updates. [Windows release guide](docs/RELEASE.md)
- The vendored `blobmark` package is marked `UNLICENSED`. Verify redistribution rights before publishing a derivative distribution. [Audit notes](docs/test-rounds/round-21.md)

## Documentation

The guides below are in Simplified Chinese.

| Guide | Covers |
| --- | --- |
| [Windows installation and releases](docs/RELEASE.md) | Setup, portable builds, profile configuration, and automatic updates |
| [Runtime protocol](docs/PROTOCOL.md) | Commands, frames, event mapping, and error codes |
| [Context and memory](docs/CONTEXT.md) | Memory layers, context assembly, and episode handoffs |
| [UI notes](docs/ui/) | Message contracts and UI design notes |
| [Testing and audits](docs/test-rounds/) | Verification reports and known limitations |
