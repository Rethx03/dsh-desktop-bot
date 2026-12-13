/**
 * 用户消息气泡的 text 渲染器。
 *
 * 附件排版规则（和输入框一致）：
 *   - 图片：单独一行缩略图（.cm-msg-atts，沿用组件样式）
 *   - 文件：作为行内标签嵌在正文里（`[[att:N]]` 是发送时写入 prompt 的位置标记），
 *     对应 atts[N]；文字和标签一起换行。
 * 发送时 runtime 会把 `[[att:N]]` 从送给模型的正文本里剥掉，只留附件内容块。
 * 没有标记的旧消息退化为「文件标签在前、正文在后」。
 */

const FILE_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/></svg>';

export const ATTACH_TOKEN = /\[\[att:(\d+)\]\]/g;

/** 把带位置标记的 prompt 拆成文本段与文件段；纯函数，方便单测。 */
export function splitPromptSegments(text) {
  const source = String(text ?? '');
  const segments = [];
  let last = 0;
  ATTACH_TOKEN.lastIndex = 0;
  let match = ATTACH_TOKEN.exec(source);
  while (match !== null) {
    if (match.index > last) segments.push({ type: 'text', text: source.slice(last, match.index) });
    segments.push({ type: 'file', index: Number(match[1]) });
    last = match.index + match[0].length;
    match = ATTACH_TOKEN.exec(source);
  }
  if (last < source.length) segments.push({ type: 'text', text: source.slice(last) });
  return segments;
}

/** 附件按「图片 / 文件」分开。 */
export function partitionAttachments(atts) {
  const images = [];
  const files = [];
  for (const item of Array.isArray(atts) ? atts : []) {
    if (item?.kind === 'image') images.push(item);
    else if (item?.kind === 'file') files.push(item);
  }
  return { images, files };
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fileChip(doc, file) {
  const chip = el(doc, 'span', 'claw-inline-file');
  const icon = el(doc, 'span', 'claw-inline-ico');
  icon.innerHTML = FILE_ICON;
  chip.appendChild(icon);
  chip.appendChild(el(doc, 'span', 'claw-inline-name', file.name ?? ''));
  if (file.size) chip.appendChild(el(doc, 'span', 'claw-inline-size', file.size));
  return chip;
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

    const body = el(doc, 'div', 'claw-user-body');
    const text = String(item.text ?? '');
    const segments = splitPromptSegments(text);
    const used = new Set();

    if (segments.some((segment) => segment.type === 'file')) {
      for (const segment of segments) {
        if (segment.type === 'text') {
          if (segment.text) body.appendChild(doc.createTextNode(segment.text));
          continue;
        }
        const file = atts[segment.index];
        if (!file || file.kind !== 'file') {
          body.appendChild(doc.createTextNode(`[[att:${segment.index}]]`));
          continue;
        }
        used.add(segment.index);
        body.appendChild(fileChip(doc, file));
      }
      // 标记之外的旧附件（例如手工构造的消息）追加在末尾，保证文件不丢
      for (const file of files) {
        if (!used.has(atts.indexOf(file))) body.appendChild(fileChip(doc, file));
      }
    } else {
      // 没有位置标记：文件标签在前，正文在后
      for (const file of files) body.appendChild(fileChip(doc, file));
      if (text) body.appendChild(doc.createTextNode(text));
    }

    node.appendChild(body);
    return node;
  };
}
