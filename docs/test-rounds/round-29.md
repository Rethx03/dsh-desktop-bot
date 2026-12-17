# Round 29：子 Bot 工作台、退出/恢复收尾与 v0.2.0 发布

- 日期：2026-12-17
- 结论：合入 PR #4（子 Bot 工作台与持久任务恢复），版本升到 `0.2.0`，并完成 v0.2.0 的 NSIS 安装版 / 便携版构建与发布验证。自动化 **278/278**；v0.2.0 打包版启动与公共更新源检查通过。
- 背景：子 Bot 工作台 PR 合并后，需要打包发布 `v0.2.0`；同时 v0.1.5 已建立公开 Release 与 electron-updater 自动更新链路，本轮一并验证新版本打包与更新通道。

## 改动

- 子 Bot 工作台（PR #4）：
  - 主 Bot 通过宿主工具创建、委派、追问、睡眠、唤醒、归档子 Bot；子 Bot 使用独立 DSH 会话，任务账本跨重启恢复，最多并行执行两个子任务。
  - 左侧子 Bot 列表与独立时间线、主会话可折叠回调卡、子 Bot 待审批在侧栏/主界面的提示与跳转；自动回调失败不再提供会误发上一条用户输入的通用「重试」。
- 退出、恢复与数据保留：
  - `ClawCore` 关闭使用共享 Promise，等待活动轮次事件落盘；Electron 正常退出与更新重启共用有序关闭流程（`electron/shutdown.cjs`）；runtime 忽略取消时由传输层超时终止；宿主被强杀后重启补写中断记录并保留已收到的回复。
  - 新增 `host_tool_request` / `host_tool_reply` 与 `child_notice`；宿主工具业务失败以 reject 返回，由 DSH 记录为工具错误。
  - 事件日志 8 MiB 分段；首次续写检查尾字节，避免半行日志吞掉重启后的首条事件；通知落盘后裁剪账本重复内容；设置中可检查并清理超过 24 小时、主/子历史均未引用的上传附件。
- 发布相关：
  - 版本升到 `0.2.0`；README 版本徽标、发布示例与最近测试记录引用更新到 round-29；`docs/RELEASE.md` 引用 round-29。
  - electron-builder 配置与打包脚本继续沿用；新增的 `electron/shutdown.cjs`、`runtime/host-tools.js`、`src/core/sub-bots.js`、`src/core/upload-cleanup.js` 均进入安装包。

## 验证

- `npm test`：**278/278** 通过，覆盖子 Bot 工作台、宿主工具、关闭/强杀恢复、分段日志、半行续写、附件清理等。
- 本地打包：`npm run package:win:all` 成功：
  - `DSH-Desktop-Bot-Setup-0.2.0-x64.exe`（122,853,639 字节）、`.blockmap`、`.sha256`、`latest.yml`（version 0.2.0）；
  - `DSH-Desktop-Bot-0.2.0-win32-x64.zip`（167,044,911 字节）与 `.sha256`；
  - 校验 Setup / 便携 zip 的 SHA-256 与各自 `.sha256` 一致；`resources/app-update.yml` 为公开仓库 `Rethx03/dsh-desktop-bot`（无 `private`）；新模块确认已入包。
- 打包版冒烟：解包版 `DSH Desktop Bot.exe` 以隔离数据目录启动成功，`version=0.2.0`，子 Bot 界面模块存在；启动自动检查公共更新源，此时最新 Release 仍为 v0.1.5，日志与关于页显示当前已是最新版本且未做降级。
- 远程发布：提交 `a1e0399` 与 tag `v0.2.0`（`1217fc9`）推送后，GitHub Actions `Release Windows installer`（run `50070629683`）全部步骤成功；Release `v0.2.0` 已发布，包含 `DSH-Desktop-Bot-Setup-0.2.0-x64.exe`、`.blockmap`、Setup `.sha256`、`latest.yml`、便携 zip 与 zip `.sha256`。
- 真实跨版本自动更新（公开更新源、无 `GH_TOKEN`、无 `CLAW_UPDATE_URL`）：
  - 从 GitHub Release 下载官方 `v0.1.5` Setup（SHA-256 校验通过）并静默安装。
  - 启动 v0.1.5 后自动发现 v0.2.0；日志显示走差分下载（Full 约 120 MB，To download 约 1 MB / 1%），完成后关于页显示「v0.2.0 已就绪」、按钮为「重启安装」。
  - 点击重启安装后日志记录 `quitAndInstall` → `--updated,/S,--force-run`；旧应用退出、NSIS 静默安装 v0.2.0（安装目录 `package.json` 版本为 0.2.0）、新进程以 `--updated` 启动并出现工作台窗口。
  - 验证结束后卸载 v0.2.0 测试安装并清理 updater 缓存与测试数据。

## 已知边界

- 子 Bot 在真实 DSH 模型上的完整闭环仍待进一步环境验证；本轮验证集中在自动化测试、打包与更新链路。
- 自动更新从 v0.1.5 起生效；v0.1.4 及更早版本的 Release 没有 `latest.yml` / electron-updater，需要手动安装 Setup（不能自动升级到 v0.2.0）。
- 默认不签名：SmartScreen 可能提示；未配置 `CSC_LINK` / `CSC_KEY_PASSWORD` 时更新签名校验跳过。
- 当前 DSH 沙箱 `release/` 为 Low integrity，本地验证使用 `.tmp/win-setup` 产物；正式发布由 CI 构建。
