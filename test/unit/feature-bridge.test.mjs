import assert from 'node:assert/strict';
import test from 'node:test';
import { FeatureBridge } from '../../runtime/feature-bridge.js';
import { ChatModel } from '../../src/ui/chat-model.js';

function setup(t) {
  const listeners = new Map();
  const services = new Map();
  const frames = [];
  const ctx = {
    get: (key) => services.get(key),
    on: (type, listener) => { listeners.set(type, listener); return () => listeners.delete(type); },
  };
  const bridge = new FeatureBridge(ctx, (frame) => frames.push(frame), (error) => assert.fail(error));
  const session = { id: 'session-a', header: { cwd: process.cwd() } };
  const agent = { id: session.id, session };
  const event = (type, data, seq) => listeners.get('session/event')(session, { type, data, seq });
  t.after(() => bridge.close());
  return { bridge, frames, services, listeners, agent, event };
}

test('Job 只监听已绑定会话，停止使用 DSH 注册表，结算前刷新独立输出游标', (t) => {
  const { bridge, frames, services, agent } = setup(t);
  let emit;
  const calls = [];
  const view = { id: 'job-1', kind: 'pwsh', label: '生成报告', owner: agent.id, status: 'running', progress: '1/3' };
  services.set('jobs', {
    events: { subscribe(filter, fn) { assert.deepEqual(filter, { owners: 'all' }); emit = fn; } },
    get: () => view,
    readAt: (id, offset, owner) => {
      calls.push(['read', id, offset, owner]);
      return { next: 3, chunks: offset === 0 ? [{ text: 'ok\n' }] : [] };
    },
    kill: (id, owner) => { calls.push(['kill', id, owner]); },
  });
  bridge.start();
  bridge.bind(agent);
  emit({ type: 'registered', job: { ...view, owner: 'foreign' } });
  assert.equal(frames.length, 0);
  emit({ type: 'registered', job: view });
  assert.deepEqual(frames[0].card.progress, { value: 1, max: 3 });
  bridge.control({ session_id: agent.id, kind: 'job', id: view.id, action: 'cancel' });
  emit({ type: 'output', id: view.id, owner: agent.id, total: 3 });
  emit({ type: 'settled', job: { ...view, status: 'killed', progress: undefined } });
  assert.deepEqual(frames.map(({ card }) => card.status ?? card.outputDelta), ['run', 'ok\n', 'idle']);
  assert.deepEqual(calls, [['kill', view.id, agent.id], ['read', view.id, 0, agent.id]]);
});

test('Goal 对齐 DSH 的目标版本与轮次，工作流取消只中断本次工具调用', async (t) => {
  const { bridge, frames, services, listeners, agent, event } = setup(t);
  const goal = { id: 'goal-1', revision: 2, phase: 'active', objective: '复核文档', maxGoalRounds: 4 };
  services.set('agents', { get: () => agent });
  services.set('goals', { get: () => undefined });
  bridge.start();
  bridge.bind(agent);
  services.set('goals', { get: () => goal, pause: (owner, ref) => {
    assert.equal(owner, agent);
    assert.deepEqual(ref, { id: goal.id, revision: 2 });
    event('goal/change', { goal: { ...goal, phase: 'paused', revision: 3 }, roundsStarted: 1 });
  } });
  event('goal/change', { goal, roundsStarted: 0 });
  event('user/message', { source: { kind: 'goal', goalId: goal.id, revision: 2, round: 1 } });
  assert.deepEqual(frames.at(-1).card.progress, { value: 1, max: 4 });
  assert.throws(() => bridge.control({ session_id: agent.id, kind: 'goal', id: goal.id, action: 'pause', revision: 1 }), /目标已变化/);
  bridge.control({ session_id: agent.id, kind: 'goal', id: goal.id, action: 'pause', revision: 2 });
  assert.equal(frames.at(-1).card.status, 'paused');

  const parent = new AbortController();
  const execution = { name: 'workflow', agent, signal: parent.signal };
  const runId = 'workflow-1';
  await listeners.get('tools/execute')(execution, async () => {
    event('tool-workflow/run-start', { runId, name: '验证文档' });
    event('tool-workflow/agent-start', { runId, seq: 1, label: '检查格式' });
    listeners.get('workflow/log')({ id: runId }, '日志');
    bridge.control({ session_id: agent.id, kind: 'workflow', id: runId, action: 'cancel' });
    assert.equal(execution.signal.aborted, true);
    assert.equal(parent.signal.aborted, false);
    event('tool-workflow/agent-end', { runId, seq: 1, outcome: 'cancelled' });
    assert.deepEqual(frames.at(-1).card.steps, [{ text: '检查格式', state: 'fail' }]);
    event('tool-workflow/run-end', { runId, stopReason: 'cancelled' });
  });
  assert.equal(execution.signal, parent.signal);
  assert.equal(frames.at(-2).card.outputDelta, '日志\n');
  assert.equal(frames.at(-1).card.status, 'idle');
  event('deliverables/presented', { files: [{ path: 'docs/report.md', description: '完成版' }] }, 99);
  assert.deepEqual(frames.at(-1).card.files, [{ path: 'docs/report.md', description: '完成版' }]);
});

test('历史回放把同一 DSH 任务合并为一张卡，子 Bot 通知和问答仍按原逻辑显示', () => {
  const model = new ChatModel();
  const apply = (card, extra = {}) => model.apply({ kind: 'dsh.card', sessionId: 'session-a', card, ...extra });
  const [{ message }] = apply({ kind: 'job', id: 'job-1', title: '后台任务', status: 'run' });
  model.apply({ kind: 'turn.started', childNotice: true, childNoticeDetails: { botId: 'bot-1', status: 'completed', reply: '完成' } });
  assert.equal(model.messages[1].kind, 'child-notice');
  model.apply({ kind: 'question.asked', askId: 'question-1', questions: [{ id: 'q', text: '继续吗？' }] });
  assert.equal(model.messages[2].kind, 'question');
  const [updated] = apply({ kind: 'job', id: 'job-1', outputDelta: '后台输出' });
  assert.equal(updated.id, message.id);
  assert.equal(updated.patch.output, '后台输出');
  apply({ kind: 'job', id: 'job-1', status: 'ok' });
  const [delivery] = apply({ kind: 'delivery', id: 'present-1', files: [{ path: 'a/report.md' }, { path: 'b/report.md' }] }, { eventId: 'delivery-event' });
  assert.deepEqual(delivery.message.items.map(({ id, name }) => [id, name]), [['0', 'report.md'], ['1', 'report.md']]);
  assert.equal(model.messages.filter((item) => item.kind === 'job').length, 1);
});
