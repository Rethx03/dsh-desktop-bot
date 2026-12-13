# 第 04 轮 · 崩溃恢复与事件回放（目标模式第 6 轮）

- 日期：2026-12-13
- 目标：让"进程挂了"不改变会话身份；让 UI 重开时能从事件流还原对话
- 结论：都做到了。全量测试 48/48；核心 e2e 17/17（含一次真实冷恢复）

---

## 1. 崩溃恢复

### 语义

| 阶段 | 行为 |
|---|---|
| 进程内崩溃 | 本轮 `result` 收敛为 `CLAW_RUNTIME_EXIT`，会话状态 `failed` |
| 下一次 `send` | 核心检测到 runtime 不存活 → 自动拉起新进程 → **用同一个 `session_id` resume** |
| resume 失败 | 按既有规则整轮失败，绝不新开会话 |

### 证据（mock 的 `crash_once` 模式）

```
第一次 send → CLAW_RUNTIME_EXIT（进程自杀）
第二次 send → 自动重启 + resume → ok，session_id 与崩溃前完全一致
```

### 真实冷恢复（e2e）

第 2 轮结束后 `core.restart()` 杀掉 runtime 进程，第 3 轮重新起进程：

```
PASS  重启后仍能完成
PASS  重启后 resume 同一 session  (claw-f0158bbf-…)
PASS  重启后记忆仍在  (core-notes.md)
```

## 2. 事件回放

新增 `src/core/history.js`（纯函数）：

```js
const transcript = await core.transcript(conversationId);
// { turns: [{ turnId, prompt, status, assistantText, tools[], usage, error }] }
const recent = await core.history(conversationId, 20);
```

- `buildTranscript` 把事件流折叠成**按轮次组织的视图**，未结束的轮次保持 `running`，`session.lost` 标记当前轮。
- `recentTurns` 截断首屏，`totalUsage` 汇总用量。
- 回放只依赖落盘事件，不依赖 runtime 是否存活。

## 3. 本轮问题与修复

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 回放里工具状态永远是 `running` | 事件落盘用 fire-and-forget，`turn.ended` 可能先于 `tool.finished` 写入，回放时工具已被截断 | 引入 `#persist` 串行链，所有事件按到达顺序落盘 |

> 这个 bug 只在"先写文件、再立刻读回来"时才暴露——确定性测试的价值就在这。

## 4. 测试

| 层 | 数量 | 结果 |
|---|---|---|
| 单元（协议/存储/审批桥/回放） | 30 | 30 PASS |
| 集成（client、core × mock） | 18 | 18 PASS |
| 合计 | **48** | **48 PASS，1.49s** |
| 核心 e2e（真实模型） | 17 | **17 PASS** |

e2e 关键耗时：第 1 轮 2861ms → 第 2 轮 **1034ms**（热进程）→ 重启后第 3 轮（冷 resume，未记录耗时但成功）。

## 5. 遗留

1. **模型目录**：UI 的模型选择器要可选列表，不能再硬编码。
2. **追问卡**：`ctx.userQuestions` 与审批同构，可复用桥。
3. `restart()` 失败时的降级提示（目前抛错给调用方）。

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node scripts/e2e-core.mjs --report docs/test-rounds/artifacts/core-e2e-round-04.json
```
