import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClawCore, CORE_ERRORS } from '../../src/core/claw-core.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mockPath = path.join(here, '..', 'fixtures', 'mock-runtime.mjs');

async function makeCore(t, { mode = 'normal', coreOptions = {}, env = {} } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-core-'));
  const core = await ClawCore.create({
    dataDir,
    launch: { command: process.execPath, args: [mockPath], env: { MOCK_MODE: mode, ...env } },
    ...coreOptions,
  });
  await core.start();
  t.after(async () => {
    await core.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { core, dataDir };
}

function collector(core) {
  const events = [];
  core.onEvent('*', (event) => events.push(event));
  return events;
}

test('一轮对话：状态机、session 归属、事件落盘', async (t) => {
  const { core } = await makeCore(t);
  const events = collector(core);
  const conversation = await core.createConversation({ title: 't', cwd: process.cwd() });

  const { turnId, result } = core.send(conversation.id, '你好');
  const outcome = await result;

  assert.equal(outcome.ok, true);
  assert.equal(outcome.turnId, turnId);
  assert.match(outcome.sessionId, /^claw-[0-9a-f-]{36}$/);

  const after = core.getConversation(conversation.id);
  assert.equal(after.state, 'idle');
  assert.equal(after.turnCount, 1);
  assert.equal(after.sessionId, outcome.sessionId, 'session_id 必须由 Claw 持有并落库');

  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes('turn.started'));
  assert.ok(kinds.includes('assistant.delta'));
  assert.ok(kinds.includes('turn.ended'));

  const persisted = await core.store?.readEvents?.(conversation.id);
  if (persisted) assert.ok(persisted.length > 0);
});

test('同一会话第二轮：session_id 不变，turnCount 累加', async (t) => {
  const { core } = await makeCore(t);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const first = await core.send(conversation.id, '一').result;
  const second = await core.send(conversation.id, '二').result;

  assert.equal(first.sessionId, second.sessionId);
  const after = core.getConversation(conversation.id);
  assert.equal(after.turnCount, 2);
  assert.equal(after.state, 'idle');
});

test('resume 被拒：会话标记丢失，后续发送被拦下，resetSession 才放行', async (t) => {
  const { core } = await makeCore(t, { mode: 'resume_rejected' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '继续').result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.resumeRejected, true);

  const after = core.getConversation(conversation.id);
  assert.equal(after.sessionLost, true);
  assert.equal(after.state, 'broken');
  assert.ok(events.some((e) => e.kind === 'session.lost'));

  assert.throws(() => core.send(conversation.id, '再来'), (error) => error.code === CORE_ERRORS.SESSION_LOST);

  const reset = await core.resetSession(conversation.id);
  assert.equal(reset.sessionId, null);
  assert.equal(reset.sessionLost, false);
});

test('排队：两个会话的轮次串行执行，不交错', async (t) => {
  const { core } = await makeCore(t);
  const events = collector(core);
  const a = await core.createConversation({ title: 'a', cwd: process.cwd() });
  const b = await core.createConversation({ title: 'b', cwd: process.cwd() });

  const turnA = core.send(a.id, 'A');
  const turnB = core.send(b.id, 'B');
  await Promise.all([turnA.result, turnB.result]);

  const sequence = events.filter((e) => e.kind === 'turn.started' || e.kind === 'turn.ended');
  assert.equal(sequence[0].conversationId, a.id);
  assert.equal(sequence[1].kind, 'turn.ended');
  assert.equal(sequence[2].conversationId, b.id);
  assert.equal(sequence[3].kind, 'turn.ended');
});

test('取消进行中的轮次', async (t) => {
  const { core } = await makeCore(t, { mode: 'slow' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '慢任务');
  await waitFor(events, (e) => e.kind === 'turn.started');
  assert.equal(core.cancel(conversation.id), true);

  const outcome = await turn.result;
  assert.equal(outcome.status, 'cancelled');
  assert.equal(core.getConversation(conversation.id).state, 'idle');
});

test('审批：policy=ask 时回调决策生效', async (t) => {
  const asked = [];
  const { core } = await makeCore(t, {
    mode: 'approval',
    coreOptions: {
      onApproval: async (frame) => {
        asked.push(frame);
        return 'allow';
      },
    },
  });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '写文件', { approvalPolicy: 'ask' }).result;
  assert.equal(outcome.ok, true);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].tool, 'write');

  const decided = events.find((e) => e.kind === 'approval.decided');
  assert.equal(decided.decision, 'allow');
});

