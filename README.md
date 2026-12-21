<div align="center">
  <img src="app/public/icon.png" width="88" alt="DSH Desktop Bot" />
  <h1>DSH Desktop Bot</h1>
  <p><strong>把 DeepSeek Harness 变成你的桌面助手。</strong></p>
  <p>
    一个不自己造 agent 内核的桌面客户端：会话、记忆、审批与回放留在本机产品层，<br />
    真正的「执行」——工具、沙箱、模型、凭据——全部交给 DeepSeek Harness（DSH）。
  </p>
  <p>
    <img src="https://img.shields.io/badge/version-0.2.1-10a37f?style=flat-square" alt="version 0.2.1" />
    <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-4b5563?style=flat-square" alt="Windows 10/11 x64" />
    <img src="https://img.shields.io/badge/node-%3E%3D22-4b5563?style=flat-square" alt="Node.js >= 22" />
  </p>
</div>

<p align="center">
  <img src="docs/imgs/ui-workbench-v0.2.png" width="920" alt="主工作台：计划、进度、工具调用、产物与本轮总结卡片" />
</p>
<p align="center"><sub>主工作台：一次任务里的计划卡、进度卡、工具调用、产物与「本轮总结」。<br />截图由仓库自带的截图工具生成，演示数据来自 mock runtime，不调用模型。</sub></p>

## 这是什么

DSH Desktop Bot 把 DSH 当执行引擎：Bot 核心（`src/core`）通过一条 stdin/stdout 上的 JSON Lines 协议，驱动装在 DSH profile 里的 `claw-runtime`；runtime 在 DSH 进程内建会话、跑一轮、把过程翻译成帧。应用自己不实现 agent 内核。

```
工作区 UI ──► Bot 核心 (src/core) ── stdin/stdout JSONL ──► claw-runtime (runtime/) ──► DSH 内核
                    │                                                  │
                    └─ 会话 / 事件 / 记忆 / 审批（产品态）               └─ 工具 / 沙箱 / 模型 / 凭据（执行态）
```

| 留在本应用（产品态） | 交给 DSH（执行态） |
| --- | --- |
| 会话、episode 与事件回放 | 工具调用与沙箱 |
| 记忆与上下文注入 | 模型与推理 |
| 审批 / 追问的人机交互 | 账号登录态与凭据 |
| 初始化引导、设置、附件 | 进程内 runtime（profile 插件） |

这样分工的好处：换内核时 UI 订阅的事件词表不变（见 [docs/PROTOCOL.md](docs/PROTOCOL.md) §4），产品层的会话连续性、记忆和审计也不受执行端实现影响。

> 命名：代码里的 `ClawCore` / `claw-runtime` / `clawdev` / `@claw/dsh-runtime` 是沿用的内部命名；产品名是 DSH Desktop Bot。

## 功能一览

