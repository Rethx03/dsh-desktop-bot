# 第 12 轮 · 修正：主题切换 / 设置页对齐 / 移除硬塞的 memory（目标模式后修复轮）

- 日期：2026-12-13
- 背景：用户实测发现三个问题——主题切换失效、设置页与输入框没有对齐原型、记忆模块违背"记忆下线"的决定
- 结论：三个问题都已修；测试 102/102；截图见 `docs/imgs/ui-settings-v0.2.png`、`ui-theme-light-v0.2.png`

---

## 1. 主题切换为什么"没反应"

`claw-messages` 的 `createStream` 只在容器**没有** `data-theme` 属性时才写入主题：

```js
if (!container.hasAttribute('data-theme')) container.setAttribute('data-theme', options.theme)
```

而 `destroy()` 只移除 `cm-root` / `cm-stream` 两个 class，**不删 `data-theme`**。所以第二次创建 stream 时，
它看到旧属性就跳过设置——切主题永远沿用第一次的值。这是读源码定位的真因，不是猜测。

修复：

```js
stream.destroy();
stream = null;
streamEl.innerHTML = '';
streamEl.removeAttribute('data-theme');   // ← 关键
ensureStream(theme).render(model.messages);
```

另外两处加固：

- **流式输出中途切主题**：重建 stream 会让正在用的 controller 失效，所以本轮进行中先记住 `pendingTheme`，等 `turn.ended` 再重建；
- **设置页/主窗口主题同步**：设置视图也带 `data-theme`，否则设置页始终是深色。

验证方式：用 Electron 的 `CLAW_CAPTURE_JS` 在真实窗口里**点击**浅色按钮，再截图（不是改配置刷新）。
截图 `ui-theme-light-v0.2.png` 是浅色工作台，证明点击路径生效。

## 2. 设置页与输入框对齐

设置页原来做成居中弹窗，原型是**整窗布局**。已按原型重排：

| 项 | 原型 | 现在 |
|---|---|---|
| 布局 | 46px 标题栏 + 196px 侧栏 + 内容区 | 同（整窗，不再弹窗） |
| 标题栏 | 14px 主题色 mark + 标题 + 关闭按钮 | 同 |
| 侧栏 | 196px，分组标题 11px，导航项 36px/圆角 9 | 同 |
| 内容区 | 内边距 30/36/32，标题 20px | 同 |
| 分组卡片 | 圆角 14、行高 56、内边距 12/20、标签 14px | 同 |
| 分段控件 | 2px 内衬 + 28px 项 + 选中浅底（不是主题色填充） | 同 |
| 开关 | 40×23，无边框，白色 18px 圆点 | 同 |

输入框也对齐了原型：`focus-within` 用主题色描边 + 3px 柔光环；textarea 内边距 4/0/4/2、行高 1.6、最高 120px、自身不出描边；发送键 30×30，**空输入时透明**（disabled 态）。

## 3. 移除硬塞的 memory（以及同类问题审计）

`memory` 是我上一轮为了"让 memory 消息有内容"自己造的最小记忆子系统，违背了"记忆/角色设定下线"。
已整块删除：

- `src/core/memory.js`、记忆单测、`/api/memories*`、core 的记忆写入与撤销；
- chat-model 的 `memory.written/removed` 折叠；
- claw-messages 的 `memory` 类型现在**不使用**——不为了填类型硬造事件。

顺带审计出并处理了同类"硬塞"：

| # | 问题 | 处理 |
|---|---|---|
| 1 | 小动作（after_turn 输出）被渲染成 `notice` 卡 | `notice` 语义是异常提示；改为**状态栏短暂提示**，不占消息卡 |
| 2 | 每轮都发 `turn.summary`，纯聊天也有一张统计卡 | 只在用过工具/产出文件时发 |
| 3 | 连接页写死「已登录」 | 改为按实际 provider 显示（`由 Harness 管理 · provider` / 未配置） |
| 4 | 「检查连接」看起来像联网测试 | 文案改为「读取模型目录，不消耗额度」，实现就是 `listModels` |

仍保留的一处重叠：`artifact` 卡与 write/edit 的工具卡会同时出现（一个表示动作，一个表示产物）。
按需求 `artifact` 是八种消息之一，暂不隐藏；若嫌吵可以后续只留产物卡。

## 4. 测试与证据

- 全量 **102/102**（纯聊天不产总结、after_turn 不进消息流等用例已更新）
- 截图（Electron 实拍）：
  - `ui-settings-v0.2.png`：整窗设置页（深色）
  - `ui-theme-light-v0.2.png`：真实点击切换后的浅色工作台
- mock 新增 `chat` 模式（纯文本、无工具），用于验证"纯聊天不产总结卡"

## 5. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node app/build.mjs
$env:CLAW_UI_DATA='.tmp\ui-live-data'; & $node electron/launch.mjs
# 截图（真实点击切主题）：
# $env:CLAW_URL_SUFFIX='?noevents=1&still=1'
# $env:CLAW_CAPTURE_JS='document.querySelector("#theme-seg [data-theme=light]").click()'
```
