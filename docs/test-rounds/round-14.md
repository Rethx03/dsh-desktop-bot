# 第 14 轮 · 输入框附件 / 多行 / 滚动辅助 / 历史输入线

- 日期：2026-12-13
- 需求（用户）：输入框支持图片和文件、5 行封顶自适应高度、与消息区拉开距离、
  上翻时回到底部按钮 + 底部渐隐、右侧历史输入横线（悬停展开 20 字摘要）
- 结论：五项全部落地；附件是真链路（DSH `attachments` 服务），不是 UI 摆设；测试 113/113

---

## 1. 附件（图片 / 文件）

**协议**：`execute.attachments[]{kind,name,mediaType,data}`，data 为裸 base64。
服务端校验：最多 8 个、总大小 20MB、kind 只能是 image/file。

**runtime**（`buildUserContent`）：

- `image` → `ctx.attachments.saveImage({data, mediaType, name})` → `{ type:'image', attachment }`
- `file` → `ctx.attachments.admitEncodedFile({data, name})` → `{ type:'file', attachment }`

这些是 DSH 自己的内容块契约（从安装包里核对过 `ImageBlock` / `FileBlock` 类型）。

**真机验证（真实模型，非 mock）**：

| 用例 | 结果 |
|---|---|
| 发 1×1 PNG 并问「图里是什么」 | `completed`，模型答「这是一张 1×1 像素的纯粉红色图片」→ 模型真的看到了图 |
| 发 secret.txt，让读暗号 | `completed`，回复 `CLAW-CODE-778` → 文件句柄可读 |

**UI**：回形针按钮 → 图片/文件两项菜单；图片显示 52×52 缩略图，文件显示图标+名称+大小；
右上角 × 移除；支持拖拽进输入框、粘贴截图；发送时读成 base64 一并提交；
用户气泡里会带上「附件：xxx」便于回放。

## 2. 多行自适应（5 行封顶）

`autoGrow()` 按 `line-height × 5 + padding` 算上限，超过后 `height` 定住、`overflow-y:auto`。
实测：8 行文本 → `height=116px scroll=176 overflow=auto`，只显示 5 行，其余滚动。

## 3. 与消息区的距离

`.stream` 底部内边距 12 → 28px；`.composer-dock` 顶部 0 → 6px；合计约 34px 呼吸距离。

## 4. 回到底部 + 底部渐隐

`.stream-wrap.is-scrolled` 时：底部 88px 渐隐层显示；居中圆形下箭头按钮出现。
离底部 >140px 才出现，贴底时自动消失；点击平滑滚到底。

## 5. 右侧历史输入线

消息流右侧一列 22×2px 横线（最多最近 20 条用户输入），悬停时线变主题色并向左弹出
单行气泡，文本压成空格、超过 20 字截断加 `…`；点击滚到对应消息。
主题重建后 `entryNodes` 会清空，点击逻辑按 DOM 里的 `.cm-msg--user` 顺序兜底。

## 5.1 修正：文件引用在输入区里，不在图片行

第一版把图片和文件都堆在输入框上方的 `.composer-atts` 行里，和原型不符。
原型是两处：

- 图片：`.composer-atts` 缩略图行（输入框上方）；
- 文件：`.composer-field` 里的 `.composer-refs` 内联引用，**与文本同一区域、在光标前**。

已按原型拆开：`renderAttachments()` 把 image 渲染成 `.att--image` 放进 `#composer-atts`，
file 渲染成 `.ref`（图标 + 文件名 + 移除键，高 26px）放进 `#composer-refs`。
截图 `docs/imgs/ui-composer-refs-v0.3.png`：图片在上方一行，`notes.md` 在文本左侧。

## 6. 测试

- 全量 **113/113**（新增：execute 附件协议、用户消息带附件名、server 附件校验与 turn.started 透传）
- 截图：`docs/imgs/ui-composer-dark-v0.3.png`（附件 chips + 5 行封顶 + 回到底部 + 右侧横线）、
  `ui-composer-attach-v0.3.png`、`ui-composer-multiline-v0.3.png`

## 7. 备注

- 工作区里有一批**另一个会话留下的未提交 UI 改动**（空状态、停止/等待按钮、toast、模型下拉、
  取消轮次的卡片收尾等），本轮的附件/滚动/横线是在它们之上做的；提交时一并纳入。
- 附件读入在渲染进程完成（FileReader → base64），大文件会占内存；已限制单文件 8MB、总数 20MB。
