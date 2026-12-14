import assert from 'node:assert/strict';
import test from 'node:test';
import { patchMarkdown } from '../../src/ui/markdown-stream.js';

/* 最小 DOM 假身：只实现补丁用到的接口。 */
function text(data) {
  return {
    nodeType: 3,
    data,
    childNodes: [],
    parentNode: null,
    isEqualNode(other) {
      return other?.nodeType === 3 && other.data === this.data;
    },
  };
}

function detach(node) {
  if (node.parentNode) node.parentNode.removeChild(node);
}

function el(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    childNodes: [],
    parentNode: null,
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    },
    getAttribute(name) {
      return this.attributes.find((item) => item.name === name)?.value ?? null;
    },
    appendChild(child) {
      detach(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    replaceChild(next, old) {
      const index = this.childNodes.indexOf(old);
      assert.ok(index >= 0, '被替换的节点必须是子节点');
      detach(next);
      this.childNodes[index] = next;
      next.parentNode = this;
      old.parentNode = null;
      return old;
    },
    removeChild(child) {
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
      child.parentNode = null;
      return child;
    },
    isEqualNode(other) {
      if (!other || other.nodeType !== this.nodeType) return false;
      if (this.nodeType === 3) return this.data === other.data;
      if (this.tagName !== other.tagName || this.attributes.length !== other.attributes.length) return false;
      for (const attr of this.attributes) {
        if (other.getAttribute(attr.name) !== attr.value) return false;
      }
      return (
        this.childNodes.length === other.childNodes.length &&
        this.childNodes.every((child, index) => child.isEqualNode(other.childNodes[index]))
      );
    },
  };
  for (const child of children) node.appendChild(child);
  return node;
}

const box = (...children) => el('div', { class: 'cm-md' }, children);
const paragraph = (value) => el('div', { class: 'cm-md-p' }, [text(value)]);
const link = (value) => el('a', { class: 'cm-md-link', href: 'https://a.example' }, [text(value)]);
const textOf = (node) =>
  node.childNodes.map((child) => (child.nodeType === 3 ? child.data : textOf(child))).join('');

test('没变的块原样留着，只有文本变了的块也不换节点', () => {
  const first = paragraph('第一段');
  const second = paragraph('第二段');
  const live = box(first, second);
  patchMarkdown(live, box(paragraph('第一段'), paragraph('第二段，改了')));
  assert.equal(live.childNodes[0], first, '完全相同的块节点不变');
  assert.equal(live.childNodes[1], second, '只有文本变了的块也不换节点');
  assert.equal(textOf(second), '第二段，改了');
});

test('新来的块追加在末尾，旧块不动', () => {
  const first = paragraph('第一段');
  const live = box(first);
  patchMarkdown(live, box(paragraph('第一段'), paragraph('第二段')));
  assert.equal(live.childNodes.length, 2);
  assert.equal(live.childNodes[0], first);
  assert.equal(textOf(live.childNodes[1]), '第二段');
});

test('结构对不上的块整块替换，其余保留', () => {
  const first = paragraph('第一段');
  const live = box(first, paragraph('第二段'));
  const code = el('div', { class: 'cm-msg-code' }, [el('pre', {}, [text('const a = 1')])]);
  patchMarkdown(live, box(paragraph('第一段'), code));
  assert.equal(live.childNodes[0], first);
  assert.equal(live.childNodes[1], code);
  assert.equal(live.childNodes.length, 2);
});

test('属性变了的块整块替换', () => {
  const live = box(el('div', { class: 'cm-md-h', 'data-depth': '2' }, [text('标题')]));
  const next = el('div', { class: 'cm-md-h', 'data-depth': '3' }, [text('标题')]);
  patchMarkdown(live, box(next));
  assert.equal(live.childNodes[0], next);
});

test('内容变短时多余的尾部节点被移除', () => {
  const first = paragraph('第一段');
  const live = box(first, paragraph('第二段'));
  patchMarkdown(live, box(paragraph('第一段')));
  assert.equal(live.childNodes.length, 1);
  assert.equal(live.childNodes[0], first);
});

test('列表多一项：列表本身不换，只追加新项', () => {
  const item = el('li', {}, [text('一')]);
  const list = el('ul', { class: 'cm-msg-list' }, [item]);
  const live = box(list);
  patchMarkdown(live, box(el('ul', { class: 'cm-msg-list' }, [el('li', {}, [text('一')]), el('li', {}, [text('二')])])));
  assert.equal(live.childNodes[0], list);
  assert.equal(list.childNodes[0], item);
  assert.equal(list.childNodes.length, 2);
  assert.equal(textOf(list.childNodes[1]), '二');
});

test('含链接的块有变化就整块换新，回调拿到的才是最新内容', () => {
  const live = box(el('div', { class: 'cm-md-p' }, [text('见 '), link('文')]));
  const nextLink = link('文档');
  const nextParagraph = el('div', { class: 'cm-md-p' }, [text('见 '), nextLink]);
  patchMarkdown(live, box(nextParagraph));
  assert.equal(live.childNodes[0], nextParagraph);
  assert.equal(live.childNodes[0].childNodes[1], nextLink);
  assert.equal(textOf(live.childNodes[0]), '见 文档');
});

test('含链接的块没变时原样留着', () => {
  const first = el('div', { class: 'cm-md-p' }, [text('见 '), link('文档')]);
  const live = box(first);
  patchMarkdown(live, box(el('div', { class: 'cm-md-p' }, [text('见 '), link('文档')]), paragraph('后面新来的')));
  assert.equal(live.childNodes[0], first);
  assert.equal(live.childNodes.length, 2);
});

test('代码块内容变了整块换新，复制按钮不会拿着旧代码', () => {
  const copy = el('button', { class: 'cm-msg-code-copy', type: 'button' }, [text('复制')]);
  const live = box(
    el('div', { class: 'cm-msg-code' }, [
      el('div', { class: 'cm-msg-code-head' }, [text('js'), copy]),
      el('pre', {}, [text('const a = 1')]),
    ]),
  );
  const nextCopy = el('button', { class: 'cm-msg-code-copy', type: 'button' }, [text('复制')]);
  const nextCode = el('div', { class: 'cm-msg-code' }, [
    el('div', { class: 'cm-msg-code-head' }, [text('js'), nextCopy]),
    el('pre', {}, [text('const a = 12')]),
  ]);
  patchMarkdown(live, box(nextCode));
  assert.equal(live.childNodes[0], nextCode);
  assert.equal(live.childNodes[0].childNodes[0].childNodes[1], nextCopy);
});

test('缺容器时返回 false', () => {
  assert.equal(patchMarkdown(null, box()), false);
  assert.equal(patchMarkdown(box(), null), false);
});
