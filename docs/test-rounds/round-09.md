# 第 09 轮 · 八种消息对接（1/2）：plan / progress / artifact / agents / summary（目标模式第 2 轮）

- 日期：2026-12-13
- 目标：Electron 壳已就绪，本轮开始把八种消息接上后端事件
- 结论：**8 种里接通 5 种**（plan / progress / artifact / agents / summary）；测试 85/85

---

## 1. 协议新增四种帧

| 帧 | 触发 | 字段 |
|---|---|---|
| `plan` | 本轮第一次 todo 类工具调用 | `title, steps[]{text,state}` |
| `progress` | 同一轮后续 todo 更新 | 同上 |
| `artifact` | write / edit 成功后 | `path, name, action` |
| `agents` | 子代理工具调用与结束 | `agents[]{id,name,state,task}` |

`turn.summary` 由核心在 `turn.ended` 之前自产：耗时、工具次数、token、产物清单。

## 2. 事件从哪来（不是 UI 猜的）

| 消息 | 后端事件来源 |
|---|---|
| plan / progress | DSH `tool/call` 里识别 `todo_write / update_plan / todo / plan / write_todos`，解析 todos |
| artifact | `write / edit` 工具结果成功 + 入参里的 `file_path / path` |
| agents | `subagent / subagent_fork / spawn_agent / task / agent` 工具调用的开始与结束 |
| summary | 核心对整轮事件做聚合（工具数、用量、产物去重） |

解析逻辑抽在 `runtime/tool-events.js`（纯函数，6 条单测），runtime 只负责发帧。

## 3. UI 侧

`src/ui/chat-model.js` 新增：`plan.updated / progress.updated / artifact.created / agents.updated / turn.summary` 的折叠。
其中 agents 卡片**就地更新**（同一轮不重复追加），summary 在 `turn.ended` 之前入列。

## 4. 测试与证据

- 全量 **85/85**（新增 tool-events 6 条、summary 4 条、协议翻译 1 条、UI 折叠 1 条、核心富消息 1 条）。
- 富消息截图：`docs/imgs/ui-rich-messages-v0.1.png` —— 计划卡（3 步 + 开始执行/改一下）、进度卡（2/3 + 勾/转圈）、工具卡、产物卡。
- mock 新增 `MOCK_MODE=rich`，稳定复现这一整套帧。

## 5. 本轮踩的坑

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 计划卡显示「无法显示这条消息：plan.steps 应为字符串数组」 | claw-messages 的 `plan.steps` 是 `string[]`，带状态的是 `progress.steps` | 协议保留对象，UI 折叠时把 plan 映射成字符串数组 |
| 2 | 卡片互相覆盖 | `.stream` 是 flex 纵向容器，子项默认 `flex-shrink:1`，内容多时被压缩后溢出 | `.stream > * { flex: 0 0 auto; }` |
| 3 | 工具卡目标显示整段 JSON | `toolTarget` 没认 `title/task` 字段 | 补进目标字段优先级 |
| 4 | `done:true` 的 todo 状态被当成 todo | 布尔值走了字符串映射 | 布尔先判，再走状态映射 |

## 6. 还剩三种

| 消息 | 缺什么 | 计划 |
|---|---|---|
| choice | `ctx.userQuestions` 未接；协议没有 question 帧 | 复用审批桥的瀑布应答者，加 `question` / `question_reply` |
| image | DSH 工具结果的 image block 未取；需要 `ctx.attachments` 读字节 | 先探接口，再决定数据 URL 还是本地路径 |
| memory | 没有记忆子系统 | 要么先做最小记忆（写入/读取/撤销），要么改成「会话事实」事件 |

## 7. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
$env:CLAW_MOCK_MODE='rich'; & $node scripts/seed-ui-demo.mjs --data .tmp/ui-rich-data --mock
$env:CLAW_MOCK='1'; $env:CLAW_UI_DATA='.tmp\ui-rich-data'; $env:CLAW_CAPTURE='docs/imgs/ui-rich-messages-v0.1.png'
& $node electron/launch.mjs
```