| 能力 | 说明 |
| --- | --- |
| 首次启动引导 | 独立窗口，三步（运行环境 / 工作区 / 偏好设置）完成配置；完成前不启动 runtime |
| 一键配置运行环境 | 调用本机 DSH CLI 新建专用 profile（默认 `clawdev`）并安装 runtime，不动其他 profile |
| 对话工作台 | 主 Bot 对话支持计划、进度、工具、产物、本轮总结卡片和流式 Markdown；输入框自动增高（最多 5 行） |
| DSH 原生任务与交付 | Job 显示后台输出并支持停止，Goal 支持暂停、继续和清除，Workflow 显示成员进度并支持单独取消。卡片随会话回放，`present` 声明的工作区文件可以从交付卡下载。 |
| 子 Bot 工作台 | 主 Bot 异步委派到独立 DSH 会话，可多轮追问、睡眠、唤醒和归档。左侧选择子 Bot 可旁观对话，主会话用折叠卡显示回调，并提示子 Bot 待审批 |
| 桌宠模式 | 最小化 / 关闭工作区后窗口最小化到任务栏并置顶显示 Bot；待机视线跟随整个屏幕的鼠标；单击触发戳一下、拖动移动；工作台通过任务栏、托盘或右键菜单打开；回复组件只显示一行摘要，最终汇总回答 3 秒后自动消失；可在设置 → 常规关闭（关闭后不创建桌宠 / 托盘 / 全局输入，关闭工作台直接退出） |
| 全局输入与喂文件 | `Ctrl+Shift+Space` 打开全局输入框；拖文件到 Bot 身上待命（最多叠放展示 3 个，悬停可查看全部并移除），发送需求时才随消息处理 |
| 审批与追问 | DSH 的 `approval/request` 与 `userQuestions` 经协议帧到宿主，UI 出卡片，决策回传 |
| 附件 | 图片走 `saveImage`、文件走 `admitEncodedFile`，都变成 DSH 用户消息的内容块；支持拖拽与粘贴截图 |
| 记忆与上下文 | 身份 / 状态 / 核心记忆注入 DSH；本轮召回与上一段交接作为 sourced 上下文消息注入 |
| Episode 轮转 | 任务边界后懒切换到新 DSH session，带上状态、episode 摘要与记忆交接 |
| 崩溃恢复与回放 | runtime 死亡后自动重启并用同一 `session_id` 冷恢复；事件落盘，重开即可渲染 |
| 模型目录与同步 | `listModels()` 返回 provider → model；设置 → 连接 → 模型的「刷新」会把 DSH Desktop（`desktop` profile）里的模型提供商同步到 Bot 使用的 profile，再重读模型目录；支持思考强度的模型在下拉中提供二级列表，可选择档位并随模型保存 |
| 自动更新 | 安装版启动时通过 `electron-updater` 检查 GitHub Releases 并后台下载；`设置 → 关于` 显示检查/下载进度与「重启安装」，退出应用时也会自动安装已下载的更新。便携版与开发版不走自动更新 |
| 权限两档 | 每次确认 / 自动执行（语义见「已知边界与限制」） |
| 深浅主题 | 初始化与设置中切换 |
| 形象与眼睛 | 设置 → 形象可切换形状、颜色与眼睛外观（镂空或填充色）；未保存过眼睛设置的旧配置升级后默认白色填充（Blobmark 原始默认是镂空） |

DSH 会话保持连接时，主 Bot 工作台可控制对应的 Job、Goal 和 Workflow。子 Bot 工作台可查看任务状态并下载已声明的交付文件。

### 界面

**初始化窗口**：独立顶层窗口，整窗铺满；左侧品牌与步骤，右侧三段配置，窗口按钮在右上角。

![初始化窗口](docs/imgs/ui-setup-wizard-v0.2.png)

**设置 → 连接**：模型下拉与引导页的默认模型下拉是同一个组件（分组、键盘导航、ARIA 一致）；设置里带思考强度的模型会显示右箭头，点开后二级列表列出 Off / Low / High / Max 等档位，模型有默认档位时高亮并标「默认」，没有默认档位时额外提供「默认」项。选中的模型与思考强度一起保存，并在之后每一轮（包括当前会话）生效；未显式选择时按模型默认档位执行。模型旁「刷新」会先读取 DSH Desktop 的 `desktop` profile，把其中的模型提供商（如 `llm-pi-ai` 里的第三方提供商）同步到 Bot 当前的 DSH profile；Bot profile 中其它条目、注释和标签保持原样。配置有变化时重启 DSH runtime 再重读模型目录，API Key 继续使用 DSH 的全局凭据。引导页仍只选模型默认值，思考强度在设置页配置。截图为 mock 模式。设置共五页：形象 / 常规 / 连接 / 权限 / 关于；系统数据目录和版本更新在「关于」页。

![设置-连接](docs/imgs/ui-settings-connection-v0.2.png)

**设置 → 常规**：主题与「桌宠模式」开关（默认开启）。开启时最小化 / 关闭工作台进入桌宠模式，并启用全局输入快捷键和托盘图标；关闭时关闭工作台直接退出应用，不创建桌宠、托盘，也不注册全局输入快捷键。自发反馈固定在后台开启，不再提供开关。

