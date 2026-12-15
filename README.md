# DSH Desktop Bot

DSH Desktop Bot 是一个桌面助手；它不自己养 agent 内核，而是把 DeepSeek Harness（DSH）当执行引擎：
**Bot 核心**通过一条 JSONL stdio 协议驱动 profile 里的 **claw-runtime**，runtime 在 DSH 进程内
负责建会话、跑一轮、把过程翻译成帧。

> 代码中的 `ClawCore` / `claw-runtime` / `clawdev` / `@claw/dsh-runtime` 是沿用的内部命名；产品名是 DSH Desktop Bot。

```
工作区 UI ──► Bot 核心 (src/core) ──stdin/stdout JSONL──► claw-runtime (runtime/) ──► DSH 内核
                    │                                              │
                    └─ 会话/事件（产品态）                           └─ 工具/沙箱/模型/凭据（执行态）
```

## 目录

```
src/protocol/     线协议：命令构造、帧解析、事件翻译（唯一协议真相源）
src/core/         client（传输层）/ store（产品态 + episode）/ memory-store / context / claw-core（UI 门面）
src/ui/           纯 UI 逻辑：事件→消息折叠、工具名展示表
runtime/          DSH profile bundle：热进程 JSONL 服务端
app/              工作台：本地服务（API + SSE）+ claw-messages / blobmark 页面
electron/         桌面壳：无边框窗口 + 窗口控制 + 本地服务装配
scripts/          安装 profile、真实链路 e2e、核心级 e2e
test/             单元测试（协议/存储）+ 集成测试（client、core × mock runtime）
docs/RELEASE.md   Windows 便携版安装与首次使用说明
docs/PROTOCOL.md  线协议规格
docs/CONTEXT.md   上下文、记忆分层与 episode 轮转
docs/test-rounds/ 每轮测试记录（审计用）
```

## 已跑通

- ✅ 热进程：一个 runtime 进程连续处理多轮，第二轮不再冷启动（~780ms vs ~3.3s）
- ✅ 会话续接：应用生成 `session_id`，runtime 依据存在性 create / resume
- ✅ 真实工具调用：模型调用 `write` 工具落盘，帧里能看到 `tool_call` / `tool_result`
- ✅ 失败显形：resume 被拒、进程崩溃、握手超时、非法帧都有明确错误码，不静默降级
- ✅ 审批桥：DSH 的 `approval/request` 瀑布 → `approval` 帧 → 宿主决策 → `allowed-once / rejected`；
  allow 与 deny 两条真实路径都已验证
- ✅ 崩溃恢复：runtime 死亡后自动重启，并用同一 `session_id` 冷恢复
- ✅ 事件回放：`core.transcript()` 把落盘事件折叠成按轮次组织的视图，UI 重开可直接渲染
- ✅ 模型目录：`core.listModels()` 返回 provider → model → 推理档位，UI 选择器不再硬编码
- ✅ UI 门面：会话存储、串行调度、状态机（idle/running/broken/failed）、事件订阅
- ✅ 上下文与记忆：DSH Desktop Bot 自有记忆层；身份 / 状态 / 核心记忆通过 DSH system prompt 注入，
  本轮召回与上一段交接通过 sourced 上下文消息注入；真实模型已验证能读到记忆
- ✅ 完整记忆管理：显式/规则自动捕获、自发反馈观察入库、置顶/编辑/归档/恢复/删除、
  过期与重复整理、变更日志与撤销；由 DSH Desktop Bot 在后台自动维护，不占用设置页
- ✅ Episode 轮转：任务边界后懒切换到新 DSH session，带上状态、episode 摘要与记忆交接；
  轮换次数 / 空闲时间 / 显式 `newEpisode` 都可触发
- ✅ 首次启动初始化：引导页以“运行环境 / 工作区 / 偏好设置”三步完成配置，安装位置、配置名称等技术项收在“手动设置”；
  完成前不启动 runtime；系统数据目录与自发反馈在设置中调整
- ✅ 一键配置运行环境：引导页调用本机 DSH CLI 新建专用 profile（默认 `clawdev`）并安装 runtime；
  不修改其他已有 profile 或 DSH Desktop 保留的 `desktop`
- ✅ 独立初始化窗口：首次使用和重新运行初始化时，引导页在单独窗口中打开；完成后切换到主工作台窗口
- ✅ 路径配置化：系统数据放在平台应用数据目录，默认工作区是 `~/.dsh-desktop-bot-worker`；
  DSH 目录、profile、工作区和主题从初始化写入的 `settings.json` 读取
- ✅ 确定性测试：190 个用例跑在 mock runtime 上，不花钱、不碰真实用户目录

## UI 怎么接

工作台已经可用（浏览器 + 本地服务）：

```powershell
& $node app/build.mjs          # 打包 UI
& $node app/server.mjs         # 真实链路，http://127.0.0.1:8787
$env:CLAW_MOCK='1'; & $node app/server.mjs   # mock 链路，不调模型
& $node electron/launch.mjs    # 桌面壳（自动选随机端口）
```

页面里已有：首次启动初始化引导（`setup-screen`）、单会话工作区（claw-messages 消息流含审批卡）、
blobmark 头像、设置五页（形象/常规/连接/权限/关于）、事件回放、自发反馈开关。左侧不再显示会话列表与「新对话」，
设置里也不再提供记忆管理页；记忆由 DSH Desktop Bot 自动捕获、整理和注入。

