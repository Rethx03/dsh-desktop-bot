# 上下文、记忆与 Episode 轮转（已接入 Claw）

Claw 的「单会话、有状态」拆成三个对象：

- **conversation**：产品层的唯一会话，UI 和事件流保持连续；
- **episode**：内部的一段 DSH session，执行窗口，可轮换；
- **memory**：Claw 自己持有的长期记忆与工作状态，跨 episode 存在。

## 数据与代码

```
<dataDir>/memory.json                 Claw 记忆（items + 每会话 states + journal，version 2）
<dataDir>/conversations/index.json    会话列表与 episode 记录
<dataDir>/conversations/events/*.jsonl 连续的事件投影（含 episodeId）
```

| 模块 | 职责 |
|---|---|
| `src/core/memory-store.js` | 记忆 CRUD、核心记忆、状态、召回、整理、变更日志/撤销、旧版本迁移 |
| `src/core/memory-extract.js` | 从用户输入中抽取记忆候选的确定性规则 |
| `src/core/context.js` | 上下文包组装、episode 摘要、交接快照、轮换策略（纯函数） |
| `src/core/store.js` | episode 生命周期：ensure / record / rotate / lost / reset |
| `src/core/claw-core.js` | 运行时调度：记忆更新、自动整理、边界判定、懒切换、交接注入 |
| `runtime/context-injection.js` | runtime 侧 context 规范化、按 session 保存、本轮注入文本 |
| `runtime/index.js` | 注册 DSH 提示词 section / runtime context，并通过 `agent.inject` 注入召回 |
| `app/server.mjs` | 记忆/工作段的 HTTP API 与工作台集成 |

## 记忆条目

一条记忆是一个结构化对象：

```text
id, text, kind, scope, conversationId?, pinned, importance,
tags[], source, evidence?, createdAt, updatedAt,
archivedAt, expiresAt?, mergedInto?, supersededBy?
```

- `kind`：`fact | preference | rule | decision | episode | note`
- `scope`：`user`（跨会话共享）或 `conversation`（当前会话）
- `pinned`：核心记忆，随上下文常驻
- `importance`：1–3，参与召回和核心记忆排序
- `source`：`user-request | auto-capture | after-turn | episode:<id> | ui | api | manual`
- `evidence`：自动捕获时的原始句子，便于审计和编辑

## 记忆层

- **身份/规则（L0）**：`DEFAULT_BOT_IDENTITY`，进入 DSH system prompt section `claw:identity`。
- **当前状态（L1）**：每个会话的 `activeGoal / focus / openLoops / recentDecisions`，来自
  `plan.updated` / `progress.updated` 等事件，进入动态 runtime context `claw:state`。
- **核心记忆（L2 pinned）**：带 `scope: user` 或 `scope: conversation` 的 `pinned` 条目，随状态上下文加载。
- **普通记忆（L2）**：按当前用户输入做关键词召回（最多 4 条、4000 字符），通过 sourced user-role
  消息注入；pinned 条目默认不重复召回。
- **原始档案（L3）**：Claw 事件日志和 DSH session 日志；不进每轮上下文，供回放/检索/审计。

### 一轮结束后的自动更新

1. 从 plan/progress 更新 `activeGoal / openLoops`；
2. 用户明确说「记住……」→ pinned 核心记忆，`source: user-request`；
3. 否则捕获用户明确的自我陈述（我叫… / 我喜欢… / 我住在… 等），最多 3 条/轮，
   以非 pinned 记忆入库，`source: auto-capture`；
4. 自发反馈（after_turn）的非「无」观察 → 会话级 `note`，`source: after-turn`；
5. 自动整理记忆（过期入档、完全重复合并）；
6. 记录 `lastTurnAt`，更新 `memory.json`；
7. 若本轮成功、没有未闭环计划、没有待处理审批/问题，则把当前 episode 标记为 `boundaryReadyAt`；
8. 通过 `memory.updated` 事件通知 UI（不落事件日志）。

疑问句会被规则跳过；显式「记住」的优先级高于规则捕获。规则不是语义理解，只是保守的确定性捕获。

## 记忆管理

`ClawMemoryStore` 支持：

- `remember`：新增或合并（同作用域同文本；保留核心/重要度/标签）；
- `update`：改文本、类型、核心、重要度、标签、证据、过期时间；可用 `expectedUpdatedAt` 做冲突检查；
- `archive` / `restore`：归档与恢复；恢复已过期条目会清掉过期时间；
- `forget`：永久删除，日志里保留可撤销快照；
- `supersede(oldId, newId)`：显式替代关系；
- `consolidate`：过期条目入档；同作用域同文本重复项合并，保留最早/最核心的一项，其余以
  `mergedInto` 归档，不物理删除；用户唯一字段（名字 / 居住地 / 生日 / 工作地）以最新一条为准，
  旧条目标 `supersededBy` 归档；
- `listJournal` / `undoJournal`：每次变更记录 `before/after`，可一键撤销；最多保留 200 条；
- 版本 1 旧文件自动补齐字段并迁移到 version 2。

## 召回与上下文注入

