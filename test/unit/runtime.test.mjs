import assert from 'node:assert/strict';
import test from 'node:test';
import { StdioServer } from '../../runtime/index.js';

/**
 * runtime/index.js 的命令路由、取消和 resume 契约不依赖 DSH 进程：
 * 这里用假的 ctx / agent 直接驱动 StdioServer，补上 mock-runtime 覆盖不到的分支。
 */

function makeContext({ resume, create, services = {} } = {}) {
  const handlers = new Map();
  const ctx = {
    handlers,
    get: (name) => services[name],
    on: (name, listener) => {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name)?.delete(listener);
    },
    emit: (name, ...args) => {
      for (const listener of [...(handlers.get(name) ?? [])]) listener(...args);
    },
    agents: {
      resume: resume ?? (async () => {
        throw new Error('unexpected agents.resume');
      }),
      create: create ?? (async () => {
        throw new Error('unexpected agents.create');
      }),
      get: () => undefined,
    },
  };
  return ctx;
}

function makeServer(ctx) {
  const frames = [];
  const server = new StdioServer(ctx, {});
  server.log = () => {};
  server.write = (frame) => frames.push(frame);
  server.modules = {
    createUserMessage: (message) => message,
    installModelSelection: () => {},
    setApprovalPolicy: () => {},
  };
  return { server, frames };
}

function createFakeAgent({ sessionId = 's1', cwd = 'C:\\work' } = {}) {
  let idle = Promise.resolve();
  let resolveIdle = null;
  let ctx = null;
  const agent = {
    session: { id: sessionId, header: { cwd } },
    status: 'idle',
    injected: [],
    followups: [],
    cancelled: [],
    selectedModel: null,
    modelSelections: [],
    model: {
      current: () => agent.selectedModel,
      select: (selection) => {
        agent.selectedModel = selection;
        agent.modelSelections.push(selection);
      },
    },
    whenIdle() {
      return idle;
    },
    inject(message) {
      agent.injected.push(message);
    },
    followup(message) {
      agent.followups.push(message);
      idle = new Promise((resolve) => {
        resolveIdle = resolve;
      });
    },
    cancel(cause) {
      agent.cancelled.push(cause);
    },
    finish(reason = { kind: 'completed' }) {
      agent.status = 'idle';
      ctx?.emit('session/event', agent.session, { type: 'turn/end', data: { reason } });
      const resolve = resolveIdle;
      resolveIdle = null;
      resolve?.();
    },
    bind(value) {
      ctx = value;
    },
  };
  return agent;
}

function executeCommand(overrides = {}) {
  return {
    v: 1,
    type: 'execute',
    request_id: 'r1',
    session_id: 's1',
    cwd: 'C:\\work',
    prompt: 'hi',
    ...overrides,
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor timeout');
}

function stubAgent(server, agent, resumed = true) {
  server.resolveAgent = async () => ({ agent, handle: { agent, dispose() {} }, resumed });
}

test('宿主 cancel 会调用 DSH agent.cancel，并让结果收敛为 cancelled', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);
  stubAgent(server, agent);

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'r1' }));

  assert.deepEqual(agent.cancelled, [{ kind: 'user' }], '必须调用 DSH 的用户停止语义');
  agent.finish({ kind: 'aborted' });
  await executing;

  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'cancelled');
  assert.equal(result.stop_reason, 'aborted');
});

test('运行中的 agent 会按本轮命令切换模型与思考强度', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server } = makeServer(ctx);
  stubAgent(server, agent);
  agent.selectedModel = { provider: 'p', model: 'm', reasoningEffort: 'low' };

  const first = server.handleLine(JSON.stringify(executeCommand({
    model: { provider: 'p', id: 'm' },
    reasoning_effort: 'high',
  })));
  await waitFor(() => agent.followups.length === 1);
  assert.deepEqual(agent.modelSelections.at(-1), {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
  });
  agent.finish({ kind: 'completed' });
  await first;

  const second = server.handleLine(JSON.stringify(executeCommand({
    request_id: 'r2',
    model: { provider: 'p', id: 'm' },
    reasoning_effort: 'high',
  })));
  await waitFor(() => agent.followups.length === 2);
  assert.equal(agent.modelSelections.length, 1, '已生效的选择不重复写入');
  agent.finish({ kind: 'completed' });
  await second;
});

test('宿主已取消时即使 DSH 报 completed，结果也必须是 cancelled', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);
  stubAgent(server, agent);

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'r1' }));
  agent.finish({ kind: 'completed' });
  await executing;

  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'cancelled', '不能因为 DSH 刚好跑完就回报 completed');
});

test('cancel 早于回合启动（session 建立前）时不再发送 followup，直接回报 cancelled', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.resolveAgent = async () => {
    await gate;
    return { agent, handle: { agent, dispose() {} }, resumed: true };
  };

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'r1' }));
  release();
  await executing;

  assert.equal(agent.followups.length, 0, '宿主已经停止，不应再开启模型回合');
  assert.equal(frames.some((frame) => frame.type === 'session'), true);
  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'cancelled');
});

test('没有宿主 cancel 的 aborted 仍然映射为 failed', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);
  stubAgent(server, agent);

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  agent.finish({ kind: 'aborted' });
  await executing;

  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'CLAW_CANCELLED_UNEXPECTEDLY');
});

