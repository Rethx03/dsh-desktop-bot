# 验收：Claw 核心 + claw-runtime 链路

- 日期：2026-12-13
- 结论：**链路完整可用**，可作为工作区 UI 的接入底座
- 证据：确定性测试 51/51；核心 e2e 19/19；审批 e2e 7/7

---

## 1. 交付物

```
src/protocol/       线协议（命令构造 / 帧校验 / 事件翻译）
src/core/
  client.js         传输层：进程、握手、请求关联、超时与崩溃收敛
  store.js          产品态：会话索引 + 事件投影
  claw-core.js      UI 门面：调度、状态机、审批、模型目录、回放
  history.js        事件流 → 按轮次组织的视图
  launch.js         DSH 启动信息
runtime/            DSH profile bundle
  index.js          热进程 JSONL 服务端（流式、审批、模型目录）
  approval-bridge.js 审批状态机（可独立测试）
  cordis.patch.yml  profile 补丁层
scripts/            安装 profile / 三条 e2e
test/               单元 + 集成（mock runtime 驱动）
docs/               PROTOCOL.md、test-rounds/（逐轮审计）
```

## 2. 能力矩阵

| 能力 | 状态 | 证据 |
|---|---|---|
| 新会话建立 | ✅ | e2e 第 1 轮 |
| 会话续接（同进程热路径） | ✅ | 第 2 轮 1045ms vs 第 1 轮 2779ms |
| 会话续接（跨进程冷 resume） | ✅ | `core.restart()` 后第 3 轮仍在原 session |
| 流式文本 / 推理 | ✅ | `assistant.delta` / `reasoning.delta` |
| 工具调用与结果 | ✅ | `tool.started` / `tool.finished`（真实写文件） |
| 用量 | ✅ | `usage.reported`，回放可汇总 |
| 审批 | ✅ | allow / deny 两条真实路径；`allow_session`、超时、`rejectAll` 有单测 |
| 取消 | ✅ | 进行中与"刚发出未拿到 requestId"两种时序都覆盖 |
| 排队 | ✅ | 两会话串行、不交错 |
| 崩溃恢复 | ✅ | `crash_once`：崩溃 → 自动重启 → resume 同一 session |
| 模型目录 | ✅ | `core.listModels()` 返回 provider/model/推理档位 |
| 事件回放 | ✅ | `core.transcript()` 折叠成交互视图，工具状态正确 |
| 失败显形 | ✅ | resume 被拒 → `session.lost`，绝不静默新开会话 |

## 3. UI 接入点

```js
const core = await ClawCore.create({ store, launch: resolveLaunch() });
await core.start();

core.onEvent('*', render);                    // 实时事件
const conversation = await core.createConversation({ title, cwd });
const { result } = core.send(conversation.id, text, { model, approvalPolicy: 'ask' });
const outcome = await result;                 // 本轮结果
const transcript = await core.transcript(conversation.id); // 重开时回放
core.cancel(conversation.id);                 // 停止
```

事件词表见 `docs/PROTOCOL.md` §4；核心额外产出 `turn.started` / `turn.ended` /
`session.lost` / `approval.decided`。

## 4. 测试证据

| 层 | 数量 | 命令 |
|---|---|---|
| 单元 | 30 | `node --test "test/unit/*.test.mjs"` |
| 集成（× mock runtime） | 21 | `node --test "test/integration/*.test.mjs"` |
| 核心 e2e（真实模型） | 19 项检查 | `node scripts/e2e-core.mjs` |
| 审批 e2e（真实模型） | 7 项检查 | `node scripts/e2e-approval.mjs --decision deny` |

机器可读报告：`docs/test-rounds/artifacts/final-*.json`。

所有测试只使用仓库内目录（`.e2e-workspace/`、临时目录），不触碰系统文件。

## 5. 已知边界（明确不做）

| 边界 | 说明 |
|---|---|
| 追问卡 | DSH 的 `ctx.userQuestions` 未接；协议无 `question` 帧 |
| 多渠道 / 主动触达 | 属于 Claw 上层，不在本链路范围 |
| UI 本体 | 只提供门面，不提供组件 |
| 并发执行 | runtime 单并发，核心用队列串行化；多进程池未做 |
| 模型自动选择 | 目录可读，但发送仍需显式指定 |

## 6. 运行前置

1. DSH 0.3.0-rc.1（安装目录含 `DeepSeek Harness.exe`）。
2. `node scripts/install-profile.mjs` 创建 `clawdev` profile（base + 我们的 runtime）。
3. 桌面端已登录 DeepSeek 账号（复用登录态，不读凭据文件）。

Node 不在 PATH：用 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`。

## 7. 逐轮记录

| 轮次 | 内容 | 结果 |
|---|---|---|
| 01 | 协议 + 传输层 + runtime 首条闭环 | 18/18 · e2e 8/8 |
| 02 | ClawCore 门面 + 存储 + 调度 | 32/32 · e2e 12/12 |
| 03 | 审批桥 | 40/40 · 审批 7/7 ×2 |
| 04 | 崩溃恢复 + 事件回放 | 48/48 · e2e 17/17 |
| 05 | 模型目录 | 51/51 · e2e 19/19 |
| 终验 | 全量 + 双 e2e 复跑 | 51/51 · 19/19 · 7/7 |
