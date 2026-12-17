import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTranscript, recentTurns, totalUsage } from '../../src/core/history.js';

const events = [
  { kind: 'turn.started', turnId: 't1', prompt: '你好', sessionId: 'claw-1', at: '2026-01-01T00:00:00Z' },
  { kind: 'assistant.delta', text: '你' },
  { kind: 'assistant.delta', text: '好' },
  { kind: 'tool.started', callId: 'c1', tool: 'write', input: '{"p":"a"}' },
  { kind: 'tool.finished', callId: 'c1', tool: 'write', output: 'ok', isError: false },
  { kind: 'usage.reported', usage: { inputTokens: 10, outputTokens: 5 } },
  { kind: 'turn.ended', status: 'completed', error: null, at: '2026-01-01T00:00:05Z' },
  { kind: 'turn.started', turnId: 't2', prompt: '再来', sessionId: 'claw-1' },
  { kind: 'tool.started', callId: 'c2', tool: 'pwsh', input: '{}' },
  { kind: 'tool.finished', callId: 'c2', tool: 'pwsh', output: 'denied', isError: true },
  { kind: 'turn.ended', status: 'failed', error: { code: 'X', message: 'boom' } },
];

test('事件流折叠成按轮次组织的视图', () => {
  const transcript = buildTranscript(events);
  assert.equal(transcript.turns.length, 2);

  const [first, second] = transcript.turns;
  assert.equal(first.turnId, 't1');
  assert.equal(first.assistantText, '你好');
  assert.equal(first.status, 'completed');
  assert.equal(first.tools.length, 1);
  assert.equal(first.tools[0].status, 'ok');
  assert.deepEqual(first.usage, { inputTokens: 10, outputTokens: 5 });

  assert.equal(second.status, 'failed');
  assert.equal(second.tools[0].status, 'error');
  assert.equal(second.error.code, 'X');
});

test('未结束的轮次保持 running', () => {
  const transcript = buildTranscript([{ kind: 'turn.started', turnId: 't9', prompt: 'x' }]);
  assert.equal(transcript.turns[0].status, 'running');
  assert.equal(transcript.turns[0].endedAt, null);
});

test('session.lost 会标记当前轮', () => {
  const transcript = buildTranscript([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'session.lost' },
  ]);
  assert.equal(transcript.turns[0].status, 'lost');
});

test('最近 N 轮截断', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ kind: 'turn.started', turnId: `t${i}`, prompt: String(i) }));
  assert.equal(recentTurns(buildTranscript(many), 2).turns.length, 2);
  assert.equal(recentTurns(buildTranscript(many), 2).turns[0].turnId, 't3');
});

test('用量汇总', () => {
  const transcript = buildTranscript(events);
  assert.deepEqual(totalUsage(transcript), { inputTokens: 10, outputTokens: 5 });
});

test('空事件流得到空视图', () => {
  assert.deepEqual(buildTranscript([]), { turns: [] });
});

test('历史使用完整结果补齐缺失增量，保留中断前文本并忽略自发反馈', () => {
  const { turns } = buildTranscript([
    { kind: 'turn.started', turnId: 't1' },
    { kind: 'assistant.delta', text: '流式开头' },
    { kind: 'assistant.delta', text: '自发反馈', afterTurn: true },
    { kind: 'turn.ended', status: 'completed', text: '流式开头还有后续' },
    { kind: 'turn.started', turnId: 't2' },
    { kind: 'assistant.delta', text: '部分输出' },
    { kind: 'assistant.delta', text: '自发反馈', afterTurn: true },
    { kind: 'turn.ended', status: 'failed', text: '' },
  ]);
  assert.deepEqual(turns.map((turn) => turn.assistantText), ['流式开头还有后续', '部分输出']);
});
