# Claw Desktop Bot

Claw 是一个桌面助手；它不自己养 agent 内核，而是把 DeepSeek Harness（DSH）当执行引擎：
**Claw 核心**通过一条 JSONL stdio 协议驱动 profile 里的 **claw-runtime**，runtime 在 DSH 进程内
负责建会话、跑一轮、把过程翻译成帧。

```
工作区 UI ──► Claw 核心 (src/core) ──stdin/stdout JSONL──► claw-runtime (runtime/) ──► DSH 内核
                    │                                              │
                    └─ 会话/事件（产品态）                           └─ 工具/沙箱/模型/凭据（执行态）
```

## 目录

```
src/protocol/     线协议：命令构造、帧解析、事件翻译（唯一协议真相源）
src/core/         client（传输层）/ store（产品态）/ claw-core（UI 门面）
src/ui/           纯 UI 逻辑：事件→消息折叠、工具名展示表
runtime/          DSH profile bundle：热进程 JSONL 服务端
app/              工作台：本地服务（API + SSE）+ claw-messages / blobmark 页面
electron/         桌面壳：无边框窗口 + 窗口控制 + 本地服务装配
scripts/          安装 profile、真实链路 e2e、核心级 e2e
test/             单元测试（协议/存储）+ 集成测试（client、core × mock runtime）
docs/PROTOCOL.md  线协议规格
docs/test-rounds/ 每轮测试记录（审计用）
```

## 已跑通

- ✅ 热进程：一个 runtime 进程连续处理多轮，第二轮不再冷启动（~780ms vs ~3.3s）
- ✅ 会话续接：Claw 生成 `session_id`，runtime 依据存在性 create / resume
- ✅ 真实工具调用：模型调用 `write` 工具落盘，帧里能看到 `tool_call` / `tool_result`
- ✅ 失败显形：resume 被拒、进程崩溃、握手超时、非法帧都有明确错误码，不静默降级
- ✅ 审批桥：DSH 的 `approval/request` 瀑布 → `approval` 帧 → 宿主决策 → `allowed-once / rejected`；
  allow 与 deny 两条真实路径都已验证
- ✅ 崩溃恢复：runtime 死亡后自动重启，并用同一 `session_id` 冷恢复
- ✅ 事件回放：`core.transcript()` 把落盘事件折叠成按轮次组织的视图，UI 重开可直接渲染
- ✅ 模型目录：`core.listModels()` 返回 provider → model → 推理档位，UI 选择器不再硬编码
- ✅ UI 门面：会话存储、串行调度、状态机（idle/running/broken/failed）、事件订阅
- ✅ 确定性测试：32 个用例跑在 mock runtime 上，不花钱、不碰系统文件

## UI 怎么接

工作台已经可用（浏览器 + 本地服务）：

```powershell
& $node app/build.mjs          # 打包 UI
& $node app/server.mjs         # 真实链路，http://127.0.0.1:8787
$env:CLAW_MOCK='1'; & $node app/server.mjs   # mock 链路，不调模型
& $node electron/launch.mjs    # 桌面壳（自动选随机端口）
```

页面里已有：claw-messages 消息流（含审批卡）、blobmark 头像、设置五页（形象/常规/连接/权限/关于）、
会话列表与重放、自发反馈开关。

agent 的工作区默认是 `~/ClawWorkspace`，**不在源码仓库里**；设置 → 权限 → 工作区可以改，
新对话生效（已有对话沿用创建时的目录）。

输入框支持附图/附文件：图片走 DSH attachments 的 `saveImage`，文件走 `admitEncodedFile`，
两者都会变成 DSH 用户消息的内容块（`{type:'image'|'file', attachment}`），不是 Claw 自造的协议。
支持拖拽和粘贴截图；文本区最高 5 行，超出滚动。

附件落盘在数据目录的 `uploads/`（`app/server.mjs` 的 `/api/uploads/<file>` 提供回读），
消息区的图片预览与历史回放都走这个 URL；`turn.started.attachments[]` 里带 `url`。

应用图标：源图是 `build/icon-source.png`（来自 `docs/imgs/source-icon.png`），
由 `python scripts/make-icon.py` 生成 `build/icon.ico`（多尺寸）、`build/icon.png`
和 `app/public/icon.png`（浏览器 favicon）。Electron 窗口在 `electron/main.cjs` 里引用 `build/icon.ico`。

```js
import { ClawCore, ConversationStore, resolveLaunch } from './src/core/index.js';

const store = await new ConversationStore(dataDir).init();
const core = await ClawCore.create({ store, launch: resolveLaunch() });
await core.start();

const conversation = await core.createConversation({ title: '新对话', cwd: workspace });
core.onEvent(conversation.id, (event) => render(event));   // turn.started / assistant.delta / tool.* / turn.ended

const { turnId, result } = core.send(conversation.id, '你好', { model });
const outcome = await result;    // { ok, status, sessionId, text, error }

const transcript = await core.transcript(conversation.id); // 回放：按轮次组织的视图
core.cancel(conversation.id);    // 停止按钮
await core.close();
```

事件词表见 `docs/PROTOCOL.md` 的翻译表；核心额外产出 `turn.started`、`turn.ended`、
`session.lost`、`approval.decided`。

## 快速开始

DSH 自带的 Node 在安装目录里，不在 PATH 上：

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"

# 1. 安装 runtime 到 clawdev profile（幂等）
& $node scripts/install-profile.mjs

# 2. 确定性测试
& $node --test "test/unit/*.test.mjs" "test/integration/*.test.mjs"

# 3. 真实链路（会调用模型，约 6 秒）
& $node scripts/e2e-real-runtime.mjs --report docs/test-rounds/artifacts/e2e-latest.json

# 4. 走 Claw 核心门面的真实链路（UI 接入路径）
& $node scripts/e2e-core.mjs --report docs/test-rounds/artifacts/core-e2e-latest.json

# 5. 审批链路（让模型主动请求提权，验证宿主决策能回传）
& $node scripts/e2e-approval.mjs --decision deny
```

真实链路默认用 `deepseek-account` + `deepseek-flash`（复用桌面端登录态）。
换模型：`$env:CLAW_E2E_PROVIDER` / `$env:CLAW_E2E_MODEL`。

## 已知边界

| 边界 | 现状 | 下一步 |
|---|---|---|
| 审批 | 已接通：`approval/request` → 帧 → 宿主 → `allowed-once/rejected`；超时与 `allow_session` 已覆盖 | 追问卡（`userQuestions`） |
| 并发 | 单进程单轮，第二个 `execute` 回 `CLAW_BUSY` | 多会话调度 |
| 模型 | 目录已可读（`listModels`）；发送时仍需显式传入 | UI 选择器接线 |
| 追问卡 | 协议未定义 | 与审批同一套桥 |

## 约束

- runtime 不从 npm 安装 `@deepseek-ai/*`：profile 的 `node_modules` 里没有它们，
  运行时会从 DSH 安装目录以绝对 `file://` URL 动态导入（Electron 的 asar 支持）。
  这是 profile 插件的硬约束，改动 `runtime/index.js` 时不要换成 bare import。
- 测试一律使用 `.e2e-workspace/` 等仓库内目录，禁止指向系统目录。
