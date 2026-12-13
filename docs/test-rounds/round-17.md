# 第 17 轮 · 附件显示进用户消息气泡（图片 + 文件）

- 日期：2026-12-14
- 反馈：附件应该像输入框那样显示在**用户消息气泡内**（图片缩略图 + 文件标签），不是单独一张图片卡；
  非图片文件不能只显示文件名，且要证明文件真的传给了 DSH
- 结论：改用 claw-messages 原生的 `TextMessage.atts`；图片、文件都在气泡里；真实模型验证两者都到达 DSH

---

## 1. 为什么之前是错的

claw-messages 的文本消息本身就支持附件：

```js
// schema.js
TextMessage.atts: Attachment[]   // { kind:'image'|'file', name, size?, src? }
```

渲染成气泡内的一行附件（`.cm-msg-atts`：图片 96×72 缩略图，文件是图标+名称+大小），
和输入框里的样式同源。我第一版却把图片拆成独立的 `image` 卡、文件名拼进正文，
既不符合原型也不是组件设计用法。

## 2. 现在的实现

- server：附件落盘时记录 `size`（字节数），`turn.started.attachments[]` = `{kind,name,url,size}`；
- chat-model：用户消息 = `{ kind:'text', role:'user', text: prompt, atts:[...] }`，
  `atts` 由附件映射：图片带 `src`（回读 URL），文件带格式化后的 `size`（如 `28 B`）；
- 不再追加独立图片卡，也不再把「附件：xxx」写进正文；
- 服务端返回的 `url` 让历史回放也能显示缩略图（不依赖内存 base64）。

## 3. 非图片文件是否真的到了 DSH

**真机验证（HTTP 全链路，和 UI 同一条路径）**：

一次消息同时带图片 + 文本文件，真实模型回答：

> 图标是蓝色的鲸鱼形状……文件里的暗号是 **FILE-OK-2026**。

- 图片：`test-icon-256.png`（38813 B），模型描述出蓝色鲸鱼；
- 文件：`secret.txt`（28 B），模型读出了文件内容里的暗号（说明 DSH 侧 `admitEncodedFile` 存的文件被工具读到）；
- 两个附件的回读 URL 都 200，字节与原始文件完全一致。

截图：`docs/imgs/ui-attachment-bubble-v0.6.png` —— 用户气泡里同时出现鲸鱼缩略图和
`secret.txt 28 B` 标签，下面是模型回答，还有一张 DSH 的「读取文件」工具卡（路径是 DSH attachments 目录）。

## 4. 测试

- 全量 **125/125**；
- UI 单测改为断言气泡 `atts`：`[{kind:'image', src, size:'4.0 KB'}, {kind:'file', size:'5 B'}]`，正文不含文件名，且不再有独立 image 消息；
- server 集成测试断言 `turn.started.attachments[].size` 与落盘字节一致。

## 5. 教训

图片和非图片是两条不同的后端路径（`saveImage` vs `admitEncodedFile`），
之前只测了图片显示，没有把「文件内容能被模型读到」纳入覆盖——这次补上了真机验证。
