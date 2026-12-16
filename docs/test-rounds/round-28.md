# Round 28：Windows 安装版（NSIS）与自动更新（v0.1.5）

- 日期：2026-12-16
- 结论：为 Windows 发布补上 electron-builder NSIS 安装包与 electron-updater 自动更新；版本升到 `0.1.5`；新增 tag 触发的 GitHub Release workflow。自动化 **251/251**；真实构建出 Setup，并在本机完成静默安装、启动检查、后台下载、重启安装、重新拉起与卸载验证。
- 背景：v0.1.0～v0.1.4 只有手工打包的便携版 zip；用户需要标准 Setup、安装/卸载、自动更新以及可重复的远程发布方式。

## 改动

- 依赖与版本：新增 `electron-builder@^26.18.0`（dev）与 `electron-updater@^6.8.11`（运行依赖）；版本升至 `0.1.5`，补充 author/homepage/repository。
- 安装包构建：
  - 新增 `electron-builder.yml`：`asar: false`；NSIS 辅助安装向导、默认按当前用户安装、可选所有用户、允许修改安装目录、开始菜单/桌面快捷方式、卸载项、进度与确认页；保留中文环境。
  - `publish` 指向 GitHub `Rethx03/dsh-desktop-bot`（仓库已改为 public，不设置 `private`）；同时生成 `latest.yml`、`.blockmap` 和 `app-update.yml`。
  - 新增 `scripts/package-setup.mjs`：构建 UI → 在 `.tmp/win-setup/` 跑 electron-builder → 校验 `latest.yml` 版本和安装包名 → 生成 Setup SHA-256 → 复制 Setup / `.blockmap` / `.sha256` / `latest.yml` 到 `release/`。
  - 原便携版脚本改为 `scripts/package-portable.mjs`（`npm run package:portable`）；`npm run package:win` 现在是 NSIS 安装版，`npm run package:win:all` 同时构建两者。
  - 构建脚本把 NSIS 中间产物放到 `.tmp/win-setup` 再复制到 `release/`：当前 DSH 沙箱把仓库根目录标为 Low integrity，直接从 `release/` 生成/运行 NSIS 会因临时文件写入失败而弹出 `NSIS Error`。
- 自动更新：
  - 新增 `electron/update-controller.cjs`：封装 electron-updater 事件为 `disabled/idle/checking/available/downloading/downloaded/not-available/error/installing` 状态；自动检查、自动下载、退出时自动安装；支持 `CLAW_UPDATE_URL`（generic 更新源）与 `CLAW_DISABLE_UPDATE=1`。
  - `electron/main.cjs`：启动时初始化 updater，打开工作台时自动检查；下载完成显示系统通知，点击打开「设置 → 关于」；安装时调用 `quitAndInstall(true, true)`（NSIS 静默安装并重启）；增加 EPIPE 保护，避免关闭的 stdout/stderr 让 Electron 主进程弹出未捕获异常。
  - `electron/preload.cjs` 暴露 `getUpdateState` / `checkForUpdates` / `installUpdate` / `onUpdateState` / `onOpenSettings`。
  - 设置 → 关于新增「版本更新」行：显示检查中、已是最新、下载百分比、已就绪、检查失败（悬浮显示原因）等状态；按钮按状态切换为「检查更新 / 重新检查 / 重试 / 重启安装」；安装前确认，若当前有对话正在运行会特别提示。
- 发布：
  - 新增 `.github/workflows/release.yml`：推送 `v*` tag 时校验 tag 与 `package.json` 版本一致、跑测试、构建 Setup + 便携版，校验产物后用 `gh` 先建 draft、上传全部资产再发布。
  - 支持通过 `CSC_LINK` / `CSC_KEY_PASSWORD` secrets 签名；未配置时明确跳过签名。
- 文档：README 增加安装版快速启动、自动更新与发布说明；`docs/RELEASE.md` 重写为安装版/便携版通用说明；补充已知边界。

## 验证