**设置 → 形象**：形状、颜色与眼睛外观；眼睛、眼睛颜色两行的字段和选项排在同一行，可切换填充 / 镂空并选择色板或自定义颜色。未保存过眼睛设置的旧配置升级后默认白色填充（Blobmark 原始默认是镂空），可在设置里改回。

**浅色主题**：

![浅色主题](docs/imgs/ui-theme-light-v0.3.png)

## 快速启动

### 1. 安装版（推荐）

前置：Windows 10/11 x64；已安装完整的 DeepSeek Harness（当前在 0.3.0-rc.2 上验证）并已登录。

1. 下载 `DSH-Desktop-Bot-Setup-<version>-x64.exe` 并运行。安装向导默认按当前用户安装到 `%LOCALAPPDATA%\Programs\DSH Desktop Bot`（不需要管理员权限），也可以选择为所有用户安装或修改安装目录。
2. 安装完成后启动 `DSH Desktop Bot`，会先打开独立的初始化窗口；按引导确认 DSH、配置 profile 和工作区。
3. 安装版启动时会自动检查 GitHub Releases 上的新版本并在后台下载；`设置 → 关于 → 版本更新` 可以看到进度、手动检查或「重启安装」。已下载的更新也会在退出应用时自动安装。便携版和开发版不走自动更新。
4. 本仓库为 public，自动更新会直接读取 GitHub Releases，无需额外配置；若使用 private fork 或内部镜像，仍可提供只读的 `GH_TOKEN` / `GITHUB_TOKEN`，或通过 `CLAW_UPDATE_URL` 指向可访问的 generic 更新源。

安装/升级会保留 `%APPDATA%\DSH Desktop Bot\data` 和 DSH profile；卸载默认不删除用户数据与 DSH profile，但 profile 里的 runtime 指向被移除的安装目录，需要重新安装或重新运行初始化。详细说明见 [docs/RELEASE.md](docs/RELEASE.md)。

### 2. 便携版

前置：Windows 10/11 x64；已安装完整的 DeepSeek Harness（当前在 0.3.0-rc.2 上验证）并已登录。

1. 把 `DSH-Desktop-Bot-<version>-win32-x64.zip` 解压到固定目录（例如 `D:\Apps`）。**安装 profile 之后不要再移动或重命名解压目录**。
2. 运行 `DSH Desktop Bot.exe`，会先打开独立的初始化窗口。
3. 引导页确认 DSH 已被识别；没有可用 profile 就点「一键配置运行环境」（默认 `clawdev`，安装位置与配置名称收在「手动设置」里）。
4. 运行环境显示「已就绪」后，可以点「测试连接」读取可用模型，也可以直接点「开始使用」。初始化窗口关闭，主工作台窗口打开。

手动安装 profile 的脚本用法、移动目录后的处理和注意事项见 [docs/RELEASE.md](docs/RELEASE.md)。

### 3. 从源码运行

前置：Node.js ≥ 22；真实链路需要本机已装 DSH 并登录。

```powershell
npm ci                 # 安装依赖（electron、electron-builder、esbuild 与 vendor 包）
npm run ui:build       # 打包 UI：app/public/bundle.js、bundle-pet.js、bundle-pet-input.js 与 CSS
npm run ui:electron    # 启动桌面壳；首次运行进入初始化窗口
```

