# 第 03 轮 · 审批桥接通

- 日期：2026-12-13
- 目标：把 DSH 的 `approval/request` 接到 Claw 的审批帧上，让"允许/拒绝"真正生效
- 结论：**接通**。桥单元测试 8/8；真实审批 e2e 7/7（deny 与 allow 各一轮）；全量测试 40/40

---

## 1. 机制（这轮才真正搞清楚的）

DSH 的审批不是一个弹窗，而是一条**瀑布（waterfall）**：

```
工具需要提权
  → ctx.approval.request({agent, toolName, callId, reason, signal})
  → 策略检查：session 的 approval/policy 是 never 就直接 rejected，不进瀑布
  → ctx.waterfall(scopeTarget(agent), 'approval/request', req, () => 'unavailable')
  → 应答者返回封闭词表：allowed-once | rejected | cancelled | unavailable
  → 只有 allowed-once 才是放行
```

三个关键事实：

1. **策略在瀑布之前**：`never` 时连应答者都不会被调用。所以"关掉审批"和"拒绝审批"是两条不同的路径。
2. **没有应答者 = fail closed**（`unavailable`）。这也解释了第 01 轮里 `SANDBOX_ESCALATION_UNAVAILABLE` 的来源。
3. **应答者必须注册成 `global`**：事件带 scope 过滤，普通监听器可能收不到；`{ global: true }` 才能稳定接管。

## 2. 本轮交付

| 文件 | 作用 |
|---|---|
| `runtime/approval-bridge.js` | 纯状态机：发帧、等回复、超时/取消/`allow_session` 记忆；不依赖 DSH |
| `runtime/index.js` | 注册 waterfall 应答者、按轮次下发策略、`approval_reply` 分发 |
| `test/unit/approval-bridge.test.mjs` | 8 个确定性用例 |
| `scripts/e2e-approval.mjs` | 真实链路触发审批（支持 `--decision` / `--report`） |

## 3. 执行记录

### 3.1 决策映射

| 宿主决策 | DSH 结果 | 效果 |
|---|---|---|
| `allow` | `allowed-once` | 本次放行，下次再问 |
| `allow_session` | `allowed-once` + 记住本会话 | 本会话后续审批不再打扰 |
| `deny` | `rejected` | 工具失败，模型继续 |
| 超时 / 无宿主 | `rejected` | fail closed |

### 3.2 单元测试

```
node --test test/unit/approval-bridge.test.mjs
→ 8/8，147ms
```

覆盖：帧字段完整、allow/deny、`allow_session` 只记本会话、超时、取消信号、
重复/迟到回复、`rejectAll`、未知决策按拒绝。

### 3.3 真实审批 e2e

**deny 路径：**

```
tool.started         pwsh
approval.requested   pwsh
[host] approval: tool=pwsh summary="escalate sandbox to danger-full-access: …"
approval.decided     deny/user
tool.finished        SandboxEscalationError
turn.ended           completed
→ 7/7 PASS
```

**allow 路径：**

```
approval.decided     allow/user
tool.finished        tool          ← 命令真实执行
turn.ended           completed
→ 7/7 PASS
```

### 3.4 回归

```
全量单元 + 集成：40/40，1.28s
核心级 e2e：12/12（第 2 轮 1468ms vs 第 1 轮 5005ms）
```

## 4. 本轮问题与修复

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 未知决策被当成放行 | `reply()` 把所有非 `deny` 都映射为 `allowed-once` | 只有 `allow` / `allow_session` 放行，其余一律 `rejected` |
| 2 | 应答者可能收不到事件 | 瀑布带 scope 过滤 | 注册时加 `{ global: true }` |

> 第 1 条是白盒审出来的：默认"未知即允许"在安全相关的岔路上一定是错的。

## 5. 遗留与下一轮

1. **追问卡**：`ctx.userQuestions` 与审批同构，可以复用这套桥；协议需要加 `question` / `question_reply` 帧。
2. **restart 语义**：崩溃后自动重启并 resume 同一会话（已有 `restart()`，未测）。
3. **模型目录**：UI 的模型选择器需要可选列表。
4. **事件回放**：UI 重开时按会话恢复对话。

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node scripts/e2e-approval.mjs --decision deny  --report docs/test-rounds/artifacts/approval-deny-round-03.json
& $node scripts/e2e-approval.mjs --decision allow --report docs/test-rounds/artifacts/approval-allow-round-03.json
```