- `npm test`：**251/251**（新增 `update-controller` 7 项单测：自动下载状态、已是最新、检查失败、无事件兜底、开发环境禁用、更新源覆盖/禁用、安装失败恢复；静态页断言版本更新行）。
- 构建：`npm run package:win` 成功；产物为 `DSH-Desktop-Bot-Setup-0.1.5-x64.exe`（117.1 MB）、`.blockmap`、`.sha256`、`latest.yml`；解包检查确认 `resources/app` 含 `electron/update-controller.cjs`、`runtime/`、生产 `node_modules`（`electron-updater`、`yaml` 及传递依赖），`resources/app-update.yml` 指向公开仓库 `Rethx03/dsh-desktop-bot`，README/README-RELEASE 随包分发。
- 便携版：`npm run package:portable` 成功，产出 `DSH-Desktop-Bot-0.1.5-win32-x64.zip`（159.3 MB）与 `.sha256`；已确认 `.github`、`electron-builder.yml`、`package-lock.json` 不再进入便携包。
- 真实安装：从 `.tmp/win-setup` 静默执行 Setup（`/S`）→ 安装到 `%LOCALAPPDATA%\Programs\DSH Desktop Bot`；开始菜单与桌面快捷方式、卸载项（`DSH Desktop Bot 0.1.5`）均出现。
- 真实自动更新（本地 generic feed，`CLAW_UPDATE_URL=http://127.0.0.1:8877/`）：
  - 安装版以隔离数据目录启动，启动即拉取 `latest.yml`；feed 为 0.1.5 时状态显示「已是最新版本」，版本显示 0.1.5。
  - 将 feed 切到 0.1.6 后点「重新检查」：找到版本并下载（因测试 feed 未放旧版 blockmap，按预期回退完整下载），状态变为「v0.1.6 已就绪」、按钮变为「重启安装」。
  - 点击「重启安装」：日志记录 `quitAndInstall` → `--updated,/S,--force-run`；原应用退出、NSIS 静默安装、新进程带 `--updated` 重新启动并显示工作台。测试用更新包是 0.1.5 安装包改名 0.1.6，因此重启后版本号仍为 0.1.5；验证的是下载、校验、安装、重启链路。
  - 卸载：`Uninstall DSH Desktop Bot.exe /currentuser /S` 移除安装目录、快捷方式和卸载项；测试产生的 updater 缓存已清理。
- 发现并修复的问题：从后台脚本启动安装版时 stdout 管道关闭，electron-updater 日志触发 `EPIPE` 并弹出「A JavaScript error occurred in the main process」。修复后同样方式启动不再报错，自动检查正常完成。
- 远程发布：main 推送 `6309ea9` 并推送 `v0.1.5` tag 后，GitHub Actions `Release Windows installer`（run `49777621908`）全部步骤成功；Release `v0.1.5` 已发布，包含 Setup、`.blockmap`、Setup `.sha256`、`latest.yml`、便携 zip 与 zip `.sha256`。
- 公共更新源：使用公开 `app-update.yml` 的打包版（未设置 `GH_TOKEN`，也未设置 `CLAW_UPDATE_URL`）启动时成功读取 GitHub Release 的 `latest.yml`，日志确认最新版本为 `0.1.5`，关于页显示「已是最新版本」。

## 已知边界

- 仓库已改为 public：安装版自动更新直接读取 GitHub Releases，无需额外配置；仅 private fork 或内部镜像需要客户端提供只读 `GH_TOKEN` / `GITHUB_TOKEN`，或通过 `CLAW_UPDATE_URL` 指向可访问的 generic 更新源。
- 默认不签名：SmartScreen 可能提示；`app-update.yml` 没有 publisherName 时 electron-updater 跳过更新签名校验。配置 `CSC_LINK` / `CSC_KEY_PASSWORD` 后可做 Authenticode 签名。
- GitHub Actions 发布与公共更新源检查已跑通（run `49777621908`）；本地安装/更新验证在 `.tmp` 中进行。
- 更新端到端测试复用同一 0.1.5 安装包作为 0.1.6 payload，未验证真实跨版本应用代码差异；跨版本升级仍需后续 v0.1.6 发布后验证。
- 自动更新只适用于安装版；便携版仍需手动下载新 zip。卸载保留 `%APPDATA%\DSH Desktop Bot\data` 与 DSH profile，但 profile runtime 指向被移除的应用目录，需重新安装或重新初始化。
- 当前 DSH 沙箱的 `release/` 目录是 Low integrity：直接运行从 `release/` 复制的 Setup 会触发 NSIS 临时文件错误；本地验证请运行 `.tmp/win-setup/` 中的产物，正式发布包由 CI 在普通环境构建。
- 全量测试首轮出现一次既有 `core.test.mjs`「close 时排队中的轮次」`waitFor` 超时（3 秒级时序抖动），该项单独运行与后续全量复跑均通过；本轮未修改该用例。
