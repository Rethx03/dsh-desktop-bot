# 第 13 轮 · 工作区隔离：agent 不再在源码仓库里跑

- 日期：2026-12-13
- 背景：用户发现 bot 的工作目录就是源码仓库，工具调用真的在读/写 `repo/.tmp/...`
- 结论：默认工作区移到仓库外，可在设置里改，旧会话被冻结；测试 104/104

---

## 1. 默认工作区

- 默认值：`C:\Users\<user>\ClawWorkspace`（`os.homedir()` 下，**不在源码仓库内**）；
- 服务启动时确保目录存在；
- `POST /api/conversations` 的 `cwd` 默认取 `settings.workspace`（不再用 `repoRoot`）。

## 2. 设置里可改（原生目录选择器）

- 设置 → 权限 → 工作区 增加「更改」按钮；
- preload 暴露 `window.clawShell.chooseDirectory()` → 主进程 `dialog.showOpenDialog({properties:['openDirectory','createDirectory']})`；
- 选中后 `PUT /api/settings {workspace}`，服务端校验并 `mkdir`，新对话生效；
- **校验**：工作区不允许放在源码仓库内（`isInside(repoRoot, next)` → 400）。

## 3. 旧会话冻结（安全兜底）

已存在的会话 `cwd` 仍在仓库里，继续使用等于继续让 agent 碰源码。
在 `POST /api/turn` 增加拦截：会话 `cwd` 在 `repoRoot` 内 → `409`，提示「这个会话的工作区在源码仓库里，已停用；请在新工作区开一个新对话」。
历史消息仍可回放，只是不能再执行。

## 4. 默认打开最近的会话

会话列表改为按创建时间倒序，启动时默认打开最近一个；因此新建的「新工作区」会话成为默认，
旧会话需要手动点开（点了执行会被 409 拦住）。

## 5. 测试

- 全量 **104/104**；新增两条 server 集成：
  - 工作区默认在仓库外 + 可通过 `PUT` 切换且新对话使用新目录；
  - 仓库内旧会话执行被 409 拒绝。
- 实测：`state.workspace = C:\Users\REDACTED_USER\ClawWorkspace`；旧会话 `POST /api/turn` 返回 409。

## 6. 遗留

- 旧会话的历史仍在（未删除），如需清理由用户决定；
- 工作区切换只对新对话生效（DSH 会话与 cwd 绑定，不能中途改）。