test('审批：默认 policy=never 直接拒绝，不打扰用户', async (t) => {
  let asked = 0;
  const { core } = await makeCore(t, {
    mode: 'approval',
    coreOptions: { onApproval: async () => { asked += 1; return 'allow'; } },
  });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '写文件').result;
  assert.equal(outcome.ok, true, '拒绝后模型仍完成本轮');
  assert.equal(asked, 0, 'policy=never 不应询问用户');

  const decided = events.find((e) => e.kind === 'approval.decided');
  assert.equal(decided.reason, 'policy-never');
  const finished = events.find((e) => e.kind === 'tool.finished');
  assert.equal(finished.isError, true);
});

test('进程崩溃：本轮明确失败，会话状态置 failed', async (t) => {
  const { core } = await makeCore(t, { mode: 'crash' });
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '干活').result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'CLAW_RUNTIME_EXIT');
  assert.equal(core.getConversation(conversation.id).state, 'failed');
});

test('同一会话并发发送被拒绝', async (t) => {
  const { core } = await makeCore(t, { mode: 'slow' });
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '一');
  assert.throws(() => core.send(conversation.id, '二'), (error) => error.code === CORE_ERRORS.CONVERSATION_BUSY);
  core.cancel(conversation.id);
  await turn.result;
});

test('崩溃后自动重启，并 resume 同一会话', async (t) => {
  const markerDir = await mkdtemp(path.join(os.tmpdir(), 'claw-crash-'));
  const marker = path.join(markerDir, 'crash.marker');
  t.after(() => rm(markerDir, { recursive: true, force: true }));

  const { core } = await makeCore(t, { mode: 'crash_once', env: { MOCK_CRASH_MARKER: marker } });
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const first = await core.send(conversation.id, '一').result;
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'CLAW_RUNTIME_EXIT');
  const sessionId = core.getConversation(conversation.id).sessionId;
  assert.ok(sessionId, '崩溃前 Claw 已经持有 session_id');

  const second = await core.send(conversation.id, '二').result;
  assert.equal(second.ok, true, second.error?.message ?? '');
  assert.equal(second.sessionId, sessionId, '重启后必须续接原会话，而不是新开');
  assert.equal(core.getConversation(conversation.id).state, 'idle');
});

test('事件可回放成轮次视图（UI 重开路径）', async (t) => {
  const { core } = await makeCore(t);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  await core.send(conversation.id, '你好').result;

  const transcript = await core.transcript(conversation.id);
  assert.equal(transcript.turns.length, 1);
  const [turn] = transcript.turns;
  assert.equal(turn.status, 'completed');
  assert.equal(turn.tools.length, 1);
  assert.equal(turn.tools[0].status, 'ok');
  assert.ok(turn.assistantText.length > 0, '回放应能拿到助手文本');

  const history = await core.history(conversation.id);
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0].turnId, turn.turnId);
});

test('核心暴露模型目录', async (t) => {
  const { core } = await makeCore(t);
  const providers = await core.listModels();
  assert.equal(providers[0].provider, 'mock');
  assert.equal(providers[0].models[0].name, 'Mock One');
});

test('手动审批：无回调时等待 answerApproval（UI 路径）', async (t) => {
  const { core } = await makeCore(t, { mode: 'approval' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '写文件', { approvalPolicy: 'ask' });
  const requested = await waitForEvent(events, (e) => e.kind === 'approval.requested');
  assert.deepEqual(core.pendingApprovals(), [requested.approvalId]);
  assert.equal(core.answerApproval('ap-unknown', 'allow'), false);
  assert.equal(core.answerApproval(requested.approvalId, 'allow'), true);

  const outcome = await turn.result;
  assert.equal(outcome.ok, true);
  const decided = events.find((e) => e.kind === 'approval.decided');
  assert.equal(decided.decision, 'allow');
  assert.equal(decided.reason, 'user');
  assert.deepEqual(core.pendingApprovals(), []);
});

test('手动审批：close 时未决审批收敛为拒绝', async (t) => {
  const { core } = await makeCore(t, { mode: 'approval' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const turn = core.send(conversation.id, '写文件', { approvalPolicy: 'ask' });
  await waitForEvent(events, (e) => e.kind === 'approval.requested');

  await core.close();
  const outcome = await turn.result;
  assert.equal(outcome.ok, false);
});

test('自发反馈：主回合后追加一次带 after_turn 标记的小动作', async (t) => {
  const { core } = await makeCore(t, { coreOptions: { selfFeedback: { enabled: true } } });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '你好').result;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, 'hello, I am Claw.', '主回合文本不被小动作覆盖');
  assert.deepEqual(outcome.afterTurn, { status: 'completed', output: '记下：mock 观察。' });

  const afterFrames = events.filter((e) => e.afterTurn === true);
  assert.ok(afterFrames.length >= 2, '小动作的帧要带标记');
  const ended = events.find((e) => e.kind === 'turn.ended');
  assert.deepEqual(ended.afterTurn, { status: 'completed', output: '记下：mock 观察。' });
});

test('自发反馈：关闭时不追加', async (t) => {
  const { core } = await makeCore(t);
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const outcome = await core.send(conversation.id, '你好').result;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.afterTurn, null);
  assert.equal(events.filter((e) => e.afterTurn === true).length, 0);
});

