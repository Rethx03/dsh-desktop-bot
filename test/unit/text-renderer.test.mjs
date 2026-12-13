import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionAttachments, splitPromptSegments } from '../../src/ui/text-renderer.js';

test('图片与文件分开：图片一行、文件跟正文同行', () => {
  const { images, files } = partitionAttachments([
    { kind: 'image', name: 'a.png', src: '/api/uploads/a.png', size: '4 KB' },
    { kind: 'file', name: 'notes.md', size: '5 B' },
    { kind: 'image', name: 'b.png', src: '/api/uploads/b.png' },
  ]);
  assert.deepEqual(images.map((item) => item.name), ['a.png', 'b.png']);
  assert.deepEqual(files.map((item) => item.name), ['notes.md']);
});

test('空 / 非数组 / 未知类型都不会炸', () => {
  assert.deepEqual(partitionAttachments(undefined), { images: [], files: [] });
  assert.deepEqual(partitionAttachments(null), { images: [], files: [] });
  assert.deepEqual(partitionAttachments([{ kind: 'video', name: 'x.mp4' }]), { images: [], files: [] });
});

test('位置标记：文件按 [[att:N]] 嵌在文本中间', () => {
  const segments = splitPromptSegments('文件[[att:0]]明白了吗');
  assert.deepEqual(segments, [
    { type: 'text', text: '文件' },
    { type: 'file', index: 0 },
    { type: 'text', text: '明白了吗' },
  ]);
});

test('没有标记时就是一段纯文本', () => {
  assert.deepEqual(splitPromptSegments('你好'), [{ type: 'text', text: '你好' }]);
  assert.deepEqual(splitPromptSegments(''), []);
  assert.deepEqual(splitPromptSegments(undefined), []);
});
