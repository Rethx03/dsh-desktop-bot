# Claw × DSH 线协议 v1

Claw 核心与 `claw-runtime`（跑在 DSH profile 里的插件）之间唯一的数据通路：**stdin/stdout 上的 JSON Lines，一行一个 JSON 对象**。

- 所有字段名、枚举值以本文件为准；实现分散在 `src/protocol/`（Claw 侧）与 `runtime/index.js`（DSH 侧）。
- 未知字段必须忽略；未知 `type` 必须回 `protocol_error` 而不是崩溃。
- 一次进程生命周期内，`ready` 恰好一帧、且必须是第一帧。

## 1. 帧（runtime → host）

| type | 字段 | 说明 |
|---|---|---|
| `ready` | `v, runtime, protocol_version, capabilities{session_resume,session_cancel,approval}` | 握手完成，可以接命令 |
| `session` | `request_id, session_id, resumed` | 会话已建立/恢复；**必须先于该请求的任何内容帧** |
| `text` | `request_id, content` | 助手文本增量 |
| `thinking` | `request_id, content` | 推理增量 |
| `tool_call` | `request_id, call_id, name, arguments` | arguments 是 JSON **字符串**（与 DSH 一致） |
| `tool_result` | `request_id, call_id, name, output, is_error` | 工具结束 |
| `plan` | `request_id, title, steps[]{text,state}` | todo 类工具首次出现，渲染成计划卡 |
| `progress` | `request_id, title, steps[]{text,state}` | 同一轮后续的 todo 更新 |
| `artifact` | `request_id, path, name, action` | write/edit 成功后产出的文件 |
| `agents` | `request_id, agents[]{id,name,state,task}` | 子代理列表，随状态更新整帧重发 |
| `question` | `request_id, ask_id, questions[]{id, question, options[]{label,description}, multi_select}` | 模型需要用户选择；runtime 阻塞等待 `question_reply` |
| `image` | `request_id, src(data URL), caption?` | 工具结果里的图片块，经 `ctx.attachments.readImage` 读出 |
| `usage` | `request_id, provider?, model?, input_tokens, output_tokens, cache_read_tokens?, cache_write_tokens?` | 用量 |
| `approval` | `request_id, approval_id, call_id, tool, summary, options[]` | 需要用户决定；runtime 阻塞等待 `approval_reply` |
| `models` | `providers[]{provider, name, models[]{id, name, reasoning_options[]}}` | 模型目录，响应 `models` 命令 |
| `result` | `request_id, status, session_id, output?, stop_reason?, resume_rejected?, error?{code,message}` | **每个 execute 恰好一帧，且是该请求的最后一帧** |
| `protocol_error` | `request_id?, code, message` | 协议层错误，不致命 |

`status ∈ completed | cancelled | failed`

`capabilities.approval = true` 表示 runtime 已注册 `approval/request` 的应答者，
宿主可以收到 `approval` 帧；为 `false` 时 `execute.approval_policy` 只会是 `never`。

## 2. 命令（host → runtime）

| type | 字段 | 说明 |
|---|---|---|
| `execute` | `v, type, request_id, session_id, cwd, prompt, model?{provider,id}, reasoning_effort?, approval_policy?, attachments?[]{kind,name,mediaType,data,url?}` | `session_id` 由 **Claw 生成**；runtime 依存在与否决定 create / resume。`attachments[].data` 是裸 base64（发 runtime）；`url` 是宿主落盘后的回读地址（只用于 turn.started 事件与 UI 展示）；image 走 `ctx.attachments.saveImage`，file 走 `admitEncodedFile` |
| `cancel` | `v, type, request_id` | 只中止模型推进，不回滚已执行工具 |
| `approval_reply` | `v, type, approval_id, decision` | `allow ∈ allow / allow_session / deny` |
| `question_reply` | `v, type, ask_id, answers[]{id, selected[], custom?}或 null` | null 表示用户未回答，runtime 交给下一个应答者 |
| `models` | `v, type` | 请求模型目录 |
| `shutdown` | `v, type` | 优雅退出 |

## 3. 时序规则（核心侧必须实现的）

1. `ready` 之前不接受 `execute`；提前发送视为客户端错误。
2. `session` 帧之前收到内容帧 → 视为协议错误，整轮失败。
3. `request_id` 不匹配的帧丢弃。
4. `cancel` 可能早于 `session` 到达（进程还在建会话）：**必须记住并在会话建立后补发**。
5. 进程退出但没有 `result` → `MISSING_RESULT` 失败。
6. `resume` 被拒（`result.resume_rejected === true`）→ **不得静默新建会话**，整轮失败。
7. 同一时刻只允许一个进行中的 `execute`；第二个返回 `protocol_error{BUSY}`。
8. 审批超时由 **host** 判定（默认 5 分钟），超时发 `deny`。

## 4. 翻译表（Claw 事件词表）

| 帧 | Claw 事件 |
|---|---|
| `session` | `session.bound` |
| `text` | `assistant.delta` |
| `thinking` | `reasoning.delta` |
| `tool_call` | `tool.started` |
| `tool_result` | `tool.finished` |
| `plan` | `plan.updated` |
| `progress` | `progress.updated` |
| `artifact` | `artifact.created` |
| `agents` | `agents.updated` |
| `question` | `question.asked` |
| `image` | `image.created` |
| `usage` | `usage.reported` |
| `approval` | `approval.requested` |
| `result` | `turn.ended` |
| `protocol_error` | `run.failed` |

核心另外自产 `turn.summary`（轮次结束前的统计卡：耗时 / 工具次数 / token / 产物清单），
不属于线协议，但同样落盘、同样参与回放。

自发反馈（after_turn）的结果不进入消息流，也不存记忆；UI 只在状态栏短暂提示。

UI 只订阅右列；换内核时右列不变。

## 5. 错误码

`CLAW_` 前缀：`SPAWN_FAILED`、`HANDSHAKE_TIMEOUT`、`TURN_TIMEOUT`、`MISSING_RESULT`、`RESUME_REJECTED`、`BUSY`、`INVALID_FRAME`、`RUNTIME_EXIT`。
