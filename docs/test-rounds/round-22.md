# Round 22：引导页一键安装 Profile（v0.1.1）

- 日期：2026-12-15
- 结论：引导页可直接调用本机 DSH CLI 创建专用 profile 并挂载 runtime；自动化 **190/190**；真实 DSH 0.3.0-rc.2（隔离 `DSH_HOME`）与打包版 UI 均通过；版本 `v0.1.1`。
- 目标：新环境首次启动不再必须手动运行 `scripts/install-profile.mjs` 才能准备 profile。

## 实现

- 新增 `src/core/profile-installer.js` 共享安装器，直接执行
  `DeepSeek Harness.exe --expose-internals <cli.js> plugin --profile <name> add <runtimeDir>`（`execFile`，不经过 shell）：
  - 新 profile 由 DSH 自动初始化为 base + runtime；
  - 拒绝 `desktop`、DSH 内置模板名（`web`/`headless`/`acp`/`sdk` 等），以及 `node_modules`、前导 `-`/点、Windows 保留设备名；
  - 已有 profile 只在已声明 runtime（或手动脚本 `allowExisting`）时修复，不修改无关 profile；
  - 安装后校验依赖声明、runtime bundle、链接与“runtime 指向当前应用”的目标；必要时补 runtime bundle；
  - 失败时清理本次新建的半成品 profile，错误信息优先取 stderr/实际原因；同一名称可直接重试。
- `src/core/dsh-discovery.js`：
  - DSH 安装预检要求 `resources/runtime/.../pnpm/bin/pnpm.mjs`，不完整安装不再被检测或用于安装；
  - profile 就绪要求依赖、bundle、链接及当前 runtime 目标同时满足（并排新旧解压目录时不会静默使用旧 runtime）；
  - 新增内置模板名/可安装名校验，默认选择排除保留的 `desktop`。
- `app/server.mjs`：
  - 新增 `POST /api/setup/install-profile`，仅初始化未完成时可用，带单并发锁与 root 预检；
  - 探测/完成初始化也拒绝 `desktop`，并使用当前 runtime 目标校验 profile。
- `app/public/`：引导页新增“一键安装 Profile”按钮与进行中/成功/错误状态；检测、安装、探测、初始化之间加互斥；更新提示文案。
- `scripts/install-profile.mjs` 复用共享安装器；README、`docs/RELEASE.md` 同步更新。

## 验证

- `npm test`（含 `pretest` UI 构建）：**190/190**。
- 真实 DSH CLI（0.3.0-rc.2）隔离 lab：
  - 新 profile `realclaw`：base + runtime，链接与目标校验均 ready；真实用户 `DSH_HOME` 未改动；
  - 损坏的 runtime（无效 `cordis.patch.yml`）：错误包含 `YAMLParseError` 实际原因，新 profile 被清理（`rolledBack=true`），同名重试成功；
  - 新 profile `web` 被内置模板规则拒绝；
  - 不完整安装（如缺少 pnpm/ICU 的目录）被忽略，不再自动选中。
- 打包版 `v0.1.1`（asar off；隔离 HOME/APPDATA/DSH_HOME）：
  - 引导页先用 `web` 触发拒绝并恢复按钮，再用 `pkg-smoke` 一键安装成功；随后“检测并读取模型”返回 1 个模型；
  - profile 的 runtime 依赖指向包内 `resources/app/runtime`。

## 已知边界

- 本地 API 仍无调用方认证（沿用 round-21 的遗留）；权限档「自动执行」、vendor 许可等待办仍见 round-21。
- 内置模板名列表基于 DSH 0.3.0-rc.2，DSH 升级后需同步。
- 自动检测只覆盖常见安装位置；自定义路径（例如本机的 `D:\DeepSeek Harness`）需要手动填写。
- 本应用只清理“本次新建且安装失败”的 profile；已有 profile 和用户数据不会被自动删除。
