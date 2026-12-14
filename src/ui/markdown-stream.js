/**
 * 流式 Markdown 的就地补丁。
 *
 * claw-messages 的 stream.update 是「整条消息换一个节点」，而 .cm-root > *
 * 带入场淡入动画：节点一换，动画就从头再播一遍。流式期间按节流重绘，
 * 整条回复看起来就是一直闪。
 *
 * 这里让消息节点始终不动，只把离屏渲染出来的新内容按块比对后打进已有节点：
 *   - 完全相同的块原样留着（图片不重载、选中文字不丢）；
 *   - 只有文本变了的节点直接改文本节点；
 *   - 含链接、按钮的块一旦有变化就整块换新——它们的回调里带着渲染时的内容
 *     （代码全文、链接地址），留着旧节点会让回调过期；
 *   - 结构对不上的块整块替换。
 */

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const INTERACTIVE_TAGS = new Set(['A', 'BUTTON']);

/** 节点本身或它的子孙里有没有链接、按钮。 */
function hasInteractive(node) {
  if (node.nodeType !== ELEMENT_NODE) return false;
  if (INTERACTIVE_TAGS.has(node.tagName)) return true;
  return Array.from(node.childNodes).some(hasInteractive);
}

function sameAttributes(current, incoming) {
  const left = current.attributes;
  if (left.length !== incoming.attributes.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (incoming.getAttribute(left[i].name) !== left[i].value) return false;
  }
  return true;
}

/**
 * 把 incoming 的子节点按顺序打进 current；能就地改的不换节点。
 * 进来这里的子树都不含链接、按钮（调用方已经整块换掉了）。
 */
function patchChildren(current, incoming) {
  const oldKids = Array.from(current.childNodes);
  const newKids = Array.from(incoming.childNodes);
  for (let i = 0; i < newKids.length; i++) {
    const next = newKids[i];
    const old = oldKids[i];
    if (!old) {
      current.appendChild(next);
      continue;
    }
    if (old.isEqualNode(next)) continue;
    if (hasInteractive(old) || !patchNode(old, next)) current.replaceChild(next, old);
  }
  while (current.childNodes.length > newKids.length) current.removeChild(current.lastChild);
}

/** 能就地改就改并返回 true；改不了返回 false，交给调用方整块替换。 */
function patchNode(current, incoming) {
  if (current.nodeType !== incoming.nodeType) return false;
  if (current.nodeType === TEXT_NODE) {
    if (current.data !== incoming.data) current.data = incoming.data;
    return true;
  }
  if (current.nodeType !== ELEMENT_NODE) return false;
  if (current.tagName !== incoming.tagName) return false;
  if (!sameAttributes(current, incoming)) return false;
  patchChildren(current, incoming);
  return true;
}

/**
 * 把离屏渲染出来的 Markdown 打进已有容器。
 *
 * @param {HTMLElement} box 现有消息里的 .cm-md
 * @param {HTMLElement} next 离屏渲染结果的 .cm-md
 * @returns {boolean} 是否打进去了
 */
export function patchMarkdown(box, next) {
  if (!box || !next) return false;
  patchChildren(box, next);
  return true;
}
