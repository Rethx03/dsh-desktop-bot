# DSH Desktop Bot Windows 便携版

这是 DSH Desktop Bot 的 Windows x64 便携版：解压后运行 `DSH Desktop Bot.exe`，不需要安装。

## 前置条件

- Windows 10/11 x64。
- 已安装 DeepSeek Harness（当前在 0.3.0-rc.2 上验证）。
- 一个安装了 DSH Desktop Bot runtime 的 DSH profile。

## 首次使用

1. 将压缩包解压到固定位置（例如 `D:\Apps`），会得到 `D:\Apps\DSH Desktop Bot-win32-x64`。安装 profile 后不要移动或重命名这个目录。
2. 在解压目录的父目录（例如 `D:\Apps`）安装 profile runtime（幂等操作，只需首次使用或移动目录后执行）。包内已带脚本，可以用系统 Node，或使用 DSH 自带的 Node：

   ```powershell
   $node = "D:\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
   $env:CLAW_DSH_ROOT = "D:\DeepSeek Harness"
   & $node ".\DSH Desktop Bot-win32-x64\resources\app\scripts\install-profile.mjs"
   ```

   - 按实际路径调整 `$node` 和 `$env:CLAW_DSH_ROOT`；如果脚本能自动检测到 DSH 安装目录，可以省略 `CLAW_DSH_ROOT`。
   - 默认安装到 `clawdev` profile；也可以在命令末尾追加 profile 名称。
   - 使用系统 Node 时，把 `& $node` 换成 `node` 即可。
3. 双击 `DSH Desktop Bot.exe`。
4. 在首次启动向导中选择 DSH 安装目录、装有 runtime 的 profile、工作区、模型、权限和主题；完成后才会启动 agent。
5. 之后可以在「设置 → 关于 → 重新运行初始化」重新配置。

## 注意

- profile 里的 runtime 指向当前解压目录。**移动或重命名 `DSH Desktop Bot-win32-x64` 目录后，需要重新执行第 2 步**。
- 可执行文件未做代码签名；Windows SmartScreen 可能会提示，请确认来源后再运行。
- 应用数据默认在 `%APPDATA%\DSH Desktop Bot\data`；默认工作区是 `%USERPROFILE%\.dsh-desktop-bot-worker`。
- 这是早期版本。已知限制（本地 API 无调用方认证；权限档「自动执行」当前对应 DSH 的 `never`，需要审批的操作会被拒绝；vendor 许可待确认）见仓库的 `README.md` 与 `docs/test-rounds/round-21.md`。
- 更多开发与配置说明见包内 `README.md` 和 `resources\app\docs\`；测试审计记录在仓库 `docs/test-rounds/`。
