# 消息契约：Claw 事件 → 工作台消息

- 更新日期：2026-12-15
- 现状：`ChatModel` 产出 claw-messages 的 `text` / `thinking` / `tool` / `ask` / `plan` / `progress` / `artifact` / `agents` / `image` / `summary` / `notice`，以及宿主自绘的 `question` 卡（多题、多选、自定义输入）。`choice` 与 `memory` 不再由当前链路产出。

---

## 1. 渲染管线

```
core.onEvent(conversationId, handler)
  ├─ turn.started        → 追加 {kind:"text", role:"user"}（用户消息与附件）
  ├─ reasoning.delta     → stream.beginThinking()，之后 push()
  ├─ assistant.delta     → stream.append() + 节流 Markdown 重绘
  ├─ tool.started        → stream.append({kind:"tool", status:"run", …})
  ├─ tool.finished       → stream.update(node, {…, status:"ok"|"fail"})
  ├─ approval.requested  → stream.append({kind:"ask", status:"pending", id})
  ├─ approval.decided    → stream.update(node, {status:"allowed"|"denied", by, reason})
  ├─ plan / progress     → claw-messages 的 plan / progress 卡
  ├─ artifact / agents   → artifact / agents 卡
  ├─ question.asked      → 宿主 renderQuestionCard() 直接插入 DOM
  ├─ question.decided    → 宿主重绘同一张 question 卡
  ├─ image.created       → image 卡
  ├─ turn.summary        → summary 卡
  ├─ turn.ended          → 关闭流式文本；失败/取消时追加 notice
  ├─ session.lost        → 追加 {kind:"notice", tone:"fail"}
  └─ usage.reported      → 当前不进入消息流（ChatModel 未处理）
```

- `ChatModel.apply()` 只产出动作（`append` / `update` / `remove` / `push` / `finish`），不碰 DOM。
- 流式文本不要整段重绘；`thinking` 用 `beginThinking()`，`text` 用 `append()` 并节流重绘 Markdown。
- `question` 不走 claw-messages 的 renderer，因此渲染、主题重建和回放都由 `app.js` 单独处理；消息本身带每题 `id`、选项说明和 `multiSelect`。

## 2. 逐事件映射

| Claw 事件 | 消息 | 字段来源 |
|---|---|---|
| 用户输入（`turn.started.prompt`） | `text` | `role:"user"`, `text:prompt`，附件进 `atts` |
| `assistant.delta` | `text` | `role:"bot"`，增量拼接 |
| `reasoning.delta` | `thinking` | `text`，结束后 `done:true` |
| `tool.started` | `tool` | `action`: 中文动词表；`target`: 从 input 提取路径/命令；`status:"run"`；`input`: 参数摘要 |
| `tool.finished` | `tool`（update） | `status: isError?"fail":"ok"`；`output` |
| `approval.requested` | `ask` | `id: approvalId`；`title`: 动作短语；`target`: 摘要；`status:"pending"` |
| `approval.decided` | `ask`（update） | `status:"allowed"|"denied"`；`by:"你"`；`reason`: timeout/policy |
| `plan.updated` | `plan` | 标题与步骤；宿主 CSS 隐藏未接线的计划按钮 |
| `progress.updated` | `progress` | 步骤状态 |
| `artifact.created` | `artifact` | 文件名与「写入 / 编辑」 |
| `agents.updated` | `agents` | 子代理列表，就地更新 |
| `question.asked` | `question` | 整批问题、选项说明、`multiSelect`；`status:"pending"` |
| `question.decided` | `question`（update） | `answered` 与答案；`ChatModel` 落成 answered / skipped |
| `image.created` | `image` | `src`、`caption` |
| `turn.summary` | `summary` | 统计与产物清单 |
| `turn.ended`（失败/取消） | `notice` | 失败带 `actions:["重试"]`；取消标题「已停止」 |
| `session.lost` | `notice` | `tone:"fail"`, `title:"无法接续上次会话"`, `actions:["新开会话"]` |
| `run.failed`（超时/协议） | `notice` | `tone:"warn"` |

`question.decided.answered` 只有在至少一题有 `selected` 或有 `custom` 时才为 `true`；整批跳过仍向 DSH 交回 `{id, selected: []}`，但审计和卡片都记为「已跳过」。

## 3. 动作回传

| 动作 | 宿主处理 |
|---|---|
| `ask.answer`（allow/deny） | `POST /api/approvals` → `core.answerApproval()` |
| `link.open` | `shell.openExternal(url)` |
| notice 的 `新开会话` / `重试` | 新建会话 / 重发上一轮 |
| `question` 卡「提交回答 / 跳过」 | `POST /api/questions`，一次带齐所有问题的 `{id, selected[], custom?}` |
| `tool.toggle` / `thinking.toggle` / `code.copy` | 包内自行处理，宿主不用管 |
| `choice.pick` | 已移除：旧 choice 卡不再产出 |
| `plan.start` / `plan.edit` / `artifact.open` | 宿主未接线，对应按钮由 `styles.css` 隐藏 |
| `memory.undo` | 不使用：当前链路不产出 `memory` 消息 |

## 4. 当前不产出 / 未接的部分

| 部分 | 现状 |
|---|---|
| `choice` | 不再使用；DSH `userQuestions` 改由宿主自绘 `question` 卡承接 |
| `memory` | 记忆仍通过 API 管理，但不产出 `memory` 消息 |
| `code` / `list` / `table` / `quote` | 不需要单独喂：`text` 的 Markdown 渲染会自动拆成这些形态 |
| `usage.reported` | 当前只落事件，未接进消息流 |
| `allow_session` | 协议支持，但 ask 卡只暴露 allow/deny 两个键 |
| 计划卡 / 产物卡按钮 | 计划卡「开始执行 / 改一下」、产物卡「打开」仍然没有宿主实现，只在 CSS 层隐藏 |

## 5. 注意点

1. **工具名 → 中文动词**在 `src/ui/tool-labels.js`，未知工具回退原名，不拦截执行。
2. 新增消息形态时，同时更新 `ChatModel`、`app.js` 的渲染与回放路径（`openConversation` / `resetStreamForTheme`）以及主题样式，避免历史回放与换主题后显示不一致。