test('execute 忙碌时第二个 execute 返回 CLAW_BUSY', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);
  stubAgent(server, agent);

  const first = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  await server.handleLine(JSON.stringify(executeCommand({ request_id: 'r2', prompt: '又来一轮' })));
  assert.equal(
    frames.some((frame) => frame.type === 'protocol_error' && frame.code === 'CLAW_BUSY' && frame.request_id === 'r2'),
    true,
  );

  agent.finish({ kind: 'completed' });
  await first;
});

test('协议层坏输入与空闲时的 cancel', async () => {
  const { server, frames } = makeServer(makeContext());
  await server.handleLine('not json');
  await server.handleLine(JSON.stringify({ v: 2, type: 'cancel', request_id: 'r1' }));
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'not-current' }));
  await server.handleLine(JSON.stringify({ v: 1, type: 'nope' }));

  const errors = frames.filter((frame) => frame.type === 'protocol_error');
  assert.equal(errors.length, 3);
  assert.equal(errors[0].code, 'CLAW_INVALID_COMMAND');
  // 没有活动请求时允许先记下 cancel，供紧随其后的 execute 识别。
  assert.equal(server.cancelRequested, 'not-current');
});

test('活动轮次期间，非当前 request 的 cancel 直接被忽略', async () => {
  const agent = createFakeAgent();
  const ctx = makeContext();
  agent.bind(ctx);
  const { server, frames } = makeServer(ctx);
  stubAgent(server, agent);

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'stale-request' }));
  assert.deepEqual(agent.cancelled, [], '旧 request 的 cancel 不能碰当前 agent');
  assert.equal(server.cancelRequested, null);

  agent.finish({ kind: 'completed' });
  await executing;
  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'completed');
});

test('DSH agent 缺 cancel 能力时留下可观测日志', async () => {
  const agent = createFakeAgent();
  delete agent.cancel;
  const ctx = makeContext();
  agent.bind(ctx);
  const { server } = makeServer(ctx);
  stubAgent(server, agent);
  const logs = [];
  server.log = (message) => logs.push(message);

  const executing = server.handleLine(JSON.stringify(executeCommand()));
  await waitFor(() => agent.followups.length === 1);
  await server.handleLine(JSON.stringify({ v: 1, type: 'cancel', request_id: 'r1' }));
  assert.ok(logs.some((line) => line.includes('cancel unavailable')));

  agent.finish({ kind: 'aborted' });
  await executing;
});

test('expect_existing=true 且 DSH 会话不存在：resume 被拒，绝不新建', async () => {
  const agent = createFakeAgent();
  let createCalls = 0;
  const ctx = makeContext({
    resume: async () => {
      throw Object.assign(new Error('session "s1" not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
    },
    create: async () => {
      createCalls += 1;
      return { agent, dispose() {} };
    },
  });
  const { server } = makeServer(ctx);

  await assert.rejects(
    server.resolveAgent({
      session_id: 's1',
      cwd: 'C:\\work',
      expect_existing: true,
      model: { provider: 'p', id: 'm' },
    }),
    (error) => error.code === 'CLAW_RESUME_REJECTED' && error.resumeRejected === true,
  );
  assert.equal(createCalls, 0);
});

test('expect_existing=false（首轮）时找不到会话允许新建，resumed=false', async () => {
  const agent = createFakeAgent();
  let createCalls = 0;
  const ctx = makeContext({
    resume: async () => {
      throw Object.assign(new Error('session "s1" does not exist'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
    },
    create: async () => {
      createCalls += 1;
      return { agent, dispose() {} };
    },
  });
  const { server } = makeServer(ctx);

  const resolved = await server.resolveAgent({
    session_id: 's1',
    cwd: 'C:\\work',
    expect_existing: false,
    model: { provider: 'p', id: 'm' },
  });
  assert.equal(resolved.resumed, false);
  assert.equal(createCalls, 1);
});

test('resume 成功时返回 resumed=true 且不新建', async () => {
  const agent = createFakeAgent();
  let createCalls = 0;
  const ctx = makeContext({
    resume: async () => ({ agent, dispose() {} }),
    create: async () => {
      createCalls += 1;
      return { agent, dispose() {} };
    },
  });
  const { server } = makeServer(ctx);

  const resolved = await server.resolveAgent({
    session_id: 's1',
    cwd: 'C:\\work',
    expect_existing: true,
    model: { provider: 'p', id: 'm' },
  });
  assert.equal(resolved.resumed, true);
  assert.equal(createCalls, 0);
});

test('resume 被拒写入 result.resume_rejected 与 CLAW_RESUME_REJECTED', async () => {
  const ctx = makeContext({
    resume: async () => {
      throw Object.assign(new Error('session "s1" not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
    },
  });
  const { server, frames } = makeServer(ctx);

  await server.handleLine(JSON.stringify(executeCommand({ expect_existing: true })));
  const result = frames.find((frame) => frame.type === 'result');
  assert.equal(result.status, 'failed');
  assert.equal(result.resume_rejected, true);
  assert.equal(result.error.code, 'CLAW_RESUME_REJECTED');
});
