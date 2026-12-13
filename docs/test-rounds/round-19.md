# 第 19 轮 · 流式 Markdown 渲染

- 日期：2026-12-14
- 需求：bot 回复的 Markdown 能不能边流式输出边渲染，而不是全部返回后再转换
- 结论：可以；流式阶段每 ~70ms 把当前累积文本交给 Markdown 渲染器重绘，实测流式中已经是格式化文本

---

## 1. 之前为什么只在结束时渲染

`claw-messages` 的 `beginText()` 流式阶段只往 `textEl` 写纯文本（快），`finish()` 时才按
`textRenderer`（默认 Markdown）整体重绘一次。所以流式过程中会看到 `**加粗**`、`## 标题` 这样的原始标记。

## 2. 现在的做法

- bot 文本消息不再用 `beginText()` 控制器，而是先在流里 append 一个 Markdown 节点，并记录 `{node, streamingMarkdown:true}`；
- 每次 `push`（delta）更新模型里的完整文本，然后**节流重绘**：`scheduleMarkdownRedraw` 用 70ms 定时器，
  拿当前完整文本调 `stream.update(node, message)`（内部走 Markdown 渲染器）；
- `finish` 时 `flushMarkdownRedraw` 取消挂起定时器、用最终文本再渲染一次，保证代码高亮/表格收尾完整；
- 重绘后调用 `stickToBottom()`，贴底时不打断跟随。

节流的取舍：每个 token 都重排 DOM 太重（marked + Prism），70ms 约 14 次/秒，
视觉上连续、CPU 也能接受；需要更快/更省可以调节 `MARKDOWN_REDRAW_MS`。

## 3. 验证（Electron 内取 DOM 状态，截图为流式中间态）

流式进行中（`composer[data-running=true]`、`botLength=2007`）时读取：

| 检查 | 结果 |
|---|---|
| 文本里出现原始 `**` | false |
| 文本里出现原始 `## ` | false |
| 已渲染 `<strong>` | true |
| 已渲染列表 `<ul><li>` | true |
| 标题 | 渲染为组件自己的 `cm-md-h` 节点（截图可见「第 9 节 spike 实测」） |

截图 `docs/imgs/ui-streaming-markdown-v0.9.png`：输入框显示「正在回复…」（还在流式），
消息区已经是格式化好的标题、加粗、有序/无序列表和内联代码。

## 4. 测试

- 全量 **131/131** 仍通过（这项是渲染行为，用 Electron 实拍 + DOM 断言验证，未新增单测）。
- 流式重绘逻辑集中在 `app.js` 的 `scheduleMarkdownRedraw` / `flushMarkdownRedraw`，
  失焦/主题重建时节点会被重建，不影响已有消息。

## 5. 已知取舍

- 每次重绘是整个 bot 消息节点替换，长回复时会有轻微重排；如果之后觉得卡，
  可以改成「按块增量」（只重绘最后一个不完整块）。
- 未闭合的 Markdown（比如刚打出一个 `**`）会先按普通文本显示，凑齐后再变成加粗，属正常现象。
