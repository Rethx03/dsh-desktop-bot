import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryStore } from '../../src/core/memory.js';

async function store(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, memory: await new MemoryStore(path.join(dir, 'memories.json')).init() };
}

test('追加与列出', async (t) => {
  const { memory } = await store(t);
  const added = await memory.add({ text: ' 用户喜欢简洁的回答 ', conversationId: 'c1', turnId: 't1' });
  assert.match(added.id, /^mem-/);
  assert.equal(added.text, '用户喜欢简洁的回答');
  const list = memory.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].conversationId, 'c1');
});

test('空文本不写入', async (t) => {
  const { memory } = await store(t);
  assert.equal(await memory.add({ text: '   ' }), null);
  assert.equal(memory.list().length, 0);
});

test('删除与持久化', async (t) => {
  const { dir, memory } = await store(t);
  const first = await memory.add({ text: 'a' });
  await memory.add({ text: 'b' });
  assert.equal(await memory.remove(first.id), true);
  assert.equal(await memory.remove('mem-missing'), false);

  const reloaded = await new MemoryStore(path.join(dir, 'memories.json')).init();
  assert.deepEqual(reloaded.list().map((item) => item.text), ['b']);
});

test('损坏文件退化为空', async (t) => {
  const { dir } = await store(t);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dir, 'memories.json'), '{not json', 'utf8');
  const memory = await new MemoryStore(path.join(dir, 'memories.json')).init();
  assert.deepEqual(memory.list(), []);
});
