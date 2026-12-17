import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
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

test('事件按会话追加，读回顺序稳定，损坏行被跳过', async (t) => {
  const { dir, store } = await tempStore(t);
  const conversation = await store.createConversation({ title: '事件', cwd: 'C:\\w' });
  await store.appendEvent(conversation.id, { kind: 'turn.started', turnId: 't1' });
  await store.appendEvent(conversation.id, { kind: 'assistant.delta', text: 'a' });
  await store.appendEvent(conversation.id, { kind: 'turn.ended', ok: true });

  const events = await store.readEvents(conversation.id);
  assert.deepEqual(events.map((e) => e.kind), ['turn.started', 'assistant.delta', 'turn.ended']);
  assert.ok(events.every((e) => typeof e.at === 'string'));

  await appendFile(path.join(dir, 'events', `${conversation.id}.jsonl`), '{"kind":"half-written"\n', 'utf8');
  const recovered = await store.readEvents(conversation.id);
  assert.deepEqual(recovered.map((e) => e.kind), ['turn.started', 'assistant.delta', 'turn.ended']);
});

test('事件达到上限后保留旧日志、按编号接续，重启后仍按顺序回放', async (t) => {
  const { dir } = await tempStore(t);
  const config = { segmentBytes: 1 };
  const store = await new ConversationStore(dir, config).init();
  const { id } = await store.createConversation({});
  await Promise.all([1, 2, 3].map((index) => store.appendEvent(id, { kind: 'assistant.delta', text: String(index) })));
  const restored = await new ConversationStore(dir, config).init();
  await restored.appendEvent(id, { kind: 'assistant.delta', text: '4' });
  assert.deepEqual((await restored.readEvents(id)).map((event) => event.text), ['1', '2', '3', '4']);
  assert.deepEqual((await readdir(path.join(dir, 'events'))).sort(), [
    `${id}.00000001.jsonl`, `${id}.00000002.jsonl`, `${id}.00000003.jsonl`, `${id}.jsonl`,
  ]);
});

test('子 Bot 日志尾部有半行时，重启后正常追加的首个事件仍可回放', async (t) => {
  for (const numbered of [false, true]) {
    await t.test(numbered ? '编号分段' : '原始日志', async (t) => {
      const { dir } = await tempStore(t);
      const childDir = path.join(dir, 'sub-bots', 'bot-child');
      const store = await new ConversationStore(childDir, { segmentBytes: numbered ? 1 : Infinity }).init();
      const { id } = await store.createConversation({});
      const first = { kind: 'turn.started', turnId: 't-one' };
      const partial = { kind: 'assistant.delta', turnId: 't-one', text: '已写入的部分' };
      await store.appendEvent(id, first);
      await store.appendEvent(id, partial);
      const tail = path.join(childDir, 'events', `${id}${numbered ? '.00000001' : ''}.jsonl`);
      await appendFile(tail, '{"kind":"turn.ended","turnId":"t-one');

      const restored = await new ConversationStore(childDir).init();
      const resumed = { kind: 'turn.started', turnId: 't-two', prompt: '重启后的委派' };
      await restored.appendEvent(id, resumed);
      const ended = { kind: 'turn.ended', turnId: 't-two', status: 'completed' };
      await restored.appendEvent(id, ended);
      assert.deepEqual((await restored.readEvents(id)).map(({ at, ...event }) => event), [first, partial, resumed, ended]);
    });
  }
});

test('跨分段追加时，新段从完整事件开始，旧段的半行不受影响', async (t) => {
  const { dir, store } = await tempStore(t);
  const { id } = await store.createConversation({});
  const first = { kind: 'turn.started', turnId: 't-one' };
  await store.appendEvent(id, first);
  const original = path.join(dir, 'events', `${id}.jsonl`);
  await appendFile(original, '{"kind":"turn.ended"');
  const broken = await readFile(original, 'utf8');
  const restored = await new ConversationStore(dir, { segmentBytes: 1 }).init();
  const second = { kind: 'turn.started', turnId: 't-two' };
  await restored.appendEvent(id, second);
  assert.equal(await readFile(original, 'utf8'), broken);
  assert.ok((await readFile(path.join(dir, 'events', `${id}.00000001.jsonl`), 'utf8')).startsWith('{'));
  assert.deepEqual((await restored.readEvents(id)).map(({ at, ...event }) => event), [first, second]);
});

