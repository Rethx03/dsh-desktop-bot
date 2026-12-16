# Round 26：桌宠模式、模型同步 / 思考强度与形象眼睛（v0.1.4 开发中）

- 日期：2026-12-16
- 结论：本轮把工作台扩展为可常驻桌面的桌宠模式（全屏视线追踪、全局输入、待命文件、系统托盘），补上 DSH Desktop 模型提供商同步与思考强度配置，并为形象增加眼睛外观；随后按两轮代码审查意见收紧了模型选择校验、同步回滚测试、runtime 维护窗口、附件失败清理、光标轮询与文档。自动化 **244/244**；三套 UI bundle 构建通过；真实 DSH profile 同步与真实应用的设置页交互已验证。
- 背景：用户连续提出桌宠待机动作、文件叠放、全局输入 / 托盘、模型只能选 `deepseek-account`、设置页刷新同步 DSH profile、模型下拉二级思考强度等反馈；最后针对本轮改动做了一次集中审查。

## 改动

- 桌宠模式（`electron/main.cjs`、`electron/preload.cjs`、`app/public/pet.*`）：
  - 最小化 / 关闭工作区后进入桌宠模式，窗口置顶显示；关闭工作区改为最小化到任务栏，工作台可通过任务栏、托盘或右键菜单召回。
  - 全屏视线追踪：主进程按 33ms 轮询 `screen.getCursorScreenPoint()`，仅当光标坐标变化时向桌宠窗口推送 IPC；渲染端用头像中心到屏幕边界的归一化计算视线，鼠标静止约 1.4s 后待机动画收起。布局变化（回复展开 / 收起、窗口高度变化）时用最后已知光标位置重算点击穿透命中。
  - 同一时间只显示一个回复组件；最终汇总回答约 3 秒后消失；文件托盘绝对定位覆盖在 Bot 身体下半部，最多展示 3 个图标 + `+N`。
  - 单击触发戳一下、拖动移动并保存位置；全局快捷键 `Ctrl+Shift+Space` 打开全局输入窗；托盘菜单可打开工作台 / 全局输入 / 退出。
  - 主进程按 `pet:set-interactive` 开关窗口点击穿透：只有形象与回复区接收鼠标；`ResizeObserver` 在布局变化时刷新命中。
- 模型目录与同步（`app/server.mjs`、`src/core/model-catalog.js`、`src/core/model-sync.js`）：
  - 设置 → 连接 → 模型新增「刷新」按钮：读取 DSH Desktop 的 `desktop` profile 中 `llm-pi-ai` 等模型提供商条目，合并进 Bot 当前 profile，保留目标 profile 的非模型条目、注释与 `!!js` 标签；配置变化时重启 DSH runtime 并重读目录。
  - 模型选择归一化集中到 `normalizeModelSelection()`：路由必须存在于当前目录；思考强度必须是该模型公布的 `reasoning_options`，否则清空回默认；`PUT /api/settings` 与 `ensureModel()`（启动恢复、setup/complete、刷新同步）共用同一规则，未知模型返回 400。
  - 同步写文件与 runtime 重启/回滚抽成 `writeProfileAndReload()`，支持注入文件读写和 runtime 回调；启动失败会恢复原 patch 并恢复旧 runtime，单元测试覆盖成功、回滚、目标文件原本不存在、回滚失败四种路径。
  - 同步期间在 `ClawCore` 上打开 maintenance 闸门（`beginMaintenance/endMaintenance`），`core.send()` 拒绝新轮次；`/api/turn` 在落盘附件后、真正发送前再次检查，消除“通过路由检查后被连带掐掉”的窗口。
