# 第 11 轮 · 八种消息对接（3/3）：image / memory（目标模式第 4 轮）

- 日期：2026-12-13
- 目标：补齐 image 与 memory，让八种消息全部有后端事件
- 结论：**八种全通**；测试 103/103；Electron 截图 `docs/imgs/ui-media-memory-v0.1.png`

---

## 1. image

**接口**：`ctx.attachments.readImage(ref) → { ref, data: Uint8Array }`（已核对服务契约）。

**实现**：
- runtime 在 `tool/result` 里扫 `message.content` 的 `image` 块；
- 用 `readImage` 读字节 → `data:<mediaType>;base64,...` → 发 `image` 帧；
- 读失败或超过 4MB 跳过，不影响本轮；
- 协议新帧 `image{src, caption}`；UI 折叠成 `image` 卡。

**决策**：走 data URL 而不是本地路径——Electron 渲染进程不需要额外权限，回放也不依赖临时文件。

## 2. memory

**取舍**：DSH 没有记忆子系统，所以做一个**最小记忆**（不是记忆页）：
- `src/core/memory.js`：追加 / 列出 / 删除，JSON 落盘；
- 触发点：自发反馈产出的观察（非「无」）→ 写入记忆 → 发 `memory.written`；
- UI 的 memory 卡带「撤销」→ `POST /api/memories/undo` → 发 `memory.removed`，卡片移除；
- 设置页仍然没有「记忆」页（保持你之前的决定），但消息卡可用。

## 3. 验收：八种消息 × 后端事件

| 消息 | 后端事件 | 验证方式 |
|---|---|---|
| plan | `tool/call` todo 类解析 → `plan` 帧 | 富消息截图 |
| progress | 同轮后续 todo 更新 | 富消息截图（2/3 进度条） |
| summary | 核心聚合 `turn.summary` | 富消息 / 媒体截图 |
| artifact | write/edit 成功 → `artifact` 帧 | 富消息截图（notes.md） |
| image | 工具结果 image 块 → `image` 帧 | 媒体截图 |
| memory | 自发反馈观察 → 核心 `memory.written` | 媒体截图（带撤销） |
| agents | subagent 工具开始/结束 → `agents` 帧 | 富消息截图 |
| choice | `user-questions/request` 瀑布 → `question` 帧 | 选择截图 |

## 4. 测试

- 全量 **103/103**（3.7s）：新增 image 帧、记忆存储 4 条、核心图片 1 条、核心记忆 1 条、server 记忆 1 条、UI 图片/记忆 1 条。
- mock 新增 `MOCK_MODE=image` 与 `MOCK_MODE=media`（图片 + 小动作 → 记忆）。

## 5. 本轮踩的坑

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 记忆卡不显示，但事件已落盘 | 之前一个多文件补丁被整体拒绝，chat-model 的 memory 分支没打上；单测只断言「撤销后没有记忆」，等于没测到 | 补上分支，并把单测改成先断言写入、再断言撤销 |
| 2 | 图片卡显示成一个小点 | mock 用的是 1×1 PNG | 预期行为，只验证渲染通路 |

## 6. 八种消息之外

- Electron 壳与原型样式见第 08 轮；
- 问答卡与选择交互见第 10 轮；
- 记忆页仍未上线（按之前的决定），当前只有消息卡与撤销。

## 7. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=60000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
$env:CLAW_MOCK_MODE='media'; & $node scripts/seed-ui-demo.mjs --data .tmp/ui-media-data --mock
$env:CLAW_MOCK='1'; $env:CLAW_UI_DATA='.tmp\ui-media-data'; $env:CLAW_CAPTURE='docs/imgs/ui-media-memory-v0.1.png'
& $node electron/launch.mjs
```