test('富消息：计划 / 产物 / 子代理 / 轮次总结', async (t) => {
  const { core } = await makeCore(t, { mode: 'rich' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '整理一下').result;
  assert.equal(outcome.ok, true);

  const kinds = events.map((event) => event.kind);
  assert.ok(kinds.includes('plan.updated'));
  assert.ok(kinds.includes('artifact.created'));
  assert.ok(kinds.includes('agents.updated'));
  assert.ok(kinds.includes('turn.summary'));

  const summary = events.find((event) => event.kind === 'turn.summary');
  assert.equal(summary.stats[1], '工具 3 次');
  assert.deepEqual(summary.files, [{ path: 'notes.md', delta: '写入' }]);

  // 总结必须先于 turn.ended，UI 才能先收卡片再收尾
  assert.ok(kinds.indexOf('turn.summary') < kinds.indexOf('turn.ended'));
});

test('问答：手动回答后轮次继续', async (t) => {
  const { core } = await makeCore(t, { mode: 'choice' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '问我一个问题');
  const asked = await waitForEvent(events, (event) => event.kind === 'question.asked');
  assert.deepEqual(core.pendingQuestions(), [asked.askId]);
  assert.equal(core.answerQuestion('ask-missing', [{ id: 'q1', selected: ['A'] }]), false);
  assert.equal(core.answerQuestion(asked.askId, [{ id: 'q1', selected: ['方案 A'] }]), true);

  const outcome = await turn.result;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, '你选了 方案 A。');
  const decided = events.find((event) => event.kind === 'question.decided');
  assert.equal(decided.answered, true);
  assert.deepEqual(core.pendingQuestions(), []);
});

test('图片：image.created 事件进入事件流', async (t) => {
  const { core } = await makeCore(t, { mode: 'image' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const outcome = await core.send(conversation.id, '画一张').result;
  assert.equal(outcome.ok, true);
  const image = events.find((event) => event.kind === 'image.created');
  assert.match(image.src, /^data:image\/png;base64,/);
  assert.equal(image.caption, 'mock 截图');
});

test('纯聊天不产出总结卡（只有用过工具才有）', async (t) => {
  const { core } = await makeCore(t, { mode: 'chat' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  await core.send(conversation.id, '你好').result;
  assert.equal(events.filter((event) => event.kind === 'turn.summary').length, 0);
});

test('runtime 在回合开始前退出：自动重启并原样重发一次', async (t) => {
  const markerDir = await mkdtemp(path.join(os.tmpdir(), 'claw-dead-'));
  t.after(() => rm(markerDir, { recursive: true, force: true }));
  const { core } = await makeCore(t, {
    mode: 'dead_before_session',
    env: { MOCK_DEAD_MARKER: path.join(markerDir, 'dead.marker') },
  });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const outcome = await core.send(conversation.id, '你好').result;
  assert.equal(outcome.ok, true, '重启后这一轮应成功');
  assert.equal(outcome.text, 'hello, I am Claw.');
  assert.equal(events.filter((event) => event.kind === 'turn.started').length, 1, '不应重复 started');
  assert.equal(events.filter((event) => event.kind === 'turn.ended').length, 1);
  assert.ok(events.some((event) => event.kind === 'runtime.ready'), '重启后应重新 ready');
});

async function waitForEvent(events, predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitForEvent timeout');
}

async function waitFor(events, predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (events.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timeout');
}
