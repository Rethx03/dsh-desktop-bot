# 第 10 轮 · 八种消息对接（2/3）：choice（目标模式第 3 轮）

- 日期：2026-12-13
- 目标：把 `ctx.userQuestions` 接到协议与 UI
- 结论：**choice 打通**，8 种里已完成 6 种；测试 94/94

---

## 1. 机制（读 DSH 源码确认的）

`ctx.userQuestions.ask(request)` 会走 `user-questions/request` 瀑布，应答者必须返回：

```js
{ answers: [{ id, selected: string[], custom? }] }
```

- 拿不到答案时返回 `null`（runtime 会把请求交给下一个应答者 → 最终 `NO_PROVIDER`）；
- 请求里带 `questions[]{id, question, detail?, header?, options[]{label,description?}, multiSelect?}`；
- 与审批同构：**有 agent 作用域、有 abort signal、有超时**。

## 2. 实现

| 层 | 变化 |
|---|---|
| 协议 | 新帧 `question{ask_id, questions[]}`；新命令 `question_reply{ask_id, answers｜null}` |
| runtime | `runtime/question-bridge.js`（纯状态机，5 条单测）+ 注册 `user-questions/request` 应答者；拿不到答案 `next()` |
| client | `onQuestion` 回调；收到 `question` 帧会转发给核心并回传答案 |
| core | `pendingQuestions()` / `answerQuestion(askId, answers)`；结论事件 `question.decided` 落盘 |
| server | `POST /api/questions`；`/api/state` 带 `pendingQuestions` |
| UI | `choice` 卡（问题 + 选项按钮）；`choice.pick` → 提交答案 |

## 3. 测试

| 层 | 数量 | 说明 |
|---|---|---|
| 单元 | 5 | 桥：帧字段、答案回传、空答案、超时/取消、rejectAll、多选 |
| 单元 | 1 | 协议：`question` 帧翻译 + `question_reply` 构造 |
| 集成 | 1 | client × mock：回调答案 → 轮次继续 |
| 集成 | 1 | core × mock：`pendingQuestions` → `answerQuestion` → `question.decided` |
| 集成 | 1 | server API：`POST /api/questions` 全链路 |
| 合计 | **94/94** | 全量 3.4s |

截图：`docs/imgs/ui-choice-v0.1.png`（问答卡 + 选项 + 回答后的续写 + 总结）。

## 4. 本轮踩的坑

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 回答后的文本被并进提问前的消息 | `question.asked` 没有切断当前文本流 | 与工具卡一样调用 `#closeOpen()` |
| 2 | client 测试里 `onQuestion` 没被调用 | 测试工厂只透传了 `onApproval` | 补 `onQuestion` 透传 |

## 5. 还剩两种

| 消息 | 现状 |
|---|---|
| image | DSH 工具结果的 image block 未取；需要 `ctx.attachments` 读字节。下一轮先探接口 |
| memory | 没有记忆子系统。两种选择：① 做最小记忆（写/读/撤销），② 改成「上下文压缩」之类已有事件 |

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
$env:CLAW_MOCK_MODE='choice'; & $node scripts/seed-ui-demo.mjs --data .tmp/ui-choice-data --mock
$env:CLAW_MOCK='1'; $env:CLAW_UI_DATA='.tmp\ui-choice-data'; $env:CLAW_CAPTURE='docs/imgs/ui-choice-v0.1.png'
& $node electron/launch.mjs
```