- 思考强度（`app/public/app.js`、`src/ui/model-options.js`、`runtime/index.js`）：
  - 模型下拉中带思考强度的模型显示右箭头；点击进入二级列表，列出模型公布的档位；有默认档位时高亮并标「默认」，无默认档位时额外提供「默认」项。触发器和二级列表均显示当前生效档位。
  - 设置模型保存 `reasoningEffort`，`/api/turn` 下发 `reasoning_effort`；runtime 对已存活 agent 调用 `agent.model.select()`（与 DSH API 一致），使设置页改动对当前会话下一轮生效；未指定强度时保持 DSH 适配器默认。
  - 二级列表支持鼠标与键盘：`↑/↓`、`→` 进入、`←/Esc` 返回、`Enter` 选定、`Tab` 关闭；沿用设置弹框的 Esc 先关菜单再关弹框。
- 形象眼睛（`src/core/avatar-eyes.js`、`app/public/app.js`、`app/public/pet.js`）：
  - 设置 → 形象支持眼睛外观「镂空 / 填充色」，颜色色板与取色器限制为 `#rrggbb`；旧设置没有眼睛字段时归一化为白色填充，README / RELEASE 已注明这一升级默认。
  - 眼睛归一化从 `src/ui/pet-utils.js` 移到 `src/core/avatar-eyes.js`，服务端与页面共用，避免服务端反向依赖 `src/ui`。
- 审查同步修正：README 点击穿透描述改为与实现一致；README 架构目录补入 `model-catalog.js`、`model-sync.js`、`model-options.js`、`avatar-eyes.js`；新增本记录。
  - 第二轮审查后补充：模型同步期间若 `core` 正处于 closeCore/ensureCore 空窗，非 `/api/turn` 的 API 请求返回 `CLAW_MODEL_SYNC_BUSY`（而不是误导性的 `CLAW_SETUP_REQUIRED`）；`/api/turn` 在写附件前与发送前都检查同步状态，被拦或 `core.send()` 失败时删除本次已落盘附件；同步标志与 maintenance 放进 `try/finally`，结束路径保证复位；写入失败与回滚写文件失败各有注入式用例。

## 验证

- `npm test`：**244/244**（新增 `model-catalog`、`model-options`、`avatar-eyes` 等单测文件；新增模型思考强度下发、模型选择归一化、runtime 维护窗口、附件失败清理以及回滚写入失败等用例）。
- `npm run ui:build`：`bundle.js`、`bundle-pet.js`、`bundle-pet-input.js` 及对应 CSS 全部产出。
- 真实 Electron + `~/.dsh/profiles/{desktop,clawdev}`：
  - 桌宠：鼠标移到桌宠窗口外仍能改变视线方向；鼠标停止后待机动画收起；单击触发表情反应且不打开工作台。
  - 模型同步：点击「刷新」后真实 profile 写入 `llm-pi-ai`（nairos）并重启 DSH runtime，模型目录由 2 个变为 5 个；第二次刷新显示「已是最新 · 5 个模型」，选中的 `reasoningEffort` 保留。
  - 思考强度：真实页面验证 DeepSeek 模型 `Off/Low/High(默认)/Max` 与 Nairos `默认/Low/High/Max`；选择后触发器、`/api/state` 与 `settings.json` 同步；键盘返回与重新进入正常。
  - 眼睛与形象：真实应用能加载新模块并展示填充色眼睛；旧设置升级默认填充已在文档注明。
- 未人工制造真实 DSH 启动失败；回滚路径由 `writeProfileAndReload()` 的注入式单测覆盖（含回滚失败标记）。

## 已知边界

- 模型同步只同步模型提供商配置；DSH Desktop 的 `agent-default-model`、UI 偏好等条目不会写入 Bot profile；API Key 仍走 DSH 全局凭据，不随 patch 复制。
- 桌宠主进程仍以 30Hz 轮询光标坐标（仅移动时发送 IPC）；光标静止且布局变化时由渲染端重算点击命中。多显示器缩放、跨屏拖动边界沿用既有屏幕坐标假设。
- 旧的自动生成设置没有眼睛字段，升级后默认白色填充（Blobmark 原始默认是镂空），可在设置中切回。
- 模型同步失败回滚依赖内存中的旧 patch 内容；若进程在写入后、重启前崩溃，需再次点击刷新或手工恢复 `cordis.patch.yml`。
- 引导页仍只选择默认模型，思考强度在设置中配置。
