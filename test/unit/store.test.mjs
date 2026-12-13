import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConversationStore } from '../../src/core/store.js';

async function tempStore(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: await new ConversationStore(dir).init() };
}

test('创建会话：默认字段与 id 形状', async (t) => {
  const { store } = await tempStore(t);
  const conversation = await store.createConversation({ title: '测试', cwd: 'C:\\w' });
  assert.match(conversation.id, /^conv-[0-9a-f-]{36}$/);
  assert.equal(conversation.title, '测试');
  assert.equal(conversation.state, 'idle');
  assert.equal(conversation.sessionId, null);
  assert.equal(conversation.sessionLost, false);
  assert.equal(conversation.turnCount, 0);
});

test('会话索引可持久化并被重新加载', async (t) => {
  const { dir, store } = await tempStore(t);
  const conversation = await store.createConversation({ title: '持久化', cwd: 'C:\\w' });
  await store.patchConversation(conversation.id, { sessionId: 'claw-1', turnCount: 3 });

  const reloaded = await new ConversationStore(dir).init();
  const found = reloaded.getConversation(conversation.id);
  assert.equal(found.sessionId, 'claw-1');
  assert.equal(found.turnCount, 3);
  assert.equal(reloaded.listConversations().length, 1);
});

test('事件按会话追加，读回顺序稳定', async (t) => {
  const { store } = await tempStore(t);
  const conversation = await store.createConversation({ title: '事件', cwd: 'C:\\w' });
  await store.appendEvent(conversation.id, { kind: 'turn.started', turnId: 't1' });
  await store.appendEvent(conversation.id, { kind: 'assistant.delta', text: 'a' });
  await store.appendEvent(conversation.id, { kind: 'turn.ended', ok: true });

  const events = await store.readEvents(conversation.id);
  assert.deepEqual(events.map((e) => e.kind), ['turn.started', 'assistant.delta', 'turn.ended']);
  assert.ok(events.every((e) => typeof e.at === 'string'));
});

test('未知会话的 patch 会失败', async (t) => {
  const { store } = await tempStore(t);
  await assert.rejects(() => store.patchConversation('conv-missing', { state: 'idle' }), /unknown conversation/);
  assert.equal(store.getConversation('conv-missing'), null);
});

test('索引文件损坏时退化为空索引而不是崩溃', async (t) => {
  const { dir } = await tempStore(t);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dir, 'index.json'), '{not json', 'utf8');
  const store = await new ConversationStore(dir).init();
  assert.deepEqual(store.listConversations(), []);
});