test('末行 JSON 完整但缺少换行时，旧事件和新事件都保留', async (t) => {
  const { dir, store } = await tempStore(t);
  const { id } = await store.createConversation({});
  const first = { kind: 'turn.ended', turnId: 't-one', status: 'completed' };
  const second = { kind: 'turn.started', turnId: 't-two' };
  await appendFile(path.join(dir, 'events', `${id}.jsonl`), JSON.stringify(first));
  await store.appendEvent(id, second);
  assert.deepEqual((await store.readEvents(id)).map(({ at, ...event }) => event), [first, second]);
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
  const names = await readdir(dir);
  assert.ok(names.some((name) => name.startsWith('index.json.corrupt-')));
});

test('episode 生命周期：建档、边界、轮转、重置与旧会话迁移', async (t) => {
  const { store } = await tempStore(t);
  const conversation = await store.createConversation({ title: 'episode', cwd: 'C:\\w' });

  const first = await store.ensureEpisode(conversation.id, { sessionId: 's-1' });
  assert.match(first.episode.id, /^ep-[0-9a-f-]{36}$/);
  assert.equal(first.conversation.sessionId, 's-1');
  assert.equal(first.episode.turnCount, 0);
  assert.equal(first.episode.sessionEstablished, false);

  await store.recordEpisodeTurn(conversation.id, {
    episodeId: first.episode.id,
    endedAt: '2026-01-01T00:00:00.000Z',
    boundaryReady: true,
    boundaryReason: 'turn-complete',
    sessionEstablished: true,
  });
  const afterTurn = store.currentEpisode(conversation.id);
  assert.equal(afterTurn.turnCount, 1);
  assert.equal(afterTurn.sessionEstablished, true);
  assert.equal(afterTurn.boundaryReadyAt, '2026-01-01T00:00:00.000Z');

  const rotated = await store.rotateEpisode(conversation.id, {
    oldSummary: '上一段摘要',
    oldCloseReason: 'max-turns',
    newSessionId: 's-2',
    handoff: { fromEpisodeId: first.episode.id, summary: '上一段摘要' },
    at: '2026-01-01T01:00:00.000Z',
  });
  assert.equal(rotated.conversation.sessionId, 's-2');
  assert.notEqual(rotated.episode.id, first.episode.id);
  assert.equal(rotated.previousEpisode.status, 'closed');
  assert.equal(rotated.previousEpisode.summary, '上一段摘要');
  assert.equal(rotated.previousEpisode.closeReason, 'max-turns');
  assert.equal(rotated.episode.handoffFrom, first.episode.id);
  assert.equal(rotated.episode.handoff.summary, '上一段摘要');
  assert.equal(rotated.episode.sessionEstablished, false, '轮转出的新 episode 还没建立会话');

  const reset = await store.resetSession(conversation.id);
  assert.equal(reset.sessionId, null);
  assert.equal(reset.episodeId, null);
  assert.equal(reset.sessionLost, false);
  const closed = reset.episodes.find((episode) => episode.id === rotated.episode.id);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closeReason, 'reset');

  // 旧版本没有 episode 记录：按已有 session 和 turnCount 补一条 adopted episode
  await store.patchConversation(conversation.id, { sessionId: 'legacy-session', turnCount: 3 });
  const adopted = await store.ensureEpisode(conversation.id, { sessionId: 'legacy-session' });
  assert.equal(adopted.episode.reason, 'adopted');
  assert.equal(adopted.episode.turnCount, 3);
  assert.equal(adopted.episode.sessionEstablished, true, '旧会话有轮次，按旧语义视为已建立');
  assert.equal(adopted.conversation.sessionId, 'legacy-session');
});
