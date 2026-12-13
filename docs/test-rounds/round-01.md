# 第 01 轮 · Claw 核心 + claw-runtime 首条闭环

- 日期：2026-12-13
- 目标：搭出工程化仓库骨架，实现线协议、Claw 传输层与 DSH 热进程 runtime，并跑通「新会话 → 工具调用 → 续接」
- 结论：**链路闭合**。确定性测试 18/18；真实链路 8/8

---

## 1. 环境

| 项 | 值 |
|---|---|
| DSH | 0.3.0-rc.1（`%LOCALAPPDATA%\Programs\DeepSeek Harness`） |
| Node | v24.22.3（DSH 自带，不在 PATH） |
| Profile | `clawdev`（`dsh-base` + `@claw/dsh-runtime`） |
| 模型 | `deepseek-account / deepseek-flash`（复用桌面端登录态） |
| 工作区 | `.e2e-workspace/`（仓库内，测试每轮重建） |

## 2. 本轮交付

| 文件 | 作用 |
|---|---|
| `docs/PROTOCOL.md` | 线协议规格（帧、命令、时序规则、错误码） |
| `src/protocol/index.js` | 命令构造 / 帧校验 / 事件翻译 |
| `src/core/client.js` | RuntimeClient：起停、握手、请求关联、超时与崩溃收敛 |
| `src/core/launch.js` | DSH 启动信息解析 |
| `runtime/index.js` | 热进程 JSONL 服务端（agents.create/resume、流式转发） |
| `runtime/cordis.patch.yml` | profile bundle 补丁层 |
| `scripts/install-profile.mjs` | 幂等安装 profile bundle |
| `scripts/e2e-real-runtime.mjs` | 真实链路两轮 e2e + JSON 报告 |
| `test/` | 协议单测 + client × mock 集成测试 |

## 3. 执行记录

### 3.1 确定性测试

```
node --test "test/unit/*.test.mjs" "test/integration/*.test.mjs"
→ tests 18, pass 18, fail 0, duration 1.2s
```

覆盖：帧校验、事件翻译、命令构造、happy path、resume 被拒、进程崩溃、取消、
并发拒绝、握手超时、审批回调、非法帧隔离、关闭后拒绝。

### 3.2 真实链路 e2e

```
node scripts/e2e-real-runtime.mjs
→ ready after 1916ms
→ 第 1 轮：session.bound 18ms → tool.started 2456ms → turn.ended completed 3121ms
→ 第 2 轮：session.bound 0ms → turn.ended completed 579ms
→ 8/8 checks PASS
```

| 检查项 | 结果 |
|---|---|
| 第 1 轮完成 | PASS |
| 第 1 轮返回同一 session | PASS |
| 第 1 轮有工具调用 | PASS |
| 工作目录出现产物 | PASS（`e2e-notes.md`） |
| 第 2 轮完成 | PASS |
| 第 2 轮仍是同一 session | PASS |
| 第 2 轮记得上一轮文件名 | PASS |
| 第 2 轮明显快于第 1 轮（热进程复用） | PASS（579ms vs 3121ms） |

## 4. 问题与修复（本轮）

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | `cmd.exe` 找不到 dsh.cmd | `execFileSync` 二次转义把引号写进了路径 | 改用 `execSync` 拼接命令 |
| 2 | 首轮 execute 立即 `CLAW_EXECUTION_FAILED` | resume 不存在的会话抛 `SessionPersistenceNotFoundError`，判定条件只认 `SESSION_QUERY_SESSION_NOT_FOUND` | `isSessionNotFound` 增加 name/code 判定，且**只认明确信号**（避免把真损坏当新会话） |
| 3 | profile 启动报 `permission` 行未激活 | bundle 补丁把 approval 全局设为 `never`，与 sandbox 默认值对不上任何 preset | 删掉全局 approval 覆盖，审批姿态改为按轮次下发 |
| 4 | 首轮 `MISSING_CREDENTIAL`（deepseek-official） | base 默认模型是 API-key provider | host 显式传 `model: {provider: deepseek-account, id: deepseek-flash}` |
| 5 | mock runtime 语法错误 | PowerShell 读写 UTF-8 文件把中文写坏 | 约定：中文文件只用编辑器/写入工具改，不用 PowerShell 回写 |

## 5. 遗留与下一轮

1. **审批桥**：协议与测试已就位（`approval` / `approval_reply`），runtime 尚未接 `ctx.approval`。
2. **Claw 核心 facade**：`src/core` 目前只有传输层，缺会话存储与「谁调度哪一轮」的控制器（UI 接入需要）。
3. **并发**：当前单轮串行；多会话需要进程池或 runtime 内并发调度。
4. **模型目录**：host 需要 `models` 能力发现（参考 DSH `--models`）。

## 6. 复跑方式

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node scripts/install-profile.mjs
& $node --test "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node scripts/e2e-real-runtime.mjs --report docs/test-rounds/artifacts/e2e-round-01.json
```
