import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuestionBridge } from '../../runtime/question-bridge.js';

function harness(options = {}) {
  const frames = [];
  let n = 0;
  const bridge = createQuestionBridge({
    sendFrame: (frame) => frames.push(frame),
    timeoutMs: options.timeoutMs ?? 5_000,
    newId: () => `q-${++n}`,
  });
  return { bridge, frames };
}

const request = {
  requestId: 'req-1',
  questions: [
    {
      id: 'q1',
      question: '选哪个方案？',
      options: [{ label: '方案 A' }, { label: '方案 B', description: '更稳' }],
    },
  ],
};

test('question 帧带问题与选项', async () => {
  const { bridge, frames } = harness();
  const decision = bridge.decide(request);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'question');
  assert.equal(frames[0].ask_id, 'q-1');
  assert.deepEqual(frames[0].questions[0].options, [{ label: '方案 A' }, { label: '方案 B', description: '更稳' }]);
  bridge.reply('q-1', [{ id: 'q1', selected: ['方案 A'] }]);
  const answers = await decision;
  assert.deepEqual(answers, [{ id: 'q1', selected: ['方案 A'] }]);
  assert.equal(bridge.pendingCount(), 0);
});

test('空答案/未知 id 都按「没有答案」处理', async () => {
  const { bridge } = harness();
  const decision = bridge.decide(request);
  assert.equal(bridge.reply('q-1', []), true);
  assert.equal(await decision, null);
  assert.equal(bridge.reply('q-1', [{ id: 'q1', selected: ['x'] }]), false);
});

test('超时与取消返回 null', async () => {
  const { bridge } = harness({ timeoutMs: 20 });
  assert.equal(await bridge.decide(request), null);

  const controller = new AbortController();
  const aborted = bridge.decide({ ...request, signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, null);
});

test('rejectAll 收敛等待中的问题', async () => {
  const { bridge } = harness();
  const first = bridge.decide(request);
  const second = bridge.decide({ ...request, requestId: 'req-2' });
  assert.equal(bridge.pendingCount(), 2);
  bridge.rejectAll();
  assert.equal(await first, null);
  assert.equal(await second, null);
});

test('多选标记透传', async () => {
  const { bridge, frames } = harness();
  const decision = bridge.decide({
    requestId: 'r',
    questions: [{ id: 'q9', question: '哪些？', multiSelect: true, options: ['a', 'b'] }],
  });
  assert.equal(frames[0].questions[0].multi_select, true);
  assert.deepEqual(frames[0].questions[0].options, [{ label: 'a' }, { label: 'b' }]);
  bridge.reply('q-1', [{ id: 'q9', selected: ['a', 'b'] }]);
  await decision;
});