PATH 上没有 Node 时，可以用 DSH 自带的 Node（路径以实际安装目录为准）：

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node app/build.mjs
& $node electron/launch.mjs
```

不装 DSH、不调模型的调试方式：

```powershell
npm run ui:seed        # 用 mock runtime 造一份演示会话，写入 .tmp/ui-demo-data
$env:CLAW_MOCK = '1'; $env:CLAW_UI_DATA = '.tmp/ui-demo-data'
npm run ui:start       # 浏览器打开 http://127.0.0.1:8787
```

### 4. 测试

```powershell
npm test               # 单元 + 集成（mock runtime + runtime/ 契约单测）
npm run test:unit      # 只跑单元测试
npm run e2e:core       # 真实模型：走 ClawCore 门面的两轮对话
npm run e2e:approval   # 真实模型：审批链路（--decision allow|allow_session|deny）
```

真实链路的 e2e 默认用 `deepseek-account` + `deepseek-flash`（复用桌面端登录态），可用 `CLAW_E2E_PROVIDER` / `CLAW_E2E_MODEL` 换模型；profile 用 `CLAW_DSH_PROFILE`（默认 `clawdev`）。

## 首次启动初始化

Electron 壳启动时按服务端状态决定开哪个窗口：需要初始化时**只**创建独立的 setup 窗口（1080×760，无边框），主工作台窗口在初始化完成后才打开；已完成初始化时直接创建主窗口。「设置 → 关于 → 重新运行初始化」会重置服务端状态、打开 setup 窗口并关闭主窗口。浏览器直接访问本地服务时，页面内仍保留 `setup-screen` 作为兜底。

引导页可以：

- 自动检测 DeepSeek Harness；找不到时「手动设置」自动展开，可手动选择或粘贴安装位置、填写配置名称；
- 运行环境未就绪时点「一键配置运行环境」：调用本机 DSH CLI 新建专用 profile 并挂载 runtime。只创建新 profile，或修复本应用已装 runtime 的 profile；不会修改其他已有 profile，也不会修改 DSH Desktop 保留的 `desktop`。新建请用专用名称，`desktop` 与 `web` / `headless` / `acp` / `sdk` 等 DSH 内置模板名不能用于新建；
- 选择工作区文件夹（默认 `~/.dsh-desktop-bot-worker`，不能放进源码仓库）；
- 读取模型目录并选择默认模型，设置操作权限与外观。

完成后配置写入系统应用数据目录的 `settings.json`，再按选定的 DSH 目录和 profile 启动 runtime。如果重新初始化时直接关闭 setup 窗口，应用会退出；历史对话与记忆仍保留，下次启动仍会进入初始化。

## 桌宠模式

在「设置 → 常规 → 桌宠模式」开启时（默认开启），工作区窗口最小化或点击关闭后进入桌宠模式：工作区窗口最小化到任务栏（不会退出，任务栏按钮保留），Bot 的形象置顶显示在桌面上。关闭桌宠模式后，最小化按普通窗口处理，关闭工作台直接退出应用，不创建桌宠、托盘与全局输入。

- **移动与点击**：按住形象拖动可以移动桌宠，位置保存在数据目录的 `pet-window.json`；移动距离不足 6px 时判定为单击，单击形象触发「戳一下」的弹跳反应，不会打开工作台。工作台通过任务栏图标、系统托盘图标或桌宠右键菜单打开；右键菜单还可打开全局输入框或退出应用。
- **全屏视觉追踪**：待机时 Bot 的视线跟随鼠标在整个屏幕（多显示器时为所有屏幕的并集）内移动；鼠标离开桌宠窗口后也会继续追踪，而不是只在窗口内生效。鼠标停止移动约 1.4 秒后待机动作会收起，之后每隔几秒会偶尔眨眼、瞥一眼或点个头；运行中、拖动中、拖着文件悬停时不会插动作。
- **全局输入**：按 `Ctrl+Shift+Space` 打开独立的全局输入框，`Enter` 发送，`Esc` 关闭。输入框是 Spotlight 风格的单条搜索栏，样式跟随设置里的主题，并提示待命文件的数量。
- **喂文件**：把文件拖到 Bot 身上，形象会放大并泛起边缘光；松手后文件小图标直接叠放在 Bot 身体下半部。叠放最多展示 3 个，超过的部分收成 `+N` 徽标；悬停或点击叠放的图标会展开待命文件列表，可逐个移除。文件在提交前不会上传，只有通过全局输入框发送需求时才作为附件随消息处理。单次最多 8 个文件、单个不超过 8MB。
- **回复展示**：Bot 正上方同一时间只显示一个过程组件（未处理的确认 / 提问优先，其次是最新组件），只有一行摘要（图标、标题、进度和状态点）。只有还在等你确认或回答的卡片会带展开入口，可以直接在桌宠上允许 / 拒绝 / 回答，处理完就收回成一行。轮次结束后组件被最终汇总回答替换：回答按 Markdown 渲染，收起时只露开头一截并渐隐，点一下气泡展开全文（可滚动）；回答默认 3 秒后自动消失，展开后放宽到 20 秒，在气泡上移动鼠标、滚动或点按会顺延倒计时；特别长的回答会附「在工作台查看」入口。
- **位置稳定**：Bot 的屏幕位置固定，不会因为过程组件展开 / 收起、汇总回答出现 / 消失或待命文件出现而移动。

## 架构与目录

```
src/protocol/     线协议：命令构造、帧解析、事件翻译（唯一协议真相源）
src/core/         client（传输层）/ store（产品态 + episode）/ memory-store / context / claw-core（UI 门面）/ model-catalog（模型选择归一化）/ model-sync（DSH profile 模型同步与回滚）/ avatar-eyes（形象眼睛取值域）
src/ui/           纯 UI 逻辑：事件→消息折叠、工具名展示表、模型选项整形、桌宠摘要与待命文件选择
runtime/          DSH profile bundle：热进程 JSONL 服务端
app/              工作台与桌宠：本地服务（API + SSE）+ 工作台 / 桌宠 / 全局输入页面
electron/         桌面壳：无边框窗口、独立初始化窗口、桌宠窗口 / 全局快捷键 / 全局输入、本地服务装配、update-controller（自动更新状态机）
scripts/          安装 profile、三条真实链路 e2e、演示数据、NSIS 安装包与便携版打包
electron-builder.yml  Windows NSIS 安装包、自动更新元数据与 GitHub 发布配置
.github/          tag 触发的 Release workflow（构建 Setup + 便携版并发布）
test/             单元测试（协议/存储）+ 集成测试（client、core × mock runtime）
vendor/           离线依赖包：blobmark、claw-messages
```

### 线协议

- 唯一数据通路：stdin/stdout 上的 JSON Lines，一行一个 JSON 对象；一次进程生命周期内 `ready` 恰好一帧且必须是第一帧。
- `session_id` 由宿主生成；只有同一 episode 真正建立过 DSH 会话（收到过 `session` 帧）的续接轮次才带 `expect_existing: true`，DSH 会话不存在时 runtime 回 `resume_rejected` 并整轮失败，不静默新建会话；首轮、轮转、重置后的首轮，以及还没建立过会话的失败轮次之后，都允许 create。
- 同一时刻只允许一个进行中的 `execute`，第二个返回 `protocol_error{BUSY}`；`cancel` 会映射到 DSH 的 `agent.cancel({ kind: 'user' })` 立即中止回合，`cancel` 早于 `session` 到达时由客户端记住并补发。
- 帧表、命令表、时序规则、事件翻译表与错误码（`CLAW_*` 前缀）见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

### 核心 API（UI 接入路径）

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

UI 只订阅 Claw 事件词表；核心额外产出 `turn.started`、`turn.ended`、`session.lost`、`approval.decided` 与 `turn.summary`。

### 附件与本机数据

- 附件落盘在数据目录的 `uploads/`，由 `app/server.mjs` 的 `/api/uploads/<file>` 回读；消息区预览与历史回放都走这个 URL，`turn.started.attachments[]` 里带 `url`。
- 「设置 → 关于 → 未引用的附件」可以检查并清理超过 24 小时、主 Bot 和子 Bot 历史均无引用的上传文件。确认后执行清理。
- 任务通知完整落盘后，调度账本可以去掉重复的回复和已有会话记录的委派原文。对话事件继续保留供回放。
- 应用图标：源图 `build/icon-source.png`，由 `python scripts/make-icon.py` 生成 `build/icon.ico`（多尺寸）、`build/icon.png` 与 `app/public/icon.png`。

## 记忆、上下文与 Episode

「单会话、有状态」拆成三个对象：**conversation**（产品层唯一会话，UI 与事件流连续）、**episode**（内部一段 DSH session，可轮换）、**memory**（应用自己持有的长期记忆，跨 episode）。

- 身份 / 规则（L0）进入 DSH system prompt section；当前状态（L1）与核心记忆（L2 pinned）作为动态 runtime context；普通记忆按当前用户输入做关键词召回，作为 sourced 的 user-role 上下文消息注入，不混入用户正文。
- 一轮结束后自动更新：计划/进度写入状态；用户明确说「记住……」入库为核心记忆；规则抽取自我陈述。
- Episode 轮转：轮换次数、空闲时间或显式 `newEpisode` 都会触发懒切换，新 session 的第一次请求带上交接摘要。

完整分层、自动整理与撤销见 [docs/CONTEXT.md](docs/CONTEXT.md)。

## 配置与路径

| 用途 | 默认值 / 配置方式 |
| --- | --- |
| 系统数据目录 | `<平台应用数据目录>/DSH Desktop Bot/data`（Windows：`%APPDATA%\DSH Desktop Bot\data`） |
| 默认工作区 | `~/.dsh-desktop-bot-worker`；初始化或「设置 → 权限 → 工作区」中修改，新对话生效 |
| DSH 安装目录 | 初始化时选择/检测，保存为 `settings.dsh.installRoot` |
| DSH profile | 初始化时选择，保存为 `settings.dsh.profile` |
| 初始主题 | 初始化时选择，默认深色，保存为 `settings.theme` |
| 桌宠位置 | 系统数据目录下的 `pet-window.json`；拖动后自动保存，窗口高度变化时保持底边位置 |

开发与调试用的环境变量：

| 变量 | 作用 |
| --- | --- |
| `CLAW_UI_DATA` | 数据目录；同时把 Electron 的 userData 落到该目录下的 `.electron-user-data` |
| `CLAW_UI_PORT` | 本地服务端口（默认 `8787`，Electron 壳用随机端口） |
| `CLAW_MOCK` / `CLAW_MOCK_MODE` | 使用 mock runtime / 选择其行为（`normal`、`rich`、`approval`、`crash` …） |
| `CLAW_REQUIRE_SETUP` / `CLAW_SKIP_SETUP` | 强制进入 / 跳过初始化 |
| `CLAW_DSH_ROOT` / `CLAW_DSH_PROFILE` / `CLAW_PROFILE` | 覆盖 DSH 安装目录与 profile |
| `DSH_HOME` | DSH 的 profile 根目录（默认 `~/.dsh`） |
| `CLAW_DEBUG_RUNTIME` | 把 runtime 的 stderr 透传到宿主 |
| `CLAW_CAPTURE` / `CLAW_CAPTURE_JS` / `CLAW_CAPTURE_DELAY` | 截图工具：输出路径、执行脚本、截图前等待 |
| `CLAW_URL_SUFFIX` | 追加到窗口 URL 的查询串（例如 `?settings&pane=connection`） |

## 发布（Windows 安装版 + 便携版）

先安装完整开发依赖（含 `electron`、`electron-builder` 与 `@electron/packager`），在仓库根目录执行：

```powershell
npm run package:win        # NSIS 安装版 + latest.yml / blockmap + SHA-256
npm run package:portable   # 便携版目录 + zip + SHA-256
npm run package:win:all    # 两者都构建
```

**安装版**由 [electron-builder.yml](electron-builder.yml) 配置：NSIS 辅助安装向导，默认按用户安装（无需管理员权限，可选所有用户或修改安装目录）、开始菜单与桌面快捷方式、卸载项，关闭 asar 以保留包内 `runtime/` 的普通文件路径。`package:win` 会先构建 UI，在 `.tmp/win-setup/` 生成 NSIS 安装包、`.blockmap` 与 `latest.yml`，校验版本/文件名并生成 SHA-256，再把发布资产复制到 `release/`：

- `DSH-Desktop-Bot-Setup-<version>-x64.exe`
- `DSH-Desktop-Bot-Setup-<version>-x64.exe.blockmap`
- `DSH-Desktop-Bot-Setup-<version>-x64.exe.sha256`
- `latest.yml`

**便携版**仍由 `scripts/package-portable.mjs` 生成 `DSH Desktop Bot-win32-x64/`、`DSH-Desktop-Bot-<version>-win32-x64.zip` 与 `.sha256`。两种包都关闭 asar，首次启动的引导页负责配置 DSH profile；安装/升级保留 `%APPDATA%\DSH Desktop Bot\data` 与 DSH profile，端口行为见 [docs/RELEASE.md](docs/RELEASE.md)。

### 自动更新

- 安装版内置 [electron-updater](https://www.electron.build/auto-update)：[electron/update-controller.cjs](electron/update-controller.cjs) 在启动时检查 GitHub Releases、自动下载并汇总状态；`设置 → 关于 → 版本更新` 可查看进度、手动检查或「重启安装」，已下载的更新也会在退出应用时自动安装。
- [electron-builder.yml](electron-builder.yml) 的 `publish` 指向公开仓库 `Rethx03/dsh-desktop-bot`；安装版直接读取 GitHub Releases，无需 token。若部署 private fork 或内部镜像，可提供只读 `GH_TOKEN` / `GITHUB_TOKEN`，或用 `CLAW_UPDATE_URL` 指向 generic 更新源（目录内提供 `latest.yml`、Setup 与 `.blockmap`）；`CLAW_DISABLE_UPDATE=1` 可临时关闭检查。
- 自动更新只适用于安装版；便携版与源码开发版不参与。自动更新从 v0.1.5 起可用，v0.1.4 及更早版本需要手动安装 Setup；v0.1.5 → v0.2.0 已通过公开仓库实测差分升级。
- [.github/workflows/release.yml](.github/workflows/release.yml) 在推送 `v*` tag 时校验 tag 与 `package.json` 版本一致、跑测试、构建 Setup 与便携版，先创建 draft Release、上传全部资产后再发布。先把 `package.json` 版本与 tag 对齐（如 `v0.2.0`）。
- workflow 支持通过 `CSC_LINK` / `CSC_KEY_PASSWORD` secrets 给 exe 与 Setup 做 Authenticode 签名；未配置时生成未签名包，SmartScreen 可能提示，且更新签名校验会因没有 publisherName 而跳过。正式发布建议配置证书。
- 安装版升级使用同一个安装目录，profile 里的 runtime 指向保持不变；卸载会移除程序文件但保留用户数据与 DSH profile，profile runtime 需要重新安装或重新初始化修复。完整使用说明见 [docs/RELEASE.md](docs/RELEASE.md)。

## 测试与验证

| 层 | 命令 | 说明 |
| --- | --- | --- |
| 单元 + 集成 | `npm test` | 使用隔离数据和模拟 runtime，包含退出、异常中断恢复、宿主工具失败、审批和异步回调 |
| 核心 e2e | `npm run e2e:core` | 真实模型，走 UI 会用的 `ClawCore` 门面 |
| 审批 e2e | `npm run e2e:approval` | 真实模型，验证审批帧到宿主、决策能回传 |
| 传输层 e2e | `npm run e2e` | 真实模型，新会话 + 续接各一轮 |

- 通过 `package.json` 的测试脚本运行时，`test/support/isolated-env.mjs` 会把 `HOME` / `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` / `TEMP` / `DSH_HOME` 指向仓库外同级的 `.tmp/test-isolated-*`，并清掉继承的 `CLAW_*` 配置。直接运行 `node --test` 不会加载这层隔离，测试请走 `npm test` / `npm run test:*`。
- 失败显形：resume 被拒、进程崩溃、握手超时、非法帧都有明确错误码，不静默降级。
- 逐轮审计记录在 [docs/test-rounds/](docs/test-rounds/)；最近一次（v0.2.0）结论与证据见 [round-29.md](docs/test-rounds/round-29.md)。
- README 里的截图可用仓库自带的截图工具复现（先 `npm run ui:seed` 造演示数据）：

  ```powershell
  $env:CLAW_MOCK = '1'; $env:CLAW_UI_DATA = '.tmp/ui-demo-data'
  $env:CLAW_CAPTURE = 'docs/imgs/shot.png'
  node electron/launch.mjs
  ```

## 已知边界与限制

| 边界 | 现状 |
| --- | --- |
| 并发 | 每个 runtime 同时执行一轮。主 Bot 与最多两个正在工作的子 Bot 并行，主 Bot 空闲后逐条处理回调 |
| 历史保留 | 对话事件日志达到 8 MiB 后开始新分段。对话和仍被引用的附件保留供完整回放，暂无自动过期 |
| 本地 API 认证 | 无调用方认证。只接受回环 `Host`、带 `Origin` 的请求必须同源；共享机器上其他本地进程仍可调用 `/api/*` |
| 「自动执行」语义 | 当前映射到 DSH `approval_policy=never`，即自动拒绝需要审批的操作，而不是自动放行 |
| 代码签名 | 默认构建未签名，Windows SmartScreen 可能提示；Release workflow 支持配置 `CSC_LINK` / `CSC_KEY_PASSWORD` 后对 exe 与 Setup 签名 |
| 安装 / 解压目录 | profile 里的 runtime 指向应用安装（或便携版解压）目录；便携版移动、重命名或同时保留新旧目录后需重新安装 profile。安装版在线升级保持同一目录；卸载不删除用户数据与 DSH profile，但 profile runtime 指向已移除的应用文件，需要重新安装或重新初始化 |
| 自动更新 | 仅 Setup 安装版支持；当前 public 仓库可直接读取 GitHub Releases，无需额外配置（private fork / 内部镜像可用只读 `GH_TOKEN` 或 `CLAW_UPDATE_URL`）；未签名更新因缺少 publisherName 不做签名校验；检查失败会在「设置 → 关于」显示并允许重试 |
| 桌宠与待命文件 | 待命文件只保存在桌宠窗口内存里，退出应用即丢失；全局快捷键被其他程序占用时无法注册（仅在主进程日志提示）；桌宠窗口只有形象和回复区接收鼠标，其余透明区域点击穿透 |
| vendor 许可 | `vendor/blobmark-0.4.0.tgz` 元数据为 `UNLICENSED`，公开或再分发前需确认；`claw-messages` 为 MIT |
| 其他低优先级项 | 事件追加失败会记录日志，运行会继续；after-turn 观察文本会进入 episode 摘要；首次轮转失败后已存 handoff 不会重放；`scripts/install-profile.mjs` 的 profile 参数未校验；「记住…」可保存明文凭据；请求体无上限；未加 CSP |

完整清单与建议见 [docs/test-rounds/round-21.md](docs/test-rounds/round-21.md) §5。

## 约束

- runtime 不从 npm 安装 `@deepseek-ai/*`：profile 的 `node_modules` 里没有它们，运行时会从 DSH 安装目录以绝对 `file://` URL 动态导入（Electron 的 asar 支持）。这是 profile 插件的硬约束，改动 `runtime/index.js` 时不要换成 bare import。
- 首次初始化写工作区前会校验 DSH 安装目录、profile runtime 和工作区路径；工作区不允许落在源码仓库里。
- 不要把 `~`、`$env:USERPROFILE` 或由它们拼出的目录当作递归删除目标。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/RELEASE.md](docs/RELEASE.md) | Windows 安装版与便携版：安装/升级/卸载、自动更新、前置条件、首次使用、手动安装 profile、注意事项 |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | 线协议 v1：帧、命令、时序规则、事件翻译表、错误码 |
| [docs/CONTEXT.md](docs/CONTEXT.md) | 上下文、记忆分层与 episode 轮转 |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | 核心 + runtime 链路的验收记录（历史版本） |
| [docs/ui/](docs/ui/) | 消息契约、设置评估 |
| [docs/test-rounds/](docs/test-rounds/) | 每轮测试与审计记录 |
