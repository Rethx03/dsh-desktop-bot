# 第 08 轮 · Electron 壳与原型样式对齐（目标模式第 1 轮）

- 日期：2026-12-13
- 目标：Electron 壳；样式/排版对齐原型页面（八种消息下一轮）
- 结论：**壳跑通、样式对齐**。测试 72/72；窗口截图 `docs/imgs/ui-electron-v0.1.png`

---

## 1. 交付

| 文件 | 作用 |
|---|---|
| `electron/main.cjs` | 主进程：起本地服务（随机端口）+ 无边框窗口 + 窗口控制 IPC |
| `electron/preload.cjs` | 暴露 `window.clawShell`（最小化/最大化/关闭） |
| `electron/launch.mjs` | 启动器：清掉 `ELECTRON_RUN_AS_NODE` 再拉起 Electron |
| `scripts/seed-ui-demo.mjs` | 造一份演示数据（会话 + 一轮），供截图/验收 |
| `app/server.mjs` | 重构成 `startServer(options)`，CLI 与 Electron 共用 |

启动：

```powershell
node app/build.mjs
node electron/launch.mjs          # 真实链路
$env:CLAW_MOCK='1'; node electron/launch.mjs   # mock
```

验收截图可以用 `CLAW_CAPTURE=<png>` 让主进程加载后 `capturePage()` 自截并退出，不依赖人工截屏。

## 2. 样式对齐（对齐原型的 token，不是重画）

| 项 | 原型 | 现在的实现 |
|---|---|---|
| 窗口 | `#141416`，无边框圆角 | 同 |
| 侧栏 | 208px，`#0e0e10` | 同 |
| 强调色 | `#10a37f`（浅色 `#0c8c6d`） | 同（替换掉原来的蓝） |
| 标题栏 | 46px，自带窗口控制 | 同（`-webkit-app-region: drag`） |
| 输入框 | 14px 圆角卡片、22px 边距、右下发送键 | 同（图标发送键） |
| 消息 | 用户右对齐 `accent-soft` 气泡、bot 纯文本 | 由 claw-messages 渲染 |
| 字号/行高 | 13px / 1.5，Segoe UI Variable Text + 雅黑 | 同 |
| 默认主题 | 深色 | 同（浅色覆盖 `.app[data-theme=light]`） |

## 3. 踩的坑（都已修）

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | `npm i electron` 成功但二进制装不上 | `@electron/get` 走 Node fetch，本机对 GitHub/npmmirror 都 fetch failed（PowerShell 能下） | 直接用 `Invoke-WebRequest` 下 release zip，解压到 `node_modules/electron/dist`，写 `path.txt` |
| 2 | 启动报 electron.exe 不存在 | `path.txt` 带了 CRLF | 用 `WriteAllText` 写无换行内容 |
| 3 | ESM main 里 `import { app } from 'electron'` 失败 | Electron 的 ESM 入口把 `electron` 解析到了 node_modules 的启动器包 | 主进程改 CJS，`require('electron')` |
| 4 | `require('electron')` 仍拿不到 app | 终端继承了 `ELECTRON_RUN_AS_NODE=1`，Electron 退化成纯 Node | `launch.mjs` 复制 env 并删除该变量 |
| 5 | 动态 import 服务模块报 `ERR_UNSUPPORTED_ESM_URL_SCHEME` | Windows 绝对路径不是合法 ESM URL | `pathToFileURL()` 转换 |

## 4. 验证

- 全量测试 **72/72**（服务重构未破坏 CLI/API 行为）。
- `electron/launch.mjs` + `CLAW_CAPTURE` 实测：窗口加载、截图、退出，一条命令完成。
- 截图内容：标题栏（标题/状态/窗口键）、208px 侧栏（头像/新对话/会话/设置）、深色消息区（用户气泡、思考、工具卡、小动作）、卡片式输入框。

## 5. 下一轮

八种消息（plan / progress / summary / artifact / image / memory / agents / choice）对接后端事件：
协议帧 → runtime 产出 → core 转发 → claw-messages 渲染，逐个补。

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node app/build.mjs
& $node scripts/seed-ui-demo.mjs --data .tmp/ui-demo-data --mock
$env:CLAW_MOCK='1'; $env:CLAW_UI_DATA='.tmp\ui-demo-data'; $env:CLAW_CAPTURE='docs/imgs/ui-electron-v0.1.png'
& $node electron/launch.mjs
```
