import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTurnSummary } from '../../src/core/summary.js';

const base = { turnId: 't1', conversationId: 'c1', startedAt: 1000, endedAt: 3500 };

test('统计工具次数、耗时与 token', () => {
  const summary = buildTurnSummary({
    ...base,
    events: [
      { kind: 'turn.started' },
      { kind: 'tool.started', callId: 'a' },
      { kind: 'tool.started', callId: 'b' },
      { kind: 'usage.reported', usage: { inputTokens: 100, outputTokens: 20 } },
      { kind: 'turn.ended' },
    ],
  });
  assert.deepEqual(summary.stats, ['耗时 2.5s', '工具 2 次', 'token 100/20']);
  assert.deepEqual(summary.files, []);
  assert.equal(summary.title, '本轮总结');
});

test('产物去重并标注写入/编辑', () => {
  const summary = buildTurnSummary({
    ...base,
    events: [
      { kind: 'artifact.created', path: 'D:\\a.md', action: 'write' },
      { kind: 'artifact.created', path: 'D:\\a.md', action: 'edit' },
      { kind: 'artifact.created', path: 'D:\\b.ts', action: 'edit' },
    ],
  });
  assert.deepEqual(summary.files, [
    { path: 'D:\\a.md', delta: '写入' },
    { path: 'D:\\b.ts', delta: '编辑' },
  ]);
});

test('空事件也有可读总结', () => {
  const summary = buildTurnSummary({ ...base, events: [] });
  assert.deepEqual(summary.stats, ['耗时 2.5s']);
  assert.deepEqual(summary.files, []);
});

test('耗时不为负', () => {
  const summary = buildTurnSummary({ ...base, endedAt: 0, events: [] });
  assert.equal(summary.stats[0], '耗时 0.1s');
});
