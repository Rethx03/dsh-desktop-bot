# 第 20 轮 · 应用更名与首次启动初始化

- 日期：2026-12-15
- 需求：应用名改为 DSH Desktop Bot；首次启动要有一个初始化引导，用来配置
  DSH 路径、profile、默认工作区（用户目录下 `.dsh-desktop-bot-worker`）等路径，
  以及初始主题；同时清掉启动代码中的写死路径。
- 结果：自动化测试 **177/177** 通过；Electron 在隔离 HOME/DSH 环境下实际启动并截到初始化页。

---

## 1. 应用名

- `package.json` 的 `productName` / `description`、Electron `app.setName`、窗口标题、
  页面 `<title>`、初始化页标题和 README 全部使用 **DSH Desktop Bot**。
- `ClawCore` / `claw-runtime` / `clawdev` / `@claw/dsh-runtime` 等历史内部命名保留，
  避免破坏已有 DSH profile、协议和代码 API；README 已注明这一边界。

## 2. 路径与配置

- `src/core/paths.js`：系统数据目录仍为平台应用数据目录下的 `DSH Desktop Bot/data`；
  默认工作区改成 `~/.dsh-desktop-bot-worker`，并导出 `DEFAULT_WORKSPACE_DIRNAME`。
- 初始化向导和设置页保存 `settings.dsh.installRoot`、`settings.dsh.profile`、
  `settings.workspace`、`settings.theme`、`settings.permission`、`selfFeedback`、
  `settings.model`；启动时用这些值解析 runtime，不再固定 DSH 安装路径、profile 或工作区。
- `CLAW_UI_DATA` 现在同时决定 Electron 的 userData 目录：
  `<CLAW_UI_DATA>/.electron-user-data`。既方便测试隔离，也避免应用缓存固定写到真实用户目录。

## 3. 首次启动引导

- 首次启动（或「设置 → 关于 → 重新运行初始化」）显示 `setup-screen`：
  DSH 自动检测/手动填写、profile 校验、模型探测、默认工作区、默认模型、权限模式、
  自发反馈和主题（深色/浅色）。
- 完成初始化之前 `/api/models` 等接口返回 `409 CLAW_SETUP_REQUIRED`；
  完成后写入 `settings.json`、启动选定 DSH runtime，再进入工作台。
- 重置初始化只清 `setup.completedAt`，不删除用户数据。

## 4. 验证

- 全量自动化测试（隔离 HOME）：
  `node --import ./test/support/isolated-env.mjs --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"` → **177/177**。
- `test/integration/setup.test.mjs` 覆盖：自动检测 DSH、校验 profile、错误安装路径、
  profile 缺失、模型读取、工作区不能位于源码仓库、主题/权限/工作区落盘、
  跨重启持久化、`setup/reset`。
- Electron 实拍（隔离环境）：
  ![首次启动初始化引导](../imgs/ui-setup-wizard-v0.1.png)

  图中可见：自动检测到临时 DSH 安装目录、`clawdev` profile 就绪、
  工作区预填 `<隔离用户主目录>/.dsh-desktop-bot-worker`、数据目录在隔离目录，
  产品标题为 DSH Desktop Bot。

## 5. 安全

- 测试脚本通过 `test/support/isolated-env.mjs`（`--import`）把
  `HOME` / `USERPROFILE` / `APPDATA` / `TEMP` 固定到仓库外同级的
  `.tmp/test-isolated-*` 假用户目录；不再触碰真实用户目录。
- 本轮引导页验证的临时 DSH 安装、profile、应用数据与截图全部位于 D 盘 `.tmp`；
  未对真实用户目录做递归或删除操作。
