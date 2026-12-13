# Claw Desktop Bot

Claw 是一个桌面助手；它不自己养 agent 内核，而是把 DeepSeek Harness（DSH）当执行引擎：
**Claw 核心**通过一条 JSONL stdio 协议驱动 profile 里的 **claw-runtime**，runtime 在 DSH 进程内
负责建会话、跑一轮、把过程翻译成帧。

```
工作区 UI ──► Claw 核心 (src/core) ──stdin/stdout JSONL──► claw-runtime (runtime/) ──► DSH 内核
                    │                                              │
                    └─ 会话/事件（产品态）                           └─ 工具/沙箱/模型/凭据（执行态）
```

## 目录

```
src/protocol/     线协议：命令构造、帧解析、事件翻译（唯一协议真相源）
src/core/         传输层：RuntimeClient（起停进程、握手、关联请求、超时收敛）
runtime/          DSH profile bundle：热进程 JSONL 服务端
scripts/          安装 profile、真实链路 e2e
test/             单元测试（协议）+ 集成测试（client × mock runtime）
docs/PROTOCOL.md  线协议规格
docs/test-rounds/ 每轮测试记录（审计用）
```

## 已跑通

- ✅ 热进程：一个 runtime 进程连续处理多轮，第二轮不再冷启动
- ✅ 会话续接：Claw 生成 `session_id`，runtime 依据存在性 create / resume
- ✅ 真实工具调用：模型调用 `write` 工具落盘，帧里能看到 `tool_call` / `tool_result`
- ✅ 失败显形：resume 被拒、进程崩溃、握手超时、非法帧都有明确错误码，不静默降级
- ✅ 确定性测试：18 个用例跑在 mock runtime 上，不花钱、不碰系统文件

## 快速开始

DSH 自带的 Node 在安装目录里，不在 PATH 上：

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"

# 1. 安装 runtime 到 clawdev profile（幂等）
& $node scripts/install-profile.mjs

# 2. 确定性测试
& $node --test "test/unit/*.test.mjs" "test/integration/*.test.mjs"

# 3. 真实链路（会调用模型，约 6 秒）
& $node scripts/e2e-real-runtime.mjs --report docs/test-rounds/artifacts/e2e-latest.json
```

真实链路默认用 `deepseek-account` + `deepseek-flash`（复用桌面端登录态）。
换模型：`$env:CLAW_E2E_PROVIDER` / `$env:CLAW_E2E_MODEL`。

## 已知边界

| 边界 | 现状 | 下一步 |
|---|---|---|
| 审批 | 协议有 `approval` 帧与 `approval_reply`，runtime 尚未注册 answerer，能力位为 `false` | 接 DSH `ctx.approval` |
| 并发 | 单进程单轮，第二个 `execute` 回 `CLAW_BUSY` | 多会话调度 |
| 模型 | 必须由 host 显式传入；runtime 不猜默认值 | 模型目录 + 选择器 |
| 追问卡 | 协议未定义 | 与审批同一套桥 |

## 约束

- runtime 不从 npm 安装 `@deepseek-ai/*`：profile 的 `node_modules` 里没有它们，
  运行时会从 DSH 安装目录以绝对 `file://` URL 动态导入（Electron 的 asar 支持）。
  这是 profile 插件的硬约束，改动 `runtime/index.js` 时不要换成 bare import。
- 测试一律使用 `.e2e-workspace/` 等仓库内目录，禁止指向系统目录。