- 关键词分词：ASCII 词 + CJK 二元组。
- 召回排序：命中率 → 命中数 → `importance` → 更新时间。
- `coreMemories()` 注入 pinned 条目；`recall()` 注入本轮相关条目，两者都不含已归档/已过期项。
- 身份 → `systemPrompt.section`（`claw:identity`）
- 当前状态 + 核心记忆 → `systemPrompt.context`（`claw:state`）
- 上一段交接 + 本轮召回 → `agent.inject()`，source `{ kind: 'claw-memory' }`

`systemPrompt.context` 只在文本变化时追加快照；被 DSH 压缩掉后会在下一次请求自动重注入。
身份 section 在压缩后的下一次请求重建。runtime 按 `sessionId` 读取上下文，因此同一个热进程可以服务多个 Claw 会话。

## 轮换

默认策略 `DEFAULT_ROTATION_POLICY`：

- `enabled: true`
- `maxTurns: 20`
- `idleMs: 6 小时`

轮换只在下一轮发送前、且旧 episode 已经边界就绪时执行：

- episode 轮数达到 `maxTurns`，或
- 距上一轮结束超过 `idleMs`，或
- 调用方显式传 `newEpisode: true`，
- 并且没有未闭环计划（`activeGoal/openLoops`），除非显式强制。

轮换时：

1. 用事件流生成旧 episode 摘要；
2. 保存旧 episode 的 `summary / closeReason / endedAt`；
3. 创建新的 `episodeId` 与新 DSH `sessionId`，把交接快照写进新 episode；
4. 把摘要作为 `episode` 记忆写入会话记忆，并排除在本轮召回之外；
5. 第一次请求前注入：身份 + 状态/核心记忆 + 上一段交接摘要 + 本轮召回。

任务进行中的上下文压力仍交给 DSH 自己的裁剪/压缩；Claw 轮换发生在任务边界，不替代 DSH 压缩。

### 会话是否建立过

每个 episode 记录 `sessionEstablished`：只有某一轮真正收到过 DSH 的 `session` 帧（宿主事件流里的 `session.bound`）才置为 `true`，失败轮次不会把它推高。续接轮次只有在它为 `true` 时才向 runtime 发 `expect_existing: true`；首轮、轮转、reset 之后以及尚未建立过会话的失败轮次之后都允许 create。旧索引缺该字段时按 `turnCount > 0` 推断。

## Core / HTTP API

`ClawCore`：

- `send(id, prompt, { newEpisode: true })`：下一轮强制从新 episode 开始；
- `getMemoryState(id)` / `listMemories()` / `getMemoryItem()` / `remember()`
- `updateMemory()` / `archiveMemory()` / `restoreMemory()` / `supersedeMemory()` / `forgetMemory()`
- `listMemoryJournal()` / `undoMemoryChange()` / `consolidateMemory()`
- `listEpisodes(id)` / `currentEpisode(id)`
- `resetSession(id)`：关闭当前 episode，清当前 session，历史 episode 保留

HTTP：

```
GET    /api/memories?conversationId=<id>&includeArchived=1&archivedOnly=1
GET    /api/memories/<id>
POST   /api/memories          { text, kind?, scope?, conversationId?, pinned?, importance?, tags?, expiresAt?, evidence?, source? }
PATCH  /api/memories/<id>     { text?, kind?, pinned?, importance?, tags?, evidence?, expiresAt?, expectedUpdatedAt? }
DELETE /api/memories/<id>
POST   /api/memories/<id>/archive
POST   /api/memories/<id>/restore
POST   /api/memories/<id>/supersede   { newId }
GET    /api/memories/journal?limit=&conversationId=
POST   /api/memories/journal/<entryId>/undo
POST   /api/memories/consolidate
GET    /api/conversations/<id>/episodes
POST   /api/turn              { ..., newEpisode?: true }
```

`/api/state` 增加 `memoryRevision`；`turn.started` 带 `episodeId` 与 `contextManifest`
（版本、记忆 id、是否从上一段交接）。

## 工作台 UI

主界面是单会话工作区：左侧只保留头像与设置入口，不再显示会话列表和「新对话」；
首次发送会自动创建一个内部 conversation，重启时打开最近的一条。

设置里**没有记忆管理页**：记忆的捕获、整理、注入由 Claw 自动完成，用户不需要手动维护。
调试/自动化仍可使用上面的 Core 方法与 HTTP API；UI 只保留对话、设置页和关于页等。

## 当前边界

- 自动捕获是确定性规则 + 自发反馈观察，不是专门的 LLM 结构化抽取；冲突只有用户唯一字段
  （名字 / 居住地 / 生日 / 工作地）自动按最新覆盖，其余语义矛盾仍需显式 `supersede` 或编辑/删除。
- 整理在每轮结束后自动执行（过期/完全重复），没有单独的整夜定时任务或跨会话“dream”式归纳。
- 召回是关键词匹配，没有 embedding/向量检索。
- UI 不提供修改 scope/importance/expiresAt/evidence 的入口；这些可通过 HTTP API 操作。
- 轮换触发当前是 `maxTurns`、空闲时间和显式强制；DSH 的压缩次数/上下文压力读数尚未作为触发信号接入。
- 旧 episode 的 live DSH agent 目前不会在主轮换时立刻销毁；之后会加释放机制，避免热进程长期持有旧会话。
