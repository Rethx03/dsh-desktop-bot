# 第 21 轮 · 仓库审计与首次推送准备

- 日期：2026-12-15
- 目标：整理 git 仓库与提交记录，审阅即将提交的代码，并推送到 GitHub 远端。
- 结果：全量自动化测试 **182/182** 通过；Electron 在隔离环境下实际启动并加载工作台；
  审阅发现的功能/安全/隐私问题大部分已修复，尚未处理的遗留项见第 5 节。

---

## 1. 分支与提交

- 初始分支 `master` 改名 `main`；远端为空，首次推送直接创建 `origin/main`，不需要 force。
- 保留前 20 轮的分轮提交历史；本轮作为一次独立提交追加。
- 历史中残留的本地 Windows 用户名路径已通过重写提交历史清理；当前树同步脱敏。
  原历史只在本地备份，不推送到远端。

## 2. 审阅修复

- **DSH 探测**：纯 Node 无法穿透 `resources/app.asar`；非 Electron 环境改为校验
  `app.asar` 文件与 exe 存在，修复浏览器/CLI 模式下 `/api/setup/probe` 和 `resolveDshCmd` 失败。
- **附件-only 发送**：`prompt` 为空但带附件时，客户端与服务端都允许发送；`body.text`
  缺省归一化为空字符串。纯空消息仍返回 400。
- **事件路径穿越**：`/api/conversations/:id/events` 必须命中已存在的会话；
  store 仅接受 `conv-[A-Za-z0-9-]+` 形式的 ID，拒绝 `..%2f` 之类编码穿越。
- **本地服务边界**：只接受回环 `Host`，带 `Origin` 的请求必须同源，阻止 DNS rebinding
  和跨站简单请求；静态与附件响应加 `nosniff`。仍没有调用方认证，见第 5 节。
- **持久化安全**：`settings.json`、`memory.json`、会话 `index.json` 改为同目录临时文件 +
  fsync + 原子替换；无法解析的文件先移到 `.corrupt-<时间>` 备份，不再在下一次保存时静默覆盖。
  事件日志改为逐行解析，损坏行被跳过，可读前缀保留。
- **工作区边界**：`isInside` 修正对 `..` 前缀子目录的误判；仓库内以 `..` 开头的子目录
  不能再绕过“工作区不能放源码仓库”的检查。
- **测试隔离**：测试预加载把 `DSH_HOME` 指向隔离目录，清掉继承的 `CLAW_*` 变量，
  移除可指向任意目录的 `DSH_DESKTOP_BOT_TEST_TMP` 覆盖；重定向 Windows `HOMEDRIVE`/`HOMEPATH`。
- **Electron 加固**：`sandbox: true`；禁止离开本地工作台，外部 http(s)/mailto 链接交给系统浏览器；
  新窗口一律拒绝。
- **附件类型**：上传的 `.html` / `.js` 不再以可执行 MIME 内联回读，落盘为 `.bin` 并按
  `application/octet-stream` + `nosniff` 返回。

## 3. 验证

- `npm test`（含 `pretest` UI 构建）→ **182/182**；覆盖新增的 asar 探测、无文字附件发送、
  Host/Origin 拒绝、事件穿越拒绝、损坏文件备份与事件日志坏行恢复、上传类型隔离。
- `npm test` 在隔离环境完成；未读取真实 profile、未操作真实用户目录。
- Electron 在隔离 `HOME`/`DSH_HOME`/`CLAW_UI_DATA` 下实际启动：
  preload 的 `window.clawShell` 可用、`fetch('/api/state')` 通过 Host/Origin 校验、
  工作台正常渲染并截图。

## 4. 仓库整理

- `.gitignore` 补充 `.env*`、私钥/证书、`.dsh/`、系统缩略图文件，避免误提交凭据与本地状态。
- `pretest` / `pretest:integration` 先构建 UI，保证干净 clone 直接 `npm test` 可运行。
- `package.json` 的本地 vendor 依赖（`vendor/*.tgz`）纳入提交，安装不再依赖仓库外的 `lib/`。

## 5. 已知遗留（未在本次推送中修复）

- **本地 API 调用方认证**：Host/Origin 防护挡不住本机非浏览器客户端；共享机器上，其他本地用户/进程
  仍可调用 `/api/*`，且 setup 接口在初始化完成后仍可指定任意 `installRoot` 并触发 runtime 启动。
  建议加每次启动随机 token（Electron 经 URL fragment 传给页面，所有 `/api/*` 校验），
  并在完成后收紧 setup 接口。个人单用户机器风险显著较低，但公开部署前应补上。
- **「自动执行」权限档位语义**：当前映射到 DSH `approval_policy=never`，而 DSH 的 `never`
  是“自动拒绝所有需要审批的操作”，不是自动放行；`ClawCore` 也在该策略下直接拒绝。
  需要改为 host/runtime 侧自动放行，或把 UI 改名为真实语义。建议公开前定稿。
- **vendor 许可**：`vendor/blobmark-0.4.0.tgz` 元数据为 `private: true` 且 `UNLICENSED`；
  若仓库要公开或再分发，需先确认版权与许可。`claw-messages` 为 MIT。
- **其他低优先级项**：事件追加失败目前被核心吞掉；after-turn 观察文本会进入 episode 摘要；
  首次轮转失败后已存 handoff 不会重放；`scripts/install-profile.mjs` 的 profile 参数未校验且经 shell 调起；
  “记住…”可保存明文凭据；请求体无上限、工作区校验仍是词法检查；未加 CSP；
  直接 `node --test` 绕过隔离预加载。
