import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationTimeline, replayConversation } from '../../src/ui/conversation-timeline.js';

function turn(iteration, prompt = `问题 ${iteration}`) {
  return [
    { kind: 'turn.started', eventId: `start-${iteration}`, prompt },
    { kind: 'reasoning.delta', text: '思考' },
    { kind: 'assistant.delta', text: `答复 ${iteration}` },
    { kind: 'turn.ended', eventId: `end-${iteration}`, text: `答复 ${iteration}`, status: 'completed' },
  ];
}

test('长历史按轮分批，导航索引只保留最近二十条用户输入', async () => {
  const events = Array.from({ length: 100 }, (_, i) => turn(i + 1)).flat();
  const timeline = await replayConversation(events, []);
  const messages = timeline.model.messages;
  assert.equal(messages.length, 300);
  assert.equal(timeline.pageStart(), 228);
  assert.equal(timeline.pageStart(228), 156);
  assert.equal(timeline.turnOf(messages[228].id), 77);
  assert.equal(timeline.endedTurns.size, 100);
  assert.equal(timeline.running, false);
  assert.deepEqual(timeline.recentPrompts.map(({ text }) => text), Array.from({ length: 20 }, (_, i) => `问题 ${81 + i}`));
  // 一页切在轮次中间时，上一轮与过程卡仍可一起渲染。
  assert.equal(timeline.pageStart(300, 70), 228);
});

test('历史回放合并 SSE 补帧并保持未决问答及跨轮任务卡的原位置', async () => {
  const first = turn(1);
  first.splice(2, 0, { kind: 'dsh.card', sessionId: 's', card: { id: 'j', kind: 'job', title: '任务', status: 'run' } });
  const started = { kind: 'turn.started', eventId: 'start-2', turnId: 'second', prompt: '第二轮' };
  const question = { kind: 'question.asked', eventId: 'ask-2', turnId: 'second', askId: 'ask', questions: [{ id: 'q', text: '继续？' }] };
  const status = { kind: 'dsh.card', eventId: 'job-ok', sessionId: 's', card: { id: 'j', kind: 'job', status: 'ok' } };
  const timeline = await replayConversation([...first, started, question], [started, question, status, status]);
  assert.equal(timeline.turn, 2);
  assert.equal(timeline.running, true);
  assert.equal(timeline.hasPending(1), false);
  assert.equal(timeline.hasPending(2), true);
  assert.equal(timeline.model.messages.filter((message) => message.kind === 'question').length, 1);
  const job = timeline.model.messages.find((message) => message.kind === 'job');
  assert.equal(job.status, 'ok');
  assert.equal(timeline.turnOf(job.id), 1);
  timeline.apply({ kind: 'question.decided', askId: 'ask', answered: true });
  assert.equal(timeline.hasPending(2), false);
  const finished = timeline.apply({ kind: 'assistant.delta', text: '新回复' });
  assert.equal(timeline.model.getMessage(finished[0].message.id).text, '新回复');
});

test('取消会话选择会中止历史回放', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(replayConversation([], [], { signal: controller.signal }), { name: 'AbortError' });
});
