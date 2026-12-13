# 第 07 轮 · UI 验收补齐（目标模式第 2 轮）

- 日期：2026-12-13
- 目标：暗色主题、设置页、审批卡的可见验收；补自动化证据
- 结论：**通过**。截图 5 张；测试 72/72；设置跨重启持久化

---

## 1. 本轮交付

| 项 | 说明 |
|---|---|
| 审批卡 | claw-messages 的 `ask` 卡在真实会话里渲染，允许/拒绝可回传 |
| 暗色主题 | `data-theme=dark` 全量生效；切换时重建 stream 并重放消息 |
| 设置页截图参数 | `?settings=1&pane=permissions\|connection\|appearance...` 直接定位到某页 |
| 截图稳定参数 | `?noevents=1`（不连 SSE）、`?still=1`（关动画，避免截到淡入中间态） |

截图（`docs/imgs/`）：

| 文件 | 内容 |
|---|---|
| `ui-workbench-v0.1.png` | 工作台：会话列表、思考块、工具卡、小动作 |
| `ui-approval-v0.1.png` | 审批卡：需要确认：写入文件 / 允许 / 拒绝 |
| `ui-settings-v0.1.png` | 设置：形象页（10 套 blobmark 预设 + 状态预览） |
| `ui-settings-permissions-v0.1.png` | 权限页：自动执行 / 每次确认（默认每次确认）+ 工作区 |
| `ui-settings-connection-v0.1.png` | 连接页：账号只读、模型目录、检查连接 |
| `ui-dark-v0.1.png` | 暗色主题下的审批场景 |

## 2. 问题与修复

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 切换主题后消息全没了 | 旧实现只 `stream.clear()`，没重建也没重放 | 新增 `resetStreamForTheme()`：销毁 stream → 重建 → `render(model.messages)` |
| 2 | 暗色截图文字发灰、像禁用态 | 截到 claw-messages 的入场淡入中间态 | 增加 `?still=1`，全局关动画后重截，对比度正常 |
| 3 | 连续两次 Edge 截图，第二次不生成文件 | 同一时刻多个 headless 实例争用命名管道 | 每次截图用独立 `--user-data-dir`，并串行执行 |
| 4 | 设置页默认页签错位 | 形象 pane 缺 `hidden`（上一轮已修） | 本轮补 `?pane=` 直达参数，顺带验证五个页签 |
| 5 | 截图时页面永远「加载不完」 | SSE 长连接让 headless 的 virtual-time 不收敛 | `?noevents=1` |

## 3. 新增自动化测试

| 测试 | 覆盖 |
|---|---|
| 设置跨服务重启持久化 | PUT → 杀进程 → 同数据目录重启 → 值仍在 |
| 关闭自发反馈后不再带 after_turn | 设置关闭后，新一轮事件里既无 `after_turn` 帧也无 `afterTurn` 摘要 |

全量：**72/72，2.8s**（单元 39 + 集成 33）。

## 4. 验收对照

| 目标项 | 状态 | 证据 |
|---|---|---|
| 工作台 UI 可交互 | ✅ | 截图 + API 测试 |
| claw-messages 消息体 | ✅ | text/thinking/tool/ask/notice 实测 |
| blobmark 形象 | ✅ | 10 预设、状态联动 |
| 设置页五项（删记忆） | ✅ | 权限/连接截图，形象页截图 |
| 权限两档 | ✅ | 默认「每次确认」，PUT 生效 |
| 自发反馈协议层 | ✅ | `after_turn` 帧 + 摘要 + 关闭开关测试 |
| 工具名中文表 | ✅ | 单测 4 条（含未知回退） |
| 对接测试链路 | ✅ | 72 测试 + 真模型一轮 4.9s |

## 5. 仍未做（不在本次目标内）

1. `allow_session` 未接 UI（按要求保留不接）。
2. plan / progress / summary / artifact / image / memory / agents / choice 八种消息缺后端事件。
3. 主题切换、页签切换只做了代码路径与静态验证，**没有**真实点击自动化（无 Playwright）。
4. Electron 壳与打包未做，当前是浏览器 + 本地服务。

## 6. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node app/build.mjs
$env:CLAW_MOCK='1'; $env:CLAW_MOCK_MODE='approval'; $env:CLAW_UI_PORT='8792'; & $node app/server.mjs
# 截图：
#   http://127.0.0.1:8792/?noevents=1&still=1
#   http://127.0.0.1:8792/?settings=1&pane=permissions&noevents=1&still=1
```
