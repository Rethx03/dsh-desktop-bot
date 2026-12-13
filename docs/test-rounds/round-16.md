# 第 16 轮 · 图片消息固定高度等比缩放

- 日期：2026-12-14
- 反馈：图片能显示了，但太大，希望固定高度、等比缩放
- 结论：图片消息高度上限从 420px 收到 **200px**，宽度按比例自适应，不放大原图

---

## 改动

`app/public/styles.css`：

```css
.stream-inner .cm-msg-image img {
  max-height: 200px;
  width: auto;
  height: auto;
  max-width: 100%;
  object-fit: contain;
}
```

- 大图（如 1536×1536 图标）等比缩到 200px 高，宽度按原比例；
- 小图不放大（用 `max-height`，不是固定 `height`）；
- 超宽图仍受消息卡 76% 宽度限制。

## 验证

- Electron 内实测：1536×1536 的图标渲染尺寸从 420×420 → **200×200**（取 `getBoundingClientRect` 与 `getComputedStyle().maxHeight` 确认）
- 截图：`docs/imgs/ui-image-size-v0.5.png`

## 备注

如果之后想要「点开看大图」，可以在图片卡上加一个打开原图链接（`/api/uploads/<id>`），本轮没做。