agent 的默认工作区是用户主目录下的 `.dsh-desktop-bot-worker`，**不在源码仓库里**；初始化向导和设置 → 权限 → 工作区都可以改，
新对话生效（已有对话沿用创建时的目录）。

输入框支持附图/附文件：图片走 DSH attachments 的 `saveImage`，文件走 `admitEncodedFile`，
两者都会变成 DSH 用户消息的内容块（`{type:'image'|'file', attachment}`），不是应用自造的协议。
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

## 发布包（Windows 便携版）

先安装完整开发依赖（含 `electron` 与 `@electron/packager`），再在仓库根目录执行：

```powershell
npm run package:win
```

脚本会先构建 UI，再打包 Windows x64 便携版，并在 `release/` 写出：

- `DSH Desktop Bot-win32-x64/`：可直接运行的目录（`DSH Desktop Bot.exe` 在顶层）；
- `DSH-Desktop-Bot-0.1.4-win32-x64.zip`：发布资产；
- `DSH-Desktop-Bot-0.1.4-win32-x64.zip.sha256`：SHA-256 校验文件。

发布包关闭了 asar（DSH profile 需要从普通文件路径加载包内 `runtime/`）。首次使用时可在引导页
点击“一键配置运行环境”，或手动运行包内 `resources/app/scripts/install-profile.mjs` 把 runtime
安装到 DSH profile；具体步骤、解压目录移动后的注意事项和已知限制见
[docs/RELEASE.md](docs/RELEASE.md)（压缩包顶层也会附带一份 `README-RELEASE.md`）。

## 首次启动初始化

Electron 壳首次启动时会在**独立的初始化窗口**中显示引导页，完成前不会打开主工作台窗口，也不启动 agent
（`/api/models` 等接口返回 409）。点击“开始使用”后初始化窗口关闭，主工作台窗口打开。
「设置 → 关于 → 重新运行初始化」同样会打开独立的初始化窗口并关闭主窗口。引导页可以：

- 自动检测 DeepSeek Harness；安装位置、配置名称等技术项收在“手动设置”里，可手动填写或粘贴 `DeepSeek Harness.exe` 路径；
- 运行环境未就绪时，点击“一键配置运行环境”，自动新建专用 profile（默认 `clawdev`）并安装 runtime；
  只创建新 profile 或修复本应用已装 runtime 的 profile，不会修改其他已有 profile 或 DSH Desktop 保留的 `desktop`；
  新建请使用专用名称（不要用 `web`/`headless` 等 DSH 内置模板名），并会校验 runtime 指向当前应用；
- 选择工作区文件夹：默认 `~/.dsh-desktop-bot-worker`，不能放进源码仓库；
- 检测并选择默认模型，设置操作权限和外观（深色/浅色）；系统数据目录与自发反馈在设置中调整。

完成后配置写入系统应用数据目录的 `settings.json`，再按选定的 DSH 目录和 profile 启动 runtime。
如果重新初始化时直接关闭初始化窗口，应用会退出；历史对话与记忆仍保留，下次启动仍会进入初始化。

## 路径与配置

DSH 安装目录、profile、工作区和主题不再写死在启动代码里。默认值与配置方式：

| 用途 | 默认值 / 配置方式 |
|---|---|
| 系统数据目录 | `<平台应用数据目录>/DSH Desktop Bot/data`（Windows：`%APPDATA%\DSH Desktop Bot\data`） |
| 默认工作区 | `~/.dsh-desktop-bot-worker`；初始化或「设置 → 权限 → 工作区」中修改 |
| DSH 安装目录 | 初始化时选择/检测，保存为 `settings.dsh.installRoot` |
| DSH profile | 初始化时选择，保存为 `settings.dsh.profile` |
| 初始主题 | 初始化时选择，默认深色，保存为 `settings.theme` |

开发/调试可用 `CLAW_UI_DATA`、`CLAW_DSH_ROOT`、`CLAW_PROFILE`、`DSH_HOME` 覆盖对应默认值；
设置 `CLAW_UI_DATA` 时，Electron 的 userData 也会落到该目录下的 `.electron-user-data`。

## 快速开始

若 PATH 上没有 Node，可用 DSH 自带的 Node（下面的路径以实际 DSH 安装目录为准）：

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"

# 1. 可选：手工安装 runtime 到指定/已有 profile（默认 clawdev，幂等；引导页也可一键配置运行环境）
& $node scripts/install-profile.mjs

# 2. 打包 UI 并运行确定性测试（npm test 会先自动打包）
& $node app/build.mjs
& $node --import ./test/support/isolated-env.mjs --test "test/unit/*.test.mjs" "test/integration/*.test.mjs"

# 3. 真实链路（会调用模型，约 6 秒）
& $node scripts/e2e-real-runtime.mjs --report docs/test-rounds/artifacts/e2e-latest.json

# 4. 走 Bot 核心门面的真实链路（UI 接入路径）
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
- 通过 `package.json` 里的测试脚本运行时，会由 `test/support/isolated-env.mjs` 把
  `HOME` / `USERPROFILE` / `APPDATA` / `TEMP` / `DSH_HOME` 指向仓库外同级的 `.tmp/test-isolated-*`，
  并清掉继承的 `CLAW_*` 配置，不触碰真实用户目录或真实 DSH profile；
  直接运行 `node --test` 不会加载这层隔离，测试请走 `npm test` / `npm run test:*`。
  不要把 `~`、`$env:USERPROFILE` 或由它们拼出的目录当作递归删除目标。
- 首次初始化写工作区前会校验 DSH 安装目录、profile runtime 和工作区路径；工作区不允许落在源码仓库里。
