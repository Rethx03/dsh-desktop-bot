<div align="center">
  <img src="app/public/icon.png" width="88" alt="DSH Desktop Bot 图标" />
  <h1>DSH Desktop Bot</h1>
  <p><strong>为 DeepSeek Harness 打造的 Windows 工作台</strong></p>
  <p>把任务委派给独立 Bot，实时查看执行进度，在同一个工作台处理审批、查收交付。</p>
  <p>
    <a href="https://github.com/Rethx03/dsh-desktop-bot/releases/latest"><img src="https://img.shields.io/github/v/release/Rethx03/dsh-desktop-bot?style=flat-square&amp;color=10a37f" alt="最新发布版本" /></a>
    <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-4b5563?style=flat-square" alt="Windows 10 和 11，x64" />
  </p>
  <p>
    <a href="https://github.com/Rethx03/dsh-desktop-bot/releases/latest"><strong>下载 Windows 版本</strong></a>
    &nbsp;·&nbsp; <a href="README.md">English</a>
    &nbsp;·&nbsp; <strong>简体中文</strong>
  </p>
</div>

<p align="center">
  <img src="docs/imgs/ui-workbench-v0.2.png" width="920" alt="DSH Desktop Bot 工作台，展示任务计划、工具调用、交付文件和本轮总结" />
</p>
<p align="center"><sub>从计划到交付，一次任务在工作台中的完整过程。截图使用演示数据。</sub></p>

## 主要功能

| 功能 | 使用体验 |
| --- | --- |
| **跟进执行过程** | 在流式 Markdown 对话中查看计划、工具调用、运行进度和本轮总结。直接在对话中处理审批和提问，支持添加文件和粘贴截图。 |
| **异步委派子 Bot** | 主 Bot 可以创建子 Bot，在独立的 DSH 会话中委派任务并多轮追问，也可以让子 Bot 睡眠、唤醒或归档。你可以从侧栏旁观子 Bot 对话，或通过主会话中的折叠回调卡跳转。子 Bot 有待审批操作时，主工作台也会提示。 |
| **管理 DSH 原生任务** | 查看 Job 实时输出、管理 Goal 状态、跟进 Workflow 成员进度。在任务卡上停止 Job 或取消本次 Workflow。DSH 通过 `present` 声明的工作区文件可从交付卡下载。 |
| **用桌宠随时发起任务** | 工作台最小化后可以切换到置顶桌宠，桌宠外观可自定义。按 `Ctrl+Shift+Space` 快速输入，把文件拖到桌宠身上，提交时一并发送。也可以在桌宠上直接审批或回答问题。 |
| **延续对话上下文** | 重开会话可回放工具活动和交付卡。工作台优先加载近期消息，更早的记录按需加载。本地记忆与 Episode 交接会把相关上下文带入新的 DSH 会话。 |

Job、Goal 和 Workflow 的操作按钮依赖当前 DSH 会话保持连接。Goal 卡可暂停、继续或清除目标。在子 Bot 对话中可以旁观任务、下载交付文件与处理审批。

## 快速开始

需要 **Windows 10 或 11（x64）**，并在本机完整安装 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。请在 DSH 中配置模型提供商，按提供商要求完成登录。

| 下载选项 | 启动方式 |
| --- | --- |
| **安装版 EXE**（推荐） | 运行安装程序。默认按当前用户安装，支持通过 GitHub Releases 自动更新。 |
| **便携版 ZIP** | 解压到固定目录，运行 `DSH Desktop Bot.exe`。移动目录后，重新运行初始化以修复 DSH 配置中的运行时路径。 |

