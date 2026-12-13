# 第 06 轮 · 工作台 UI 与自发反馈协议（目标模式第 1 轮）

- 日期：2026-12-13
- 目标：完成当前版本 UI 交互界面 + 对接测试链路；自发反馈进协议层；权限两档；记忆页下线
- 结论：**都完成**。测试 70/70；工作台 API 4/4；真实链路一轮 4.9s（含自发反馈）

---

## 1. 协议层：自发反馈

`execute` 新增可选字段：

```jsonc
{"v":1,"type":"execute","request_id":"…","session_id":"…","cwd":"…","prompt":"…",
 "after_turn":{"prompt":"回顾刚才这一轮，用一句话写下值得记住的观察…"}}
```

- runtime 在主回合**成功结束后**，用同一会话追加一次「小动作」；
- 小动作期间的所有帧带 `"after_turn": true`，宿主据此分流渲染，不污染主回复；
- `result` 始终只描述主回合（`output` 是主文本），另附 `after_turn:{status,output}`；
- 主回合失败/取消则不执行小动作。

Claw 侧：

```js
core.setSelfFeedback({ enabled: true, prompt });  // 默认关，UI 默认开
```

## 2. 权限两档

沿用协议已有的 `approval_policy`：`never`（自动执行）/ `ask`（每次确认），设置页两档分段控件，默认 `ask`。
沙箱模式仍由 profile 固定，不在本轮范围。

## 3. 工具名展示表

`src/ui/tool-labels.js`：26 个工具名 → 中文动词（write→写入文件、pwsh→运行命令…），未知回退原名，空值回退「工具」；`toolTarget()` 从 `file_path/command/url` 等字段提取一行目标，按宽度截断。

## 4. 工作台 UI

```
app/server.mjs        本地服务：静态页 + JSON API + SSE
app/public/index.html 工作台骨架 + 设置弹层（形象/常规/连接/权限/关于）
app/public/app.js     claw-messages 渲染、blobmark 头像、设置交互
app/build.mjs         esbuild 打包（bundle.js + bundle.css）
src/ui/chat-model.js  事件 → claw-messages 消息（纯逻辑）
src/ui/tool-labels.js 工具展示表
```

- 消息体：`claw-messages`（text/thinking/tool/ask/notice 已接通）；
- 形象：`blobmark`（10 套预设 + 状态联动：思考/输出/等待审批/完成）；
- 会话列表、重放（`GET /api/conversations/:id/events`）、审批卡回传（`POST /api/approvals`）、模型目录、设置持久化。

API：`/api/state`、`/api/conversations`、`/api/turn`、`/api/approvals`、`/api/models`、`/api/settings`、`/api/events`(SSE)。

## 5. 测试

| 层 | 数量 | 结果 |
|---|---|---|
| 单元（协议/存储/审批桥/回放/UI 逻辑） | 39 | PASS |
| 集成（client、core、工作台 API） | 31 | PASS |
| 合计 | **70** | **70 PASS，2.2s** |
| 真实链路（HTTP API + 真模型） | 1 轮 | 4.9s，`afterTurn.output="无"` |

真实链路细节：自动选定 `deepseek-account/deepseek-flash`；158 条事件；`turn.ended.ok=true`；
`afterTurn:{status:"completed",output:"无"}` 且 UI 侧按「无」不渲染小动作。

截图：`docs/imgs/ui-workbench-v0.1.png`、`docs/imgs/ui-settings-v0.1.png`。

## 6. 问题与修复

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 审批点「允许」后，轮询/重开看不到结论 | 核心自产的 `approval.decided` 只 emit 没落盘 | 与其它事件一样进 `#persist` 串行链 |
| 2 | 回放时用户消息丢失 | `chat-model` 的 `turn.started` 只返回动作、没写入内部数组 | 先 push 再返回 |
| 3 | 设置页默认高亮「常规」却显示「形象」 | 形象 pane 少了 `hidden` | 补 `hidden` |
| 4 | 无头截图永远截到空白页 | SSE 长连接让 headless 的 virtual-time 不收敛 | 增加 `?noevents=1` 供截图/自动化使用 |

## 7. 遗留

1. `allow_session` 未接 UI（协议与核心都支持，claw-messages 卡片只有两键）。
2. plan / progress / summary / artifact / image / memory / agents / choice 八种消息尚无后端事件。
3. 暗色主题、语言切换只落设置，未做全量样式验证。
4. 当前是「浏览器 + 本地服务」，Electron 壳与打包未做。

## 8. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node app/build.mjs
$env:CLAW_MOCK='1'; & $node app/server.mjs      # http://127.0.0.1:8787
# 真实模式：去掉 CLAW_MOCK
```
