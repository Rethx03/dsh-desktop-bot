# Claw × DSH 线协议 v1

Claw 核心与 `claw-runtime`（跑在 DSH profile 里的插件）之间唯一的数据通路：**stdin/stdout 上的 JSON Lines，一行一个 JSON 对象**。

- 所有字段名、枚举值以本文件为准；实现分散在 `src/protocol/`（Claw 侧）与 `runtime/index.js`（DSH 侧）。
- 未知字段必须忽略；未知 `type` 必须回 `protocol_error` 而不是崩溃。
- 一次进程生命周期内，`ready` 恰好一帧、且必须是第一帧。

## 1. 帧（runtime → host）

| type | 字段 | 说明 |
|---|---|---|
| `ready` | `v, runtime, protocol_version, capabilities{session_resume,session_cancel,approval,questions?,context?}` | 握手完成，可以接命令 |
| `session` | `request_id, session_id, resumed` | 会话已建立/恢复；**必须先于该请求的任何内容帧** |
| `text` | `request_id, content` | 助手文本增量 |
| `thinking` | `request_id, content` | 推理增量 |
| `tool_call` | `request_id, call_id, name, arguments` | arguments 是 JSON **字符串**（与 DSH 一致） |
| `tool_result` | `request_id, call_id, name, output, is_error` | 工具结束 |
| `host_tool_request` | `request_id, call_id, name, arguments` | 主 Bot 的产品工具向宿主发起调用，arguments 为对象 |
| `plan` | `request_id, title, steps[]{text,state}` | todo 类工具首次出现，渲染成计划卡 |
| `progress` | `request_id, title, steps[]{text,state}` | 同一轮后续的 todo 更新 |
| `artifact` | `request_id, path, name, action` | write/edit 成功后产出的文件 |
| `agents` | `request_id, agents[]{id,name,state,task}` | 子代理列表，随状态更新整帧重发 |
| `question` | `request_id, ask_id, questions[]{id, question, options[]{label,description}, multi_select}` | 模型需要用户选择；runtime 阻塞等待 `question_reply` |
| `image` | `request_id, src(data URL), caption?` | 工具结果里的图片块，经 `ctx.attachments.readImage` 读出 |
| `usage` | `request_id, provider?, model?, input_tokens, output_tokens, cache_read_tokens?, cache_write_tokens?` | 用量 |
| `approval` | `request_id, approval_id, call_id, tool, summary, options[]` | 需要用户决定；runtime 阻塞等待 `approval_reply` |
| `models` | `providers[]{provider, name, models[]{id, name, reasoning_options[]}}` | 模型目录，响应 `models` 命令 |
| `dsh_card` | `session_id, card{kind,id,...}` | DSH 原生 Job、Goal、Workflow 和交付文件的初始状态或增量，按会话路由，可在 `result` 之后到达 |
| `dsh_control_result` | `request_id, ok, error?` | 独立卡片动作的回执，工作状态以随后的 `dsh_card` 为准 |
| `result` | `request_id, status, session_id, output?, stop_reason?, resume_rejected?, error?{code,message}` | **每个 execute 恰好一帧，且是该请求的最后一帧** |
| `protocol_error` | `request_id?, code, message` | 协议层错误，不致命 |

`status ∈ completed | cancelled | failed`

`capabilities.approval = true` 表示 runtime 已注册 `approval/request` 的应答者，
宿主可以收到 `approval` 帧；为 `false` 时 `execute.approval_policy` 只会是 `never`。

## 2. 命令（host → runtime）

| type | 字段 | 说明 |
|---|---|---|
| `execute` | `v, type, request_id, session_id, cwd, prompt, model?{provider,id}, reasoning_effort?, approval_policy?, attachments?[]{kind,name,mediaType,data,url?}, context?{version?,identity,state,handoff?,recall?}, expect_existing?` | `session_id` 由 **Claw 生成**。`expect_existing: true` 表示宿主确认该 DSH 会话已经建立过（同一 episode 曾收到 `session` 帧）：runtime 找不到会话时必须报 `resume_rejected: true` 并整轮失败，**不得**静默新建；缺失或 `false`（首轮、轮转、reset 后的新 session，以及尚未建立过会话的失败轮次之后）才允许 create。`prompt` 仅在 `attachments` 非空时允许为空字符串。`attachments[].data` 是裸 base64（发 runtime）；`url` 是宿主落盘后的回读地址（只用于 turn.started 事件与 UI 展示）；image 走 `ctx.attachments.saveImage`，file 走 `admitEncodedFile`。`context` 见下 |
| `cancel` | `v, type, request_id` | 中止当前 DSH 回合（映射为 `agent.cancel({ kind: 'user' })`），只中止模型推进，不回滚已执行工具；回合启动前到达的 cancel 会直接让本轮以 `cancelled` 结束 |
| `approval_reply` | `v, type, approval_id, decision` | `allow ∈ allow / allow_session / deny` |
| `question_reply` | `v, type, ask_id, answers[]{id, selected[], custom?}或 null` | 同一批里的每个问题都应带一条 `{id, selected[], custom?}`；跳过某题为 `{id, selected: []}`。null 表示整批未回答，runtime 交给下一个应答者 |
| `host_tool_reply` | `v, type, request_id, call_id, result` | 原调用的宿主结果，runtime 按轮次与调用 ID 匹配 |
| `models` | `v, type` | 请求模型目录 |
| `dsh_control` | `v, type, request_id, session_id, kind, id, action, revision?` | 停止 Job 或 Workflow，暂停、继续或清除 Goal。Goal 需要卡片当前的 `revision` |
| `shutdown` | `v, type` | 优雅退出 |

