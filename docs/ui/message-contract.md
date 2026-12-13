# 消息契约：Claw 事件 → claw-messages

- 日期：2026-12-13
- 结论：17 种消息形态里，当前链路**能喂满 6 种**（text / thinking / tool / ask / notice / image-less artifact 暂缺）；其余 11 种依赖尚未实现的能力。

---

## 1. 渲染管线

```
core.onEvent(conversationId, handler)
  ├─ turn.started        → 追加 {kind:"text", role:"user"}（用户消息）
  ├─ reasoning.delta     → 首次出现时 stream.beginThinking()，之后 push()
  ├─ assistant.delta     → 首次出现时 stream.beginText({role:"bot"})，之后 push()
  ├─ tool.started        → stream.append({kind:"tool", status:"run", …})
  ├─ tool.finished       → stream.update(node, {…, status:"ok"|"fail"})
  ├─ approval.requested  → stream.append({kind:"ask", status:"pending", id})
  ├─ approval.decided    → stream.update(node, {status:"allowed"|"denied", by, reason})
  ├─ turn.ended          → assistant 文本 finish()；失败时追加 notice
  ├─ session.lost        → 追加 {kind:"notice", tone:"fail"}
  └─ usage.reported      → 不进消息流，进状态栏/汇总
```

流式文本**不要整段重绘**：用 `beginText` / `beginThinking` 的控制器，`finish()` 时才按 Markdown 重绘。

## 2. 逐事件映射

| Claw 事件 | claw-messages | 字段来源 |
|---|---|---|
| 用户输入（`turn.started.prompt`） | `text` | `role:"user"`, `text:prompt` |
| `assistant.delta` | `text` | `role:"bot"`，增量拼接 |
| `reasoning.delta` | `thinking` | `text`，结束后 `done:true` |
| `tool.started` | `tool` | `action`: 中文动词表；`target`: 从 input 提取路径/命令；`status:"run"`；`input`: 参数摘要 |
| `tool.finished` | `tool`（update） | `status: isError?"fail":"ok"`；`output`；`meta`: 如退出码、截断 |
| `approval.requested` | `ask` | `id: approvalId`；`title`: 动作短语；`capability`: 工具名；`target`/`preview` 来自 input；`danger` 由工具类型决定；`status:"pending"` |
| `approval.decided` | `ask`（update） | `status:"allowed"|"denied"`；`by:"你"`；`reason`: timeout → "超时自动拒绝" |
| `turn.ended`（失败） | `notice` | `tone:"fail"`, `title`: 错误短语, `detail`: code+message, `actions:["重试"]` |
| `session.lost` | `notice` | `tone:"fail"`, `title:"无法接续上次会话"`, `actions:["新开会话"]` |
| `run.failed`（超时/协议） | `notice` | `tone:"warn"` |

## 3. 动作回传

| claw-messages 动作 | 宿主处理 |
|---|---|
| `ask.answer`（allow/deny） | `core.answerApproval(id, value)` —— 本轮已补该 API |
| `link.open` | `shell.openExternal(url)` |
| `tool.toggle` / `thinking.toggle` | 包内自行处理，宿主不用管 |
| `artifact.open` | 打开文件（产物事件尚未产出） |
| `code.copy` | 包内处理（剪贴板） |
| `memory.undo` | 不使用：记忆功能已下线 |
| `plan.*` / `choice.pick` / `agent.select` | 对应事件尚未产出 |

## 4. 当前喂不满的部分（明确缺口）

| claw-messages kind | 缺口 |
|---|---|
| `plan` / `progress` | DSH 的 TodoWrite 类事件没有进协议 |
| `summary` | 需要核心聚合用量/文件变更后产出 |
| `artifact` / `image` | 附件与产物未接 |
| `memory` | 记忆功能已下线，不产出该类型（不为填类型硬造事件） |
| `agents` | 子代理事件未转发 |
| `choice` | `ctx.userQuestions` 未接 |
| `code` / `list` / `table` / `quote` | 不需要单独喂：`text` 的 Markdown 渲染会自动拆成这些形态 |

## 5. 两个要拍板的点

1. **`allow_session` 没有按键**。协议支持、claw-messages 的 `ask` 卡只有 allow/deny。
   选择：a) UI 先只做两键；b) 卡上加第三键（要改包）；c) 用「允许」长按/次级菜单。
   建议先 a，等真实使用后再决定。
2. **工具名 → 中文动词**需要一张展示表（如 `write` → 写入文件、`pwsh` → 运行命令）。
   未知工具回退原名，不拦截执行。建议放在 `src/ui/tool-labels.js` 并配单测。
