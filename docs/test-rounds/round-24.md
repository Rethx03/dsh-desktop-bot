# Round 24：独立初始化窗口（v0.1.3）

- 日期：2026-12-15
- 结论：首次启动与「重新运行初始化」的引导页改为独立的顶层窗口；主工作台窗口只在初始化完成后打开。自动化 **190/190**；源码与打包版 Electron 窗口流程均实测通过；版本 `v0.1.3`。
- 背景：用户要求引导页使用单独窗口，不再嵌套在主应用窗口内。

## 实现

- `electron/main.cjs` 窗口流重构：
  - 启动后通过 `server.settings()` 判断初始化状态：需要初始化时只创建独立的 **setup 窗口**（1080×760，无边框自定义标题栏，居中），不创建主窗口；已初始化时直接创建主窗口。
  - 初始化完成由渲染进程通过 IPC `setup:finish` 通知主进程；主进程先等待主窗口 ready-to-show，再显示主窗口、隐藏并关闭 setup 窗口。
  - 「设置 → 关于 → 重新运行初始化」通过 IPC `setup:reopen`：主进程调用本地 `/api/setup/reset`、打开 setup 窗口并关闭主窗口；失败时保留主窗口并返回错误。
  - 窗口控制、目录选择等 IPC 改为按 `BrowserWindow.fromWebContents(event.sender)` 定位发送窗口，避免操作到错误窗口。
  - 两个窗口都启用本地导航/外部链接限制；浏览器直接访问服务时仍使用页面内 `setup-screen` 兜底。
  - 截图工具（`CLAW_CAPTURE` / `CLAW_CAPTURE_JS`）会跟随首屏窗口；若脚本触发窗口切换，则等待并截取新窗口。
- `electron/preload.cjs`：新增 `finishSetup()` / `openSetup()`。
- `app/public/app.js`：
  - 完成初始化后调用 `finishSetup()`；退出 Electron 环境时保留原有 `location.reload()` 兜底。
  - 重新运行初始化时调用 `openSetup()`；浏览器环境保留 reset + reload。
  - setup 窗口标题设为 `DSH Desktop Bot · 开始使用`，与主窗口区分。
- 窗口尺寸与视觉：
  - setup 窗口 1080×760（最小 900×600）；主窗口仍为 1120×760（最小 900×560）。
  - 默认尺寸下初始化页无需滚动；窄窗口自动收起品牌栏。
- 文档更新：README、`docs/RELEASE.md`。

## 验证

- `npm test`：**190/190**；干净克隆 `npm ci --ignore-scripts && npm test`：**190/190**。
- 源码 Electron（隔离 `HOME` / `APPDATA` / `DSH_HOME` / `CLAW_UI_DATA`）：
  - 首次启动（需要初始化）：日志只出现 `setup window ready`，没有主窗口；渲染页为 setup 模式，窗口约 1079×760，标题 `DSH Desktop Bot · 开始使用`，默认无滚动。
  - 一键配置运行环境 → 开始使用：先输出 `setup window ready`，完成后输出 `main window ready`，截图目标切换到主窗口；`settings.json` 写入 `completedAt` 与 `clawdev`，初始化窗口关闭。
  - 已完成初始化后启动：日志只出现 `main window ready`，页面显示工作台，setup 页面隐藏。
  - 主窗口「重新运行初始化」：日志先 `main window ready`，再 `setup window ready`；截图目标为 setup 窗口；`settings.completedAt` 清空，主窗口关闭。
  - setup 窗口中自定义窗口控制按钮可见；窗口控制与目录选择 IPC 已改为按发送窗口定位（实现检查）。
- 打包版 `v0.1.3`（asar off）：隔离环境验证独立 setup 窗口 → 主窗口切换与重新初始化流程。

## 已知边界

- 初始化窗口是独立顶层窗口，不依附主窗口；重新初始化时主窗口会关闭，若直接关闭 setup 窗口则应用退出，下次启动仍进入初始化（历史对话/记忆保留）。
- 浏览器直接访问本地服务时仍显示页面内初始化页（没有 Electron 窗口壳时的兜底）。
- 其余功能与限制沿用 round-21 ~ round-23。