[选择 Windows 下载包](https://github.com/Rethx03/dsh-desktop-bot/releases/latest)

1. 启动应用，按引导检测 DSH。初始化会创建或修复一个专用的 DSH profile，默认名称为 `clawdev`。
2. 选择工作区、默认模型和审批策略。默认工作区是 `~/.dsh-desktop-bot-worker`。
3. 进入工作台，发送第一条消息。通过 **设置 → 连接 → 刷新** 可从 DSH Desktop 的 `desktop` profile 同步模型提供商配置。模型支持思考强度时，也可在模型选择器中调整档位。

手动配置 profile、安装路径与自动更新流程见 [Windows 安装与发布指南](docs/RELEASE.md)。

<details>
<summary>更多界面截图</summary>

**首次启动引导**

![运行环境、工作区和偏好设置的初始化向导](docs/imgs/ui-setup-wizard-v0.2.png)

**连接设置**

![连接设置中的分组模型选择器](docs/imgs/ui-settings-connection-v0.2.png)

**浅色主题**

![浅色主题下的 DSH Desktop Bot 工作台](docs/imgs/ui-theme-light-v0.3.png)

</details>

## 架构

桌面应用管理会话、委派、记忆、附件和回放。安装在专用 profile 中的运行时通过 DeepSeek Harness 执行每一轮任务。模型、工具、凭据和沙箱由 DSH 管理。

```mermaid
flowchart LR
    UI["Electron 工作台与桌宠"] --> Core["本地 API 与 Bot 核心"]
    Core <-->|"stdin/stdout 上的 JSON Lines"| Runtime["DSH profile 运行时"]
    Runtime --> DSH["DeepSeek Harness"]
    Core --> Data["本地会话与记忆存储"]
```

| 目录 | 职责 |
| --- | --- |
| [`electron/`](electron/) 与 [`app/`](app/) | 桌面窗口、全局输入、本地 API 与事件流 |
| [`src/core/`](src/core/) 与 [`src/ui/`](src/ui/) | Bot 调度、状态持久化与运行事件展示 |
| [`src/protocol/`](src/protocol/) 与 [`runtime/`](runtime/) | JSON Lines 协议与 DSH profile 插件 |

Profile 插件从本机 DSH 安装目录加载 `@deepseek-ai/*` 模块。[运行时入口](runtime/index.js)

Windows 应用数据位于 `%APPDATA%\DSH Desktop Bot\data`。会话、记忆和仍被引用的附件会保留以供回放。通过 **设置 → 关于** 可以检查并确认清理超过 24 小时、且未被引用的上传文件。

## 开发与构建

使用 **Node.js 22.12 或更新版本**。在仓库根目录执行以下命令，即可构建 UI 并启动连接本机 DSH 的桌面应用。

```powershell
npm ci
npm run ui:build
npm run ui:electron
```

构建 UI 后，也可以通过以下命令预览带演示会话的工作台。模拟运行时无需 DSH 或模型，启动后在浏览器打开 `http://127.0.0.1:8787`。

```powershell
npm run ui:seed
$env:CLAW_MOCK = '1'
$env:CLAW_UI_DATA = '.tmp/ui-demo-data'
npm run ui:start
```

| 命令 | 用途 |
| --- | --- |
| `npm test` | 在隔离环境中运行单元和集成测试。 |
| `npm run e2e` | 使用新建和续接的 DSH 对话轮次验证运行时传输链路。 |
| `npm run e2e:core` | 使用已配置的 DSH 模型验证核心对话流程。 |
| `npm run e2e:approval` | 使用已配置的 DSH 模型验证审批请求与决策回传。 |
| `npm run package:win:all` | 构建 Windows 安装版和便携 ZIP，发布文件和校验值输出到 `release/`。 |

GitHub 发布流程核对标签与 `package.json` 的版本，运行测试，并在上传全部资产后发布两种 Windows 包。[发布工作流](.github/workflows/release.yml)

## 使用边界

- 本地 API 监听回环地址，暂无调用方认证。同一台机器上的其他进程仍可访问。
- 每个运行时同时执行一轮。主 Bot 可与至多两个执行中的子 Bot 并行，空闲后逐条处理子 Bot 回调。
- 当前 **自动执行** 对应 DSH 的 `approval_policy=never`，需要审批的操作会被 DSH 拒绝。
- 默认构建未签名，Windows SmartScreen 可能显示提示。未签名构建的更新也缺少发布者签名校验。[Windows 发布指南](docs/RELEASE.md)
- 随仓库提供的 `blobmark` 包标记为 `UNLICENSED`。发布衍生版本前需确认再分发授权。[审计记录](docs/test-rounds/round-21.md)

## 文档

| 指南 | 内容 |
| --- | --- |
| [Windows 安装与发布](docs/RELEASE.md) | 安装、便携版、profile 配置与自动更新 |
| [运行时协议](docs/PROTOCOL.md) | 命令、帧、事件映射与错误码 |
| [上下文与记忆](docs/CONTEXT.md) | 记忆分层、上下文组装与 Episode 交接 |
| [界面文档](docs/ui/) | 消息契约与界面设计记录 |
| [测试与审计](docs/test-rounds/) | 验证报告与已知边界 |