### 2.1 上下文包（可选）

`execute.child_notice: true` 将输入标记为来自子 Bot 的通知。宿主通过该轮向主 Bot 投递任务结果或待回答的提问。

`execute.context` 是 Claw 注入 DSH 的上下文，不改变会话归属：

- `identity`：稳定的身份/规则，runtime 注册到 DSH 的 system prompt section；
- `state`：当前状态与核心记忆，runtime 注册为动态 runtime context（变化才追加，压缩后重注入）；
- `handoff`：上一段 episode 的交接摘要，只在新 episode 第一次请求时出现；
- `recall`：本轮按当前用户消息检索到的长期记忆；
- `version`：上下文包版本（审计用）。

`handoff` 和 `recall` 作为一条 sourced 的 user-role 上下文消息在本轮 pre-step 前注入，不作为用户正文，
也不混入 system prompt。旧宿主不发该字段时 runtime 保持兼容。

`capabilities.context = true` 表示 runtime 已注册上述提示词注入。

## 3. 时序规则（核心侧必须实现的）

1. `ready` 之前不接受 `execute`；提前发送视为客户端错误。
2. `session` 帧之前收到内容帧 → 视为协议错误，整轮失败。
3. `request_id` 不匹配的帧丢弃。
4. `cancel` 可能早于 `session` 到达（进程还在建会话）：**必须记住并在会话建立后补发**。
5. 进程退出但没有 `result` → `MISSING_RESULT` 失败。
6. `resume` 被拒（`execute.expect_existing === true` 且 `result.resume_rejected === true`）→ **不得静默新建会话**，整轮失败。
7. 同一时刻只允许一个进行中的 `execute`；第二个返回 `protocol_error{BUSY}`。
8. 审批超时由 **host** 判定（默认 5 分钟），超时发 `deny`。
9. 宿主发出 `cancel` 后，当前 execute 的最终 `result.status` 必须是 `cancelled`——即使 DSH 在取消生效前已经以 `completed` 结束；`turn/end.reason.kind` 只用于 `stop_reason` 与诊断。
10. `execute.expect_existing` 缺失按 `false` 处理，兼容旧宿主；宿主与 runtime 应随应用一起升级。旧 runtime 不识别该字段时仍可能静默新建会话。
11. runtime 只处理当前活动 request 的 `cancel`：活动请求存在时，带其他 `request_id` 的迟到 `cancel` 被忽略，不能取消正在进行的新一轮；没有活动请求时会先记下，由紧随其后的 `execute` 识别（与第 4 条一致）。
12. `dsh_card` 独立于回合请求。宿主只采纳当前 runtime 已绑定的 `session_id`，按会话、卡片类型和卡片 ID 合并更新。首次运行卡含 `title` 和 `status`，后续字段覆盖旧值，`outputDelta` 追加到输出尾部。`dsh_control_result` 按自己的 `request_id` 匹配。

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
| `dsh_card` | `dsh.card` |
| `result` | `turn.ended` |
| `protocol_error` | `run.failed` |

核心另外自产 `turn.summary`（轮次结束前的统计卡：耗时 / 工具次数 / token / 产物清单），
不属于线协议，但同样落盘、同样参与回放。`memory.updated` 是核心推送的记忆变化信号，
不落事件日志（当前 UI 没有记忆面板，保留给调试/未来扩展）。

自发反馈（after_turn）的结果不进入消息流；非「无」的观察会被 Claw 写入会话级 `note` 记忆，
同时仍在 UI 状态栏短暂提示。

UI 只订阅右列；换内核时右列不变。

`delivery` 卡来自 `deliverables/presented`，记录声明时的 DSH 工作目录 `cwd` 与 `files[]{path,description?}`。下载通过会话、宿主分配的事件 ID 和文件索引定位，服务端检查解析后的真实路径是否在会话工作区内。

## 5. 错误码

`CLAW_` 前缀：`SPAWN_FAILED`、`HANDSHAKE_TIMEOUT`、`TURN_TIMEOUT`、`MISSING_RESULT`、`RESUME_REJECTED`、`BUSY`、`INVALID_FRAME`、`RUNTIME_EXIT`。
