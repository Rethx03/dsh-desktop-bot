/**
 * 用户消息气泡的 text 渲染器。
 *
 * claw-messages 默认把所有 atts（图片 + 文件）渲染成同一行；这里按输入框的排法重排：
 *   - 图片：单独一行缩略图（.cm-msg-atts，沿用组件样式）
 *   - 文件：和正文同一行（图标 + 名称 + 大小），跟输入框里的 .ref 一致
 * 非用户消息、或没有附件的 user 消息一律交回默认 Markdown 渲染器。
 */

const FILE_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/></svg>';

/** 附件按「图片 / 文件」分开；纯函数，方便单测。 */
export function partitionAttachments(atts) {
  const images = [];
  const files = [];
  for (const item of Array.isArray(atts) ? atts : []) {
    if (item?.kind === 'image' && item.src) images.push(item);
    else if (item?.kind === 'file') files.push(item);
    else if (item?.kind === 'image') images.push(item);
  }
  return { images, files };
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {(item: object, ctx: object) => HTMLElement} defaultRenderer
 * @returns {(item: object, ctx: object) => HTMLElement}
 */
export function createTextRenderer(defaultRenderer) {
  return (item, ctx) => {
    const atts = Array.isArray(item?.atts) ? item.atts : [];
    if (item?.role !== 'user' || atts.length === 0) return defaultRenderer(item, ctx);

    const { doc } = ctx;
    const { images, files } = partitionAttachments(atts);
    const node = el(doc, 'div', 'cm-msg cm-msg--user');

    if (images.length > 0) {
      const row = el(doc, 'div', 'cm-msg-atts');
      for (const image of images) {
        const img = el(doc, 'img', 'cm-msg-att-image');
        img.src = image.src;
        img.alt = image.name ?? '';
        row.appendChild(img);
      }
      node.appendChild(row);
    }

    // 文件 + 正文同一行，换行时自然折到下一行（和输入框的 .composer-field 一致）
    const line = el(doc, 'div', 'claw-user-line');
    for (const file of files) {
      const chip = el(doc, 'span', 'claw-att');
      const icon = el(doc, 'span', 'claw-att-ico');
      icon.innerHTML = FILE_ICON;
      chip.appendChild(icon);
      chip.appendChild(el(doc, 'span', 'claw-att-name', file.name ?? ''));
      if (file.size) chip.appendChild(el(doc, 'span', 'claw-att-size', file.size));
      line.appendChild(chip);
    }
    if (item.text) line.appendChild(el(doc, 'div', 'claw-user-text', item.text));
    node.appendChild(line);

    return node;
  };
}
