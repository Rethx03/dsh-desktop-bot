import assert from 'node:assert/strict';
import test from 'node:test';
import { APPROVAL_OUTCOMES, createApprovalBridge } from '../../runtime/approval-bridge.js';

function harness(options = {}) {
  const frames = [];
  const bridge = createApprovalBridge({
    sendFrame: (frame) => frames.push(frame),
    timeoutMs: options.timeoutMs ?? 5_000,
    newId: (() => {
      let n = 0;
      return () => `ap-${++n}`;
    })(),
  });
  return { bridge, frames };
}

const request = { requestId: 'req-1', sessionId: 's-1', callId: 'call-1', tool: 'write', summary: 'write a file' };

test('approval 帧携带宿主需要的全部字段', async () => {
  const { bridge, frames } = harness();
  const decision = bridge.decide(request);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], {
    type: 'approval',
    request_id: 'req-1',
    approval_id: 'ap-1',
    call_id: 'call-1',
    tool: 'write',
    summary: 'write a file',
    options: ['allow', 'allow_session', 'deny'],
  });
  bridge.reply('ap-1', 'allow');
  assert.equal(await decision, APPROVAL_OUTCOMES.ALLOWED);
});

test('deny → rejected', async () => {
  const { bridge } = harness();
  const decision = bridge.decide(request);
  bridge.reply('ap-1', 'deny');
  assert.equal(await decision, APPROVAL_OUTCOMES.REJECTED);
});

test('allow_session 只记住本会话，后续请求不再询问', async () => {
  const { bridge, frames } = harness();
  const first = bridge.decide(request);
  bridge.reply('ap-1', 'allow_session');
  assert.equal(await first, APPROVAL_OUTCOMES.ALLOWED);
  assert.equal(bridge.isSessionAllowed('s-1'), true);

  const second = bridge.decide({ ...request, requestId: 'req-2', callId: 'call-2' });
  assert.equal(frames.length, 1, '第二次不应再发帧');
  assert.equal(await second, APPROVAL_OUTCOMES.ALLOWED);

  const other = bridge.decide({ ...request, requestId: 'req-3', sessionId: 's-2' });
  assert.equal(frames.length, 2, '别的会话仍要询问');
  bridge.reply('ap-2', 'deny');
  assert.equal(await other, APPROVAL_OUTCOMES.REJECTED);
});

test('超时 fail closed', async () => {
  const { bridge } = harness({ timeoutMs: 20 });
  const decision = bridge.decide(request);
  assert.equal(await decision, APPROVAL_OUTCOMES.REJECTED);
  assert.equal(bridge.pendingCount(), 0);
});

test('取消信号 → cancelled', async () => {
  const { bridge } = harness();
  const controller = new AbortController();
  const decision = bridge.decide({ ...request, signal: controller.signal });
  controller.abort();
  assert.equal(await decision, APPROVAL_OUTCOMES.CANCELLED);
});

test('重复回复与迟到回复都无副作用', async () => {
  const { bridge } = harness();
  const decision = bridge.decide(request);
  assert.equal(bridge.reply('ap-1', 'allow'), true);
  assert.equal(bridge.reply('ap-1', 'deny'), false);
  assert.equal(await decision, APPROVAL_OUTCOMES.ALLOWED);
});

test('rejectAll 收敛所有等待中的审批', async () => {
  const { bridge } = harness();
  const first = bridge.decide(request);
  const second = bridge.decide({ ...request, requestId: 'req-2', sessionId: 's-2' });
  assert.equal(bridge.pendingCount(), 2);
  bridge.rejectAll();
  assert.equal(await first, APPROVAL_OUTCOMES.REJECTED);
  assert.equal(await second, APPROVAL_OUTCOMES.REJECTED);
  assert.equal(bridge.pendingCount(), 0);
});

test('未知决策按拒绝处理', async () => {
  const { bridge } = harness();
  const decision = bridge.decide(request);
  bridge.reply('ap-1', 'whatever');
  assert.equal(await decision, APPROVAL_OUTCOMES.REJECTED);
});
