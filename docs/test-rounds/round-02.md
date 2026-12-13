# 第 02 轮 · Claw 核心门面（UI 接入点）

- 日期：2026-12-13
- 目标：在传输层之上补出 UI 真正会用的门面——会话存储、调度、状态机、失败显形
- 结论：**门面可用**。确定性测试 32/32；核心级真实 e2e 12/12

---

## 1. 本轮新增

| 文件 | 作用 |
|---|---|
| `src/core/store.js` | 会话索引 + 事件投影落盘（JSON/JSONL） |
| `src/core/claw-core.js` | UI 门面：create/send/cancel/onEvent/list/resetSession |
| `src/core/index.js` | 统一导出 |
| `test/unit/store.test.mjs` | 存储层单测 |
| `test/integration/core.test.mjs` | 门面 × mock runtime 集成测试 |
| `scripts/e2e-core.mjs` | 走核心 API 的真实两轮 e2e |

## 2. 对外 API（UI 只依赖这些）

```js
const core = await ClawCore.create({ store, launch });
await core.start();

const conv = await core.createConversation({ title, cwd });
core.onEvent(conv.id, (event) => { /* 渲染 */ });

const { turnId, result } = core.send(conv.id, '你好', { model, approvalPolicy });
const outcome = await result;          // { ok, status, sessionId, text, error }
core.cancel(conv.id);                  // 取消本轮
await core.close();
```

事件词表沿用 `docs/PROTOCOL.md` 的翻译表，另加三个核心事件：

| 事件 | 时机 |
|---|---|
| `turn.started` | 一轮真正开始（已落库） |
| `turn.ended` | 一轮结束（含状态与错误，权威版本） |
| `session.lost` | resume 被拒，会话已不可续接 |
| `approval.decided` | 审批结论（含 `reason: policy-never / user / timeout`） |

## 3. 执行记录

### 3.1 确定性测试

```
node --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
→ tests 32, pass 32, fail 0, duration 1.34s
```

新增覆盖：会话创建/持久化重载、事件追加顺序、索引损坏退化、
状态机（idle/running/broken/failed）、排队串行、取消（含"取消请求早于 requestId"）、
审批 allow/never 两条路径、崩溃后状态、并发拒绝。

### 3.2 核心级真实 e2e

```
node scripts/e2e-core.mjs
→ ready in 1930ms
→ 第 1 轮 3365ms，第 2 轮 781ms（热进程）
→ 12/12 checks PASS
```

| 检查项 | 结果 |
|---|---|
| 第 1 轮完成 | PASS |
| session 由 Claw 生成（`claw-<uuid>`） | PASS |
| 第 1 轮后 idle 且 turnCount=1 | PASS |
| 有工具调用事件 | PASS |
| 工作目录出现 `core-notes.md` | PASS |
| 第 2 轮完成 | PASS |
| 两轮同一 session | PASS |
| 记得上一轮文件名 | PASS |
| 第 2 轮更快（热进程复用） | PASS（781ms vs 3365ms） |
| 第 2 轮后 turnCount=2 | PASS |
| 事件已落盘（36 条） | PASS |
| 会话列表可读 | PASS |

## 4. 本轮问题与修复

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 一轮结束后 UI 会收到**两份** `turn.ended` | 传输层翻译出一份、核心落库后又发一份 | 核心丢弃传输层 `turn.ended`，只发权威版本 |
| 2 | 紧接着发第二轮报 `CONVERSATION_BUSY` | `#active` 在 resolve 之后才清空，调用方恢复时仍看到"有轮次在跑" | 先清 `#active` 再 resolve |
| 3 | 测试套件跑一轮要 **601 秒** | 崩溃/超时路径没清 turn 定时器（600s），事件循环被挂住 | 统一 `finish()`：任何收尾路径都清 timer + 退订监听器；套件降到 1.3s |
| 4 | 取消"刚发出、还没拿到 requestId"的轮次无效，测试挂死 | `cancel` 只处理已有 requestId 的情况 | 打 `cancelRequested` 标记，`execute` 拿到 requestId 后补发 |

> 第 3 条是这一轮最有价值的发现：**测试跑得慢本身就是 bug**，不是环境问题。

## 5. 遗留与下一轮

1. **审批桥**：核心侧 allow/deny/timeout 三条路径已就绪，runtime 侧还没接 `ctx.approval`——下一轮做。
2. **restart 语义**：`core.restart()` 已实现但未测"崩溃后自动重启并 resume 同一会话"。
3. **模型目录**：UI 需要可选模型列表，目前由调用方硬编码。
4. **事件回放**：`store.readEvents` 可读，但 UI 重开时还没有"按会话重放"的接口。

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node scripts/e2e-core.mjs --report docs/test-rounds/artifacts/core-e2e-round-02.json
```
