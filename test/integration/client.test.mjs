import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RuntimeClient } from '../../src/core/client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mockPath = path.join(here, '..', 'fixtures', 'mock-runtime.mjs');

function makeClient(mode, options = {}) {
  return new RuntimeClient({
    command: process.execPath,
    args: [mockPath],
    env: { MOCK_MODE: mode },
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? 5_000,
    onApproval: options.onApproval ?? null,
    onQuestion: options.onQuestion ?? null,
  });
}

function track(client) {
  const events = [];
  const waiters = [];
  client.onEvent((event) => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  });
  return {
    events,
    waitFor(predicate, timeoutMs = 3_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('waitFor timeout')), timeoutMs);
        waiters.push({ predicate, resolve: (value) => { clearTimeout(timer); resolve(value); } });
      });
    },
  };
}

test('runtime 拒绝执行时按对应请求立即结束，保留拒绝原因', { timeout: 5_000 }, async (t) => {
  const client = makeClient('reject_execute');
  t.after(() => client.close());
  await client.start();
  const result = await client.execute({ sessionId: 'reject-s', prompt: '执行' }).result;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CLAW_BUSY');
  assert.equal(result.events.filter((event) => event.kind === 'run.failed').length, 1);
});

test('happy path：握手、事件顺序、结果收敛', async (t) => {
  const client = makeClient('normal');
  t.after(() => client.close());
  await client.start();
  const tracker = track(client);

  const turn = client.execute({ sessionId: 's-1', prompt: '你好', cwd: process.cwd() });
  const result = await turn.result;

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.sessionId, 's-1');
  assert.equal(result.text, 'hello, I am Claw.');

  const kinds = tracker.events.map((e) => e.kind);
  assert.ok(kinds.includes('session.bound'));
  assert.ok(kinds.includes('tool.started'));
  assert.ok(kinds.includes('tool.finished'));
  assert.ok(kinds.includes('usage.reported'));
  assert.ok(kinds.includes('turn.ended'));

  const text = tracker.events.filter((e) => e.kind === 'assistant.delta').map((e) => e.text).join('');
  assert.equal(text, 'hello, I am Claw.');

  // tool.finished 必须带出结果内容
  const finished = tracker.events.find((e) => e.kind === 'tool.finished');
  assert.equal(finished.output, 'written');
  assert.equal(finished.isError, false);
});

test('resume 被拒：整轮失败且带上 resume_rejected', async (t) => {
  const client = makeClient('resume_rejected');
  t.after(() => client.close());
  await client.start();

  const turn = client.execute({ sessionId: 'resume-1', prompt: '继续', cwd: process.cwd() });
  const result = await turn.result;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.resumeRejected, true);
  assert.equal(result.error.code, 'CLAW_RESUME_REJECTED');
});

test('进程崩溃：未完成的轮次明确失败，不当作成功', async (t) => {
  const client = makeClient('crash');
  t.after(() => client.close());
  await client.start();

  const turn = client.execute({ sessionId: 's-2', prompt: '干活', cwd: process.cwd() });
  const result = await turn.result;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CLAW_RUNTIME_EXIT');
});

test('cancel：收到 cancelled 并由 result 收敛', async (t) => {
  const client = makeClient('slow');
  t.after(() => client.close());
  await client.start();
  const tracker = track(client);

  const turn = client.execute({ sessionId: 's-3', prompt: '慢任务', cwd: process.cwd() });
  await tracker.waitFor((e) => e.kind === 'session.bound');
  turn.cancel();

  const result = await turn.result;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.ok, false);
});

test('并发 execute 被拒绝（BUSY）', async (t) => {
  const client = makeClient('slow');
  t.after(() => client.close());
  await client.start();
  const turn = client.execute({ sessionId: 's-4', prompt: 'a', cwd: process.cwd() });
  assert.throws(() => client.execute({ sessionId: 's-5', prompt: 'b', cwd: process.cwd() }), /busy/);
  turn.cancel();
  await turn.result;
});

