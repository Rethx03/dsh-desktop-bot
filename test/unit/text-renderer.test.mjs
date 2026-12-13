import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionAttachments } from '../../src/ui/text-renderer.js';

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
