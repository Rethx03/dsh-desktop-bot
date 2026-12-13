# 第 15 轮 · 修「图片没传过去 / 消息区只显示文件名」

- 日期：2026-12-14
- 用户反馈：输入图片后消息区只有文件名，而且图片没有真正传给模型
- 结论：两个都是真 bug，已定位根因并修复；测试 125/125；真实模型全链路验证通过

---

## 1. 根因一：把「背压」当成「写失败」（图片没传过去的真因）

`src/core/client.js` 的 `send()`：

```js
return this.#child.stdin.write(`${JSON.stringify(command)}\n`);   // ← 错
```

Node 的 `stream.write()` 返回 `false` 只表示**超过管道缓冲（背压）**，数据其实已经写进去了。
而 `execute()` 把 `false` 当成"stdin 不可写"，直接报 `CLAW_RUNTIME_EXIT: runtime stdin is not writable`。

于是**所有 >16KB 的命令**都会失败：
- 794KB 的图标（base64 约 1MB）→ 必挂
- 长 prompt（>16KB）→ 也挂
- 之前"第二轮对话崩"的假象，也是因为第二轮带了张大图

**修复**：`send()` 只判断 stdin 可写，`write` 的返回值忽略（背压交给 Node 管道自己处理）。

**测试**：`test/integration/client.test.mjs` 新增「大命令（>16KB）不算写失败」，100KB prompt 必须成功。

## 2. 根因二：重试丢附件

`retryLastPrompt()` 拿的是消息区渲染文本（`这个图片是什么？\n\n附件：source-icon.png`）当 prompt 重发，
附件本身完全没带上——用户看到的"模型说只收到文件名"就是这次重试造成的。

**修复**：
- 发送成功后把 `lastSend = { text, attachments }` 存在内存里；
- 重试用 `retryPayload()`（`src/ui/retry.js`）：有原始请求就原样重发（含 base64 附件），否则退回最后一条用户消息；
- 消息区不再把图片名混进 prompt 文本（图片单独渲染成图片卡，文件才显示「附件：名称」）。

**测试**：`test/unit/retry.test.mjs` 三条 + `test/unit/ui.test.mjs` 图片/文件名分离断言。

## 3. 图片进消息区（历史回放也看得到）

- 服务端把附件落盘到 `<dataDir>/uploads/<uuid>.<ext>`，`turn.started.attachments[]` 带 `url`；
- 新增 `GET /api/uploads/<file>` 回读（正确 Content-Type + 长缓存）；
- `chat-model` 收到带 `url` 的图片附件时，追加 `image` 消息卡（`src` 用 URL），所以**刷新/重放后图片仍在**；
- 样式上给图片卡限高 420px，避免一张大图吃掉整屏。

**测试**：server 集成测试验证「落盘 → URL 回读字节一致 + Content-Type 正确」；UI 测试验证图片卡在用户消息之后、且文本里没有图片名。

## 4. 附带修复：runtime 在回合开始前退出会自动重发

`src/core/recovery.js`：只有 `CLAW_RUNTIME_EXIT` 且**没有 session.bound**（说明这轮还没真正开始）时，
重启 runtime 并原样重发一次；已经跑过内容的回合绝不自动重发（避免重复执行工具）。
mock 新增 `dead_before_session` 模式与对应集成测试（第一进程读命令后直接退出，第二进程正常完成）。

## 5. 真实模型验证（非 mock）

| 用例 | 结果 |
|---|---|
| 1×1 PNG（96B）单轮 | completed，模型描述出像素颜色 |
| 794KB 图标 PNG 单轮 | completed，「蓝色，是一只鲸鱼形状的图标」 |
| 同一会话连续两轮（小图 → 大图） | 两轮都 completed，第二轮 `resumed: true` |
| HTTP 全链路（UI 同款路径）：上传 → 落盘 → URL 回读 | `uploadBytes=794838`、字节完全一致、模型真的看到了图 |
| 100KB 长 prompt | completed |

截图：`docs/imgs/ui-image-message-v0.4.png`（消息区显示原图 + 模型回答）。

## 6. 这轮新增的覆盖

| 层 | 用例 |
|---|---|
| 单元 | user-content（saveImage/admitEncodedFile 参数、错误码）4 条；retryPayload 3 条；shouldRetryRuntimeExit 3 条 |
| 集成 | client 大命令背压 1 条；server 附件落盘/回读 1 条；core runtime 重启重发 1 条；UI 图片渲染 1 条 |
| 真机 | 上表 5 项，全部真实模型 |

**总测试：125/125 通过。**

## 7. 教训

- 传输层的返回值语义要按 Node 文档来：`write() === false` 是背压，不是错误；
- 端到端要覆盖"大 payload"和"重试"这两条容易被跳过的路径；
- 之前只测了 96 字节小图，正好绕过 16KB 阈值——这种"小样本碰巧通过"是最危险的假绿。
