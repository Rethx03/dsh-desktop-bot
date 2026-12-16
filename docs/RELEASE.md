# DSH Desktop Bot Windows 便携版

这是 DSH Desktop Bot 的 Windows x64 便携版：解压后运行 `DSH Desktop Bot.exe`，不需要安装。

## 前置条件

- Windows 10/11 x64。
- 已安装完整的 DeepSeek Harness（当前在 0.3.0-rc.2 上验证；profile 安装需要安装目录内带 `resources/runtime` 的 pnpm，不完整的安装会被拒绝/忽略）。

## 首次使用（推荐：引导页一键配置运行环境）

1. 将压缩包解压到固定位置（例如 `D:\Apps`），会得到 `D:\Apps\DSH Desktop Bot-win32-x64`。安装 profile 后不要移动或重命名这个目录。
2. 双击 `DSH Desktop Bot.exe`，会先打开**独立的初始化窗口**。在引导页确认 DeepSeek Harness 已被识别；如果还没有装好本应用 runtime 的 profile，点击 **一键配置运行环境**。默认使用 `clawdev` 配置，如需更换安装位置或配置名称，展开“手动设置”。
   程序会调用本机 DSH CLI 新建专用 profile 并挂载 runtime；只创建新 profile 或修复本应用已装 runtime 的 profile，不会修改其他已有 profile，也不会修改 DSH Desktop 保留的 `desktop`。
   新建 profile 请使用专用名称；`desktop` 和 `web`/`headless`/`acp`/`sdk` 等 DSH 内置模板名不能用于新建。
3. 运行环境显示“已就绪”后，可点“测试连接”读取可用模型；也可以直接点“开始使用”，使用自动选择完成初始化。初始化窗口随后关闭，主工作台窗口打开。
4. 之后可以在「设置 → 关于 → 重新运行初始化」重新配置；它也会打开独立的初始化窗口（主窗口随之关闭）。引导页只展示首次使用必要项；系统数据目录、桌宠模式等可在设置中调整；自发反馈固定开启，不提供开关。

## 手动安装 / 使用已有 profile

如果引导页一键配置不可用，或者你想把 runtime 安装到一个已有的 DSH profile，可以在解压目录的父目录（例如 `D:\Apps`）手动执行包内脚本。包内已带脚本，可以用系统 Node，或使用 DSH 自带的 Node：

```powershell
$node = "D:\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
$env:CLAW_DSH_ROOT = "D:\DeepSeek Harness"
& $node ".\DSH Desktop Bot-win32-x64\resources\app\scripts\install-profile.mjs"
```

- 按实际路径调整 `$node` 和 `$env:CLAW_DSH_ROOT`；如果脚本能自动检测到 DSH 安装目录，可以省略 `CLAW_DSH_ROOT`。
- 默认安装到 `clawdev` profile；也可以在命令末尾追加 profile 名称。
- 使用系统 Node 时，把 `& $node` 换成 `node` 即可。
- 手动方式允许向已有 profile 添加 runtime（保留原有 bundles）或修复 runtime 链接；`desktop` 仍会被拒绝。
- 安装失败时，若 profile 是本次新建的，程序会清理半成品，可直接重试；已有 profile 不会被自动删除。
- 若此前打开过引导页，安装完成后可在“手动设置”里点击“重新检测”，或重新打开应用。
- 重新初始化时如果直接关闭初始化窗口，应用会退出；历史对话和记忆不会丢失，下次启动仍会进入初始化。

## 注意

- profile 里的 runtime 指向当前解压目录。**移动、重命名 `DSH Desktop Bot-win32-x64` 目录，或同时保留新旧两个解压目录时，需要重新执行安装（一键配置或手动脚本）**，让 profile 指向当前应用；指向旧目录的 profile 会被标记为未就绪。
- 可执行文件未做代码签名；Windows SmartScreen 可能会提示，请确认来源后再运行。
- 应用数据默认在 `%APPDATA%\DSH Desktop Bot\data`；默认工作区是 `%USERPROFILE%\.dsh-desktop-bot-worker`。
- 桌宠模式开启时（设置 → 常规，默认开启），最小化或关闭工作区后，工作区窗口会最小化到任务栏并切到桌宠模式（不会直接退出）：待机视线跟随整个屏幕的鼠标；单击桌宠触发“戳一下”，按住可拖动；工作台可通过任务栏、系统托盘图标或桌宠右键菜单打开，右键菜单也可退出应用。`Ctrl+Shift+Space` 打开全局输入框；把文件拖到桌宠身上会叠放在身体下半部待命，提交需求时一起发送；每轮汇总回答显示 3 秒后自动消失。
- 设置 → 连接 → 模型的“刷新”会把 DSH Desktop（`desktop` profile）里的模型提供商配置同步到 Bot 使用的 profile，并重读模型目录；配置变化会重启 DSH runtime，API Key 继续使用 DSH 的全局凭据。带思考强度的模型在下拉中有二级档位列表，选择结果随模型一起保存并作用于后续轮次（含当前会话）。
- 设置 → 形象新增眼睛外观（镂空 / 填充色）。为兼容旧配置，未保存过眼睛设置的旧数据升级后会采用白色填充眼睛（Blobmark 原始默认是镂空），可在设置中随时改回。
- 设置 → 常规新增「桌宠模式」开关（默认开启）：关闭后关闭工作台会直接退出应用，不创建桌宠、托盘图标，也不注册全局输入快捷键。自发反馈固定开启，不再提供开关。
- 这是早期版本。已知限制（本地 API 无调用方认证；权限档「自动执行」当前对应 DSH 的 `never`，需要审批的操作会被拒绝；vendor 许可待确认）见仓库的 `README.md` 与 `docs/test-rounds/round-21.md`；一键配置的边界见 `docs/test-rounds/round-22.md`；初始化页改版见 `docs/test-rounds/round-23.md`；独立初始化窗口见 `docs/test-rounds/round-24.md`；初始化页视觉收尾见 `docs/test-rounds/round-25.md`；桌宠 / 模型同步 / 思考强度 / 眼睛见 `docs/test-rounds/round-26.md`；设置页三项调整见 `docs/test-rounds/round-27.md`。
- 更多开发与配置说明见包内 `README.md` 和 `resources\app\docs\`；测试审计记录在仓库 `docs/test-rounds/`。
