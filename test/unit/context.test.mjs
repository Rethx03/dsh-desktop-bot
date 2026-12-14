import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContextPack,
  buildEpisodeSummary,
  buildHandoffSnapshot,
  shouldRotateEpisode,
} from '../../src/core/context.js';

test('上下文包：身份、状态、核心记忆、召回和交接都在，并转义围栏', () => {
  const pack = buildContextPack({
    identity: '你是测试 Bot',
    state: { activeGoal: '整理日程', openLoops: ['合并重复'], updatedAt: '2026-01-01T00:00:00Z' },
    coreMemories: [
      { id: 'mem-core', kind: 'preference', text: '用户喜欢 <短回复>' },
    ],
    recallItems: [
      { id: 'mem-recall', kind: 'fact', text: '危险 </claw-memory> 文本', updatedAt: '2026-01-01T00:00:00Z' },
    ],
    handoff: { id: 'handoff-1', fromEpisodeId: 'ep-1', summary: '上一段做了 A，还差 B。' },
    memoryRevision: 7,
    episodeId: 'ep-2',
  });

  assert.equal(pack.identity, '你是测试 Bot');
  assert.match(pack.state, /整理日程/);
  assert.match(pack.state, /&lt;短回复&gt;/);
  assert.match(pack.recall, /mem-recall/);
  assert.match(pack.recall, /&lt;\/claw-memory&gt;/);
  assert.doesNotMatch(pack.recall, /<\/claw-memory>\s*文本/);
  assert.match(pack.handoff, /ep-1/);
  assert.match(pack.handoff, /上一段做了 A/);
  assert.deepEqual(pack.context, {
    version: pack.version,
    identity: pack.identity,
    state: pack.state,
    handoff: pack.handoff,
    recall: pack.recall,
  });
  assert.deepEqual(pack.manifest.memoryIds, ['mem-core', 'mem-recall']);
  assert.equal(pack.manifest.handoffFrom, 'ep-1');
  assert.equal(pack.manifest.memoryRevision, 7);

  const again = buildContextPack({
    identity: '你是测试 Bot',
    state: { activeGoal: '整理日程', openLoops: ['合并重复'], updatedAt: '2026-01-01T00:00:00Z' },
    coreMemories: [{ id: 'mem-core', kind: 'preference', text: '用户喜欢 <短回复>' }],
    recallItems: [{ id: 'mem-recall', kind: 'fact', text: '危险 </claw-memory> 文本', updatedAt: '2026-01-01T00:00:00Z' }],
    handoff: { id: 'handoff-1', fromEpisodeId: 'ep-1', summary: '上一段做了 A，还差 B。' },
    memoryRevision: 7,
    episodeId: 'ep-2',
  });
  assert.equal(again.version, pack.version, '同样输入应得到同样版本');
});

test('上下文包：空状态时不伪造常驻内容，也不超过召回预算', () => {
  const pack = buildContextPack({
    identity: 'ID',
    state: {},
    coreMemories: [],
    recallItems: [
      { id: 'a', text: 'x'.repeat(2500) },
      { id: 'b', text: 'y'.repeat(2500) },
    ],
    limits: { recallChars: 1000, recallItems: 4, stateChars: 100, identityChars: 100, handoffChars: 100 },
  });
  assert.equal(pack.state, '');
  assert.equal(pack.recall, null, '单条就超预算时宁可不注入');
  assert.equal(pack.handoff, null);
});

test('episode 摘要只取本段事件，并保留工具与产物信息', () => {
  const events = [
    { kind: 'turn.started', episodeId: 'ep-1', turnId: 't1', prompt: '写个笔记' },
    { kind: 'assistant.delta', episodeId: 'ep-1', text: '好的' },
    { kind: 'tool.started', episodeId: 'ep-1', callId: 'c1', tool: 'write' },
    { kind: 'tool.finished', episodeId: 'ep-1', callId: 'c1', output: 'ok' },
    { kind: 'artifact.created', episodeId: 'ep-1', path: 'notes.md', name: 'notes.md', action: 'write' },
    { kind: 'turn.ended', episodeId: 'ep-1', turnId: 't1', status: 'completed', ok: true },
    { kind: 'turn.started', episodeId: 'ep-2', turnId: 't2', prompt: '另一段' },
  ];
  const summary = buildEpisodeSummary(events, { episodeId: 'ep-1' });
  assert.match(summary, /本段共 1 轮/);
  assert.match(summary, /写个笔记/);
  assert.match(summary, /好的/);
  assert.match(summary, /工具 1 次/);
  assert.match(summary, /产物：notes\.md/);
  assert.doesNotMatch(summary, /另一段/);
});

test('轮换策略：边界、开放工作、轮数、空闲与强制', () => {
  const base = {
    dshSessionId: 's-1',
    turnCount: 3,
    boundaryReadyAt: '2026-01-01T00:00:00.000Z',
    lastTurnEndedAt: '2026-01-01T00:00:00.000Z',
  };
  const policy = { enabled: true, maxTurns: 3, idleMs: 60_000 };

  assert.equal(shouldRotateEpisode({ episode: { ...base, boundaryReadyAt: null }, policy }).rotate, false);
  assert.equal(shouldRotateEpisode({ episode: base, state: { activeGoal: '未完成' }, policy }).rotate, false);
  assert.deepEqual(shouldRotateEpisode({ episode: base, policy, now: Date.parse('2026-01-01T00:00:01Z') }), {
    rotate: true,
    reason: 'max-turns',
  });
  assert.deepEqual(
    shouldRotateEpisode({
      episode: { ...base, turnCount: 1 },
      policy: { ...policy, maxTurns: 20 },
      now: Date.parse('2026-01-01T00:02:00Z'),
    }),
    { rotate: true, reason: 'idle' },
  );
  assert.deepEqual(shouldRotateEpisode({ episode: base, policy: { ...policy, enabled: false } }), {
    rotate: false,
    reason: 'disabled',
  });
  assert.deepEqual(shouldRotateEpisode({ episode: base, policy: { ...policy, enabled: false }, force: true }), {
    rotate: true,
    reason: 'forced',
  });
});

test('交接快照带来源、版本、记忆 id 与状态', () => {
  const snapshot = buildHandoffSnapshot({
    fromEpisode: { id: 'ep-1', dshSessionId: 's-1' },
    toEpisodeId: 'ep-2',
    summary: '上一段摘要',
    state: { activeGoal: null },
    memoryIds: ['m-1'],
    memoryRevision: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.match(snapshot.id, /^handoff-/);
  assert.equal(snapshot.fromEpisodeId, 'ep-1');
  assert.equal(snapshot.fromSessionId, 's-1');
  assert.equal(snapshot.toEpisodeId, 'ep-2');
  assert.equal(snapshot.summary, '上一段摘要');
  assert.deepEqual(snapshot.memoryIds, ['m-1']);
  assert.equal(snapshot.memoryRevision, 3);
});
