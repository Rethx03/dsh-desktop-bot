import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClawMemoryStore } from '../../src/core/memory-store.js';

async function tempMemory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'memory.json');
  return { dir, file, memory: await new ClawMemoryStore(file).init() };
}

test('记忆文件损坏时从空记忆开始并保留损坏备份', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-memory-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'memory.json');
  await writeFile(file, '{not json', 'utf8');
  const memory = await new ClawMemoryStore(file).init();
  assert.deepEqual(memory.listItems(), []);
  const names = await readdir(dir);
  assert.ok(names.some((name) => name.startsWith('memory.json.corrupt-')));
});

test('记忆条目：写入、作用域、核心记忆与持久化', async (t) => {
  const { file, memory } = await tempMemory(t);

  const global = await memory.remember({ text: '用户喜欢短回复', kind: 'preference', scope: 'user', pinned: true });
  const local = await memory.remember({ text: '客户是 Acme', scope: 'conversation', conversationId: 'conv-1' });
  await memory.remember({ text: '另一个会话的客户是 Beta', scope: 'conversation', conversationId: 'conv-2' });
  await memory.setState('conv-1', { activeGoal: '整理日程', openLoops: ['合并重复'] });

  assert.match(global.id, /^mem-[0-9a-f-]{36}$/);
  assert.equal(local.conversationId, 'conv-1');
  assert.deepEqual(memory.coreMemories('conv-1').map((item) => item.text), ['用户喜欢短回复']);
  assert.deepEqual(memory.listItems({ conversationId: 'conv-1' }).map((item) => item.text).sort(), ['客户是 Acme', '用户喜欢短回复'].sort());
  assert.equal(memory.getState('conv-1').activeGoal, '整理日程');
  assert.deepEqual(memory.getState('conv-1').openLoops, ['合并重复']);

  const reloaded = await new ClawMemoryStore(file).init();
  assert.equal(reloaded.listItems({ conversationId: 'conv-1' }).length, 2);
  assert.equal(reloaded.getState('conv-1').activeGoal, '整理日程');
  assert.equal(reloaded.revision, memory.revision);

  assert.equal(await memory.forget(local.id), true);
  assert.equal((await reloaded.listItems({ conversationId: 'conv-1' })).some((item) => item.id === local.id), true, '旧实例不影响已读快照');
  const after = await new ClawMemoryStore(file).init();
  assert.equal(after.listItems({ conversationId: 'conv-1' }).some((item) => item.id === local.id), false);
});