test('握手超时：明确报 HANDSHAKE_TIMEOUT', async () => {
  const client = makeClient('no_ready', { handshakeTimeoutMs: 300 });
  try {
    await client.start();
    assert.fail('start should reject');
  } catch (error) {
    assert.equal(error.code, 'CLAW_HANDSHAKE_TIMEOUT');
  } finally {
    await client.close();
  }
});

test('审批：回调决策被发送，审批帧进入事件流', async (t) => {
  let asked = null;
  const client = makeClient('approval', {
    onApproval: async (frame) => {
      asked = frame;
      return 'allow';
    },
  });
  t.after(() => client.close());
  await client.start();
  const tracker = track(client);

  const turn = client.execute({ sessionId: 's-6', prompt: '写文件', cwd: process.cwd() });
  const result = await turn.result;

  assert.equal(result.ok, true);
  assert.ok(asked, 'onApproval 应被调用');
  assert.equal(asked.tool, 'write');
  assert.equal(asked.summary, 'write mock.txt');
  const approvalEvent = tracker.events.find((e) => e.kind === 'approval.requested');
  assert.ok(approvalEvent);
  assert.deepEqual(approvalEvent.options, ['allow', 'allow_session', 'deny']);
});

test('非法帧只产生 run.failed，不中断本轮', async (t) => {
  const client = makeClient('bad_frame');
  t.after(() => client.close());
  await client.start();
  const tracker = track(client);

  const turn = client.execute({ sessionId: 's-7', prompt: 'x', cwd: process.cwd() });
  const result = await turn.result;
  assert.equal(result.ok, true);
  const failure = tracker.events.find((e) => e.kind === 'run.failed');
  assert.ok(failure, '应报告非法帧');
  assert.equal(failure.code, 'CLAW_INVALID_FRAME');
});

test('close 之后 execute 明确报错', async (t) => {
  const client = makeClient('normal');
  await client.start();
  await client.close();
  assert.throws(() => client.execute({ sessionId: 's-8', prompt: 'x', cwd: process.cwd() }), /not ready/);
  t.diagnostic('closed client refuses execute');
});

test('listModels 拉取模型目录', async (t) => {
  const client = makeClient('normal');
  t.after(() => client.close());
  await client.start();

  const providers = await client.listModels();
  assert.equal(providers.length, 1);
  assert.equal(providers[0].provider, 'mock');
  assert.equal(providers[0].models[0].id, 'mock-1');
  assert.equal(providers[0].models[0].reasoning_options[0].id, 'low');
});

test('question：回调返回答案批次', async (t) => {
  let asked = null;
  const client = makeClient('choice', {
    onQuestion: async (frame) => {
      asked = frame;
      return [{ id: 'q1', selected: ['方案 B'] }];
    },
  });
  t.after(() => client.close());
  await client.start();
  const tracker = track(client);

  const turn = client.execute({ sessionId: 's-q', prompt: '问我', cwd: process.cwd() });
  const result = await turn.result;

  assert.equal(result.ok, true);
  assert.equal(asked.ask_id.length > 0, true);
  assert.equal(result.text, '你选了 方案 B。');
  assert.ok(tracker.events.some((event) => event.kind === 'question.asked'));
});

test('大命令（>16KB，触发管道背压）不算写失败', async (t) => {
  const client = makeClient('chat');
  t.after(() => client.close());
  await client.start();

  // 100KB 的 prompt：stdin.write 会返回 false（背压），但命令其实已经写进管道。
  // 之前这里被误判成 "runtime stdin is not writable"，导致带大图的回合全部失败。
  const turn = client.execute({ sessionId: 's-big', prompt: 'x'.repeat(100_000), cwd: process.cwd() });
  const result = await turn.result;
  assert.equal(result.ok, true);
  assert.equal(result.text, 'hello, I am Claw.');
});