test('关键词召回：只返回相关、未过期、非 pinned 的条目', async (t) => {
  const { memory } = await tempMemory(t);
  await memory.remember({ text: '用户喜欢喝乌龙茶' });
  await memory.remember({ text: '用户住在杭州' });
  await memory.remember({ text: '用户喜欢喝乌龙茶（核心）', pinned: true });
  await memory.remember({ text: '乌龙茶活动已结束', expiresAt: '2000-01-01T00:00:00.000Z' });

  const hits = memory.recall('我想喝乌龙茶', { conversationId: 'conv-1' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, '用户喜欢喝乌龙茶');

  const all = memory.recall('乌龙茶', { conversationId: 'conv-1', includePinned: true });
  assert.ok(all.some((item) => item.pinned === true), '显式 includePinned 才带核心条目');
  assert.ok(!all.some((item) => item.text === '乌龙茶活动已结束'), '过期条目不能召回');
});

test('updateAfterTurn：更新计划状态并捕获显式“记住”', async (t) => {
  const { memory } = await tempMemory(t);
  const updated = await memory.updateAfterTurn('conv-1', {
    prompt: '记住：我喜欢短回复',
    events: [
      {
        kind: 'plan.updated',
        title: '整理日程',
        steps: [
          { text: '收集事项', state: 'done' },
          { text: '合并重复', state: 'run' },
          { text: '排优先级', state: 'todo' },
        ],
      },
    ],
    outcome: { ok: true, status: 'completed' },
    now: '2026-01-01T00:00:00.000Z',
  });

  assert.equal(updated.state.activeGoal, '整理日程');
  assert.deepEqual(updated.state.openLoops, ['合并重复', '排优先级']);
  assert.equal(updated.state.focus, '合并重复');
  assert.equal(updated.remembered.text, '我喜欢短回复');
  assert.equal(updated.remembered.pinned, true);

  const done = await memory.updateAfterTurn('conv-1', {
    prompt: '做完了',
    events: [
      {
        kind: 'progress.updated',
        title: '整理日程',
        steps: [{ text: '收集事项', state: 'done' }, { text: '合并重复', state: 'done' }],
      },
    ],
    outcome: { ok: true, status: 'completed' },
  });
  assert.equal(done.state.activeGoal, null);
  assert.deepEqual(done.state.openLoops, []);
  assert.equal(done.state.focus, null);
});

test('编辑、归档、恢复、永久删除与冲突检查都写入变更日志', async (t) => {
  const { memory } = await tempMemory(t);
  const item = await memory.remember({
    text: '用户喜欢乌龙茶',
    now: '2026-01-01T00:00:00.000Z',
  });

  const updated = await memory.update(item.id, {
    text: '用户喜欢绿茶',
    pinned: true,
    importance: 3,
    tags: ['tea'],
  }, {
    now: '2026-01-01T00:00:01.000Z',
    expectedUpdatedAt: item.updatedAt,
  });
  assert.equal(updated.text, '用户喜欢绿茶');
  assert.equal(updated.pinned, true);
  assert.equal(updated.importance, 3);
  assert.deepEqual(updated.tags, ['tea']);

  await assert.rejects(
    () => memory.update(item.id, { text: '过期编辑' }, { expectedUpdatedAt: item.updatedAt }),
    (error) => error.code === 'CLAW_MEMORY_CONFLICT',
  );

  const archived = await memory.archive(item.id);
  assert.ok(archived.archivedAt);
  assert.equal(memory.listItems().some((entry) => entry.id === item.id), false);
  assert.equal(memory.listItems({ includeArchived: true }).some((entry) => entry.id === item.id), true);

  const restored = await memory.restore(item.id);
  assert.equal(restored.archivedAt, null);
  assert.equal(memory.listItems().some((entry) => entry.id === item.id), true);

  const journal = memory.listJournal();
  assert.ok(journal.length >= 4);
  assert.equal(journal[0].reason, 'restore');
  assert.equal(await memory.forget(item.id), true);
  assert.equal(memory.getItem(item.id), null);

  const forgetEntry = memory.listJournal()[0];
  assert.equal(forgetEntry.reason, 'forget');
  assert.equal(await memory.undoJournal(forgetEntry.id), true);
  assert.equal(memory.getItem(item.id).text, '用户喜欢绿茶');
  assert.equal(await memory.undoJournal(forgetEntry.id), false, '同一条日志不能撤销两次');
});

test('consolidate：过期入档、重复合并、可整体撤销', async (t) => {
  const { memory } = await tempMemory(t);
  const first = await memory.remember({ text: '用户喜欢乌龙茶', now: '2026-01-01T00:00:00.000Z' });
  const second = await memory.remember({ text: '用户也喜欢乌龙茶', now: '2026-01-01T00:00:01.000Z' });
  const expired = await memory.remember({
    text: '临时事项',
    expiresAt: '2000-01-01T00:00:00.000Z',
    now: '2026-01-01T00:00:00.000Z',
  });
  await memory.update(second.id, { text: '用户喜欢乌龙茶' });

  const report = await memory.consolidate({ now: '2026-02-01T00:00:00.000Z' });
  assert.equal(report.expired, 1);
  assert.equal(report.merged, 1);
  assert.ok(report.journalId);

  const active = memory.listItems();
  assert.deepEqual(active.map((item) => item.id), [first.id]);
  const archived = memory.listItems({ includeArchived: true }).filter((item) => item.archivedAt);
  assert.ok(archived.some((item) => item.id === expired.id));
  assert.ok(archived.some((item) => item.id === second.id && item.mergedInto === first.id));

  assert.equal(await memory.undoJournal(report.journalId), true);
  const restored = memory.listItems({ includeArchived: true });
  assert.equal(restored.filter((item) => !item.archivedAt).length, 3);
});

test('consolidate：同一用户唯一字段以最新为准，并继承核心属性', async (t) => {
  const { memory } = await tempMemory(t);
  const old = await memory.remember({
    text: '用户的名字是 小明',
    pinned: true,
    importance: 3,
    now: '2026-01-01T00:00:00.000Z',
  });
  const fresh = await memory.remember({
    text: '我叫小红',
    now: '2026-01-02T00:00:00.000Z',
  });
  const other = await memory.remember({
    text: '用户喜欢喝乌龙茶',
    now: '2026-01-03T00:00:00.000Z',
  });

  const report = await memory.consolidate({ now: '2026-01-04T00:00:00.000Z' });
  assert.equal(report.superseded, 1);
  const active = memory.listItems();
  assert.ok(active.some((item) => item.id === fresh.id && item.pinned === true));
  assert.equal(active.some((item) => item.id === old.id), false);
  assert.equal(memory.getItem(old.id).supersededBy, fresh.id);
  assert.ok(active.some((item) => item.id === other.id));
});

test('updateAfterTurn：自动捕获自我陈述与自发反馈观察', async (t) => {
  const { memory } = await tempMemory(t);
  const result = await memory.updateAfterTurn('conv-1', {
    prompt: '我喜欢喝乌龙茶。我住在杭州。',
    outcome: {
      ok: true,
      status: 'completed',
      afterTurn: { status: 'completed', output: '记下：用户最近在学日语。' },
    },
  });

  assert.equal(result.remembered, null);
  const texts = result.captured.map((item) => item.text);
  assert.ok(texts.includes('用户喜欢 喝乌龙茶'));
  assert.ok(texts.includes('用户住在 杭州'));
  assert.ok(texts.includes('记下：用户最近在学日语。'));
  const all = memory.listItems({ conversationId: 'conv-1' });
  assert.ok(all.some((item) => item.source === 'auto-capture' && item.scope === 'user'));
  assert.ok(all.some((item) => item.kind === 'note' && item.scope === 'conversation' && item.source === 'after-turn'));
});

test('restore 恢复已过期条目时清掉过期时间，非法 expiresAt 拒绝写入', async (t) => {
  const { memory } = await tempMemory(t);
  const item = await memory.remember({
    text: '旧提醒',
    expiresAt: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(memory.listItems().some((entry) => entry.id === item.id), false);
  await memory.archive(item.id);
  const restored = await memory.restore(item.id);
  assert.equal(restored.expiresAt, undefined);
  assert.ok(memory.listItems().some((entry) => entry.id === item.id));
  await assert.rejects(() => memory.remember({ text: '坏日期', expiresAt: 'not-a-date' }), /expiresAt/);
});

test('旧版记忆文件迁移：补齐字段与日志，不丢旧条目', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-memory-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'memory.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(file, JSON.stringify({
    version: 1,
    revision: 3,
    items: [{
      id: 'mem-legacy',
      text: '旧事实',
      kind: 'fact',
      scope: 'user',
      pinned: true,
      source: 'manual',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    states: { 'conv-1': { activeGoal: '旧目标' } },
  }), 'utf8');

  const memory = await new ClawMemoryStore(file).init();
  const item = memory.getItem('mem-legacy');
  assert.equal(item.text, '旧事实');
  assert.equal(item.importance, 2);
  assert.deepEqual(item.tags, []);
  assert.equal(item.archivedAt, null);
  assert.equal(memory.getState('conv-1').activeGoal, '旧目标');
  assert.deepEqual(memory.listJournal(), []);
  assert.equal(memory.data.version, 2);
});
