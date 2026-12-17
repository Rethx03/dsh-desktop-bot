import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClawCore, CORE_ERRORS } from '../../src/core/claw-core.js';
import { ConversationStore } from '../../src/core/store.js';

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

test('维护窗口：暂停接收新轮次，结束后恢复', async (t) => {
  const { core } = await makeCore(t);
  const conversation = await core.createConversation({ title: 'maintenance', cwd: process.cwd() });

  core.beginMaintenance();
  try {
    assert.throws(
      () => core.send(conversation.id, '被暂停'),
      (error) => error.code === CORE_ERRORS.MAINTENANCE,
    );
  } finally {
    core.endMaintenance();
  }

  const outcome = await core.send(conversation.id, '你好').result;
  assert.equal(outcome.ok, true);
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

test('超时保留已生成的文字，下一轮更换 runtime 并续接同一会话', async (t) => {
  const { core } = await makeCore(t, { mode: 'timeout_once', coreOptions: { turnTimeoutMs: 500 } });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const interrupted = await core.send(conversation.id, '模拟超时').result;
  assert.equal(interrupted.error.code, 'CLAW_TURN_TIMEOUT');
  assert.equal(interrupted.text, '超时前已输出一部分');
  const result = await core.send(conversation.id, '下一轮').result;
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, interrupted.sessionId);
  assert.ok(events.some((event) => event.kind === 'runtime.ready'));
  assert.equal((await core.history(conversation.id)).turns[0].assistantText, interrupted.text);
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

test('close 时排队中的轮次以 cancelled 结果收敛，不拒绝 result', async (t) => {
  const { core } = await makeCore(t, { mode: 'slow' });
  const events = collector(core);
  const first = await core.createConversation({ title: 'a', cwd: process.cwd() });
  const second = await core.createConversation({ title: 'b', cwd: process.cwd() });

  const active = core.send(first.id, '慢任务');
  await waitFor(events, (event) => event.kind === 'turn.started' && event.conversationId === first.id);
  const queued = core.send(second.id, '排队任务');

  await core.close();
  const outcome = await queued.result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.error?.code, CORE_ERRORS.CLOSED);
  await active.result.catch(() => {});
});

test('取消排队中的轮次：result 收敛并补发 turn.ended，UI 不会卡在停止中', async (t) => {
  const { core } = await makeCore(t, { mode: 'slow' });
  const events = collector(core);
  const first = await core.createConversation({ title: 'a', cwd: process.cwd() });
  const second = await core.createConversation({ title: 'b', cwd: process.cwd() });

  const active = core.send(first.id, '慢任务');
  await waitFor(events, (event) => event.kind === 'turn.started' && event.conversationId === first.id);
  const queued = core.send(second.id, '排队任务');
  assert.equal(core.cancel(second.id), true);

  const outcome = await queued.result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'cancelled');
  const ended = await waitForEvent(events, (event) => event.kind === 'turn.ended' && event.conversationId === second.id);
  assert.equal(ended.status, 'cancelled');
  assert.equal(events.some((event) => event.kind === 'turn.started' && event.conversationId === second.id), false);

  core.cancel(first.id);
  await active.result;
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

test('核心 close 等待活动轮次结束事件写入及会话状态提交', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-slow-close-'));
  const store = new ConversationStore(dir);
  const append = store.appendEvent.bind(store);
  const reached = Promise.withResolvers();
  const disk = Promise.withResolvers();
  store.appendEvent = async (id, event) => {
    if (event.kind === 'turn.ended') {
      reached.resolve();
      await disk.promise;
    }
    return append(id, event);
  };
  const { core } = await makeCore(t, { mode: 'slow', coreOptions: { store } });
  const events = collector(core);
  const conv = await core.createConversation({});
  const turn = core.send(conv.id, '停止前还有收尾');
  await waitForEvent(events, (event) => event.kind === 'session.bound');
  const closing = core.close();
  assert.equal(core.close(), closing);
  let closed = false;
  void closing.then(() => { closed = true; });
  try {
    await reached.promise;
    assert.equal(closed, false);
    assert.equal((await store.readEvents(conv.id)).some((event) => event.kind === 'turn.ended'), false);
  } finally {
    disk.resolve();
  }
  await closing;
  assert.equal((await turn.result).status, 'cancelled');
  assert.equal(store.getConversation(conv.id).state, 'idle');
  assert.equal((await store.readEvents(conv.id)).at(-1).status, 'cancelled');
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

test('问答：多题、多选、选项说明与自定义答案整批提交', async (t) => {
  const { core } = await makeCore(t, { mode: 'choice_multi' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '问我几个问题');
  const asked = await waitForEvent(events, (event) => event.kind === 'question.asked');
  assert.equal(asked.questions.length, 2);
  assert.equal(asked.questions[0].optionDetails[0].description, '更稳', '选项说明不能丢');
  assert.equal(asked.questions[1].multiSelect, true);

  const answers = [
    { id: 'q1', selected: ['方案 A'] },
    { id: 'q2', selected: ['日志', '截图'], custom: '再加一项' },
  ];
  assert.equal(core.answerQuestion(asked.askId, answers), true);
  const outcome = await turn.result;
  assert.equal(outcome.ok, true);
  assert.match(outcome.text, /方案 A/);
  assert.match(outcome.text, /日志、截图/);
  assert.match(outcome.text, /再加一项/);

  const decided = events.find((event) => event.kind === 'question.decided');
  assert.equal(decided.answered, true);
  assert.deepEqual(decided.answers, answers);
});

test('问答：整批跳过仍返回跳过形态，但审计不记成已回答', async (t) => {
  const { core } = await makeCore(t, { mode: 'choice_multi' });
  const events = collector(core);
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const turn = core.send(conversation.id, '问我几个问题');
  const asked = await waitForEvent(events, (event) => event.kind === 'question.asked');
  const skipped = asked.questions.map((question) => ({ id: question.id, selected: [] }));
  assert.equal(core.answerQuestion(asked.askId, skipped), true);

  const outcome = await turn.result;
  assert.equal(outcome.ok, true);
  assert.match(outcome.text, /跳过/);
  const decided = events.find((event) => event.kind === 'question.decided');
  assert.equal(decided.answered, false);
  assert.deepEqual(decided.answers, skipped);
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

test('首轮在建立 DSH 会话前失败：下一轮仍允许新建，不把会话判丢', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-pre-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'fail.marker');
  const logPath = path.join(dir, 'commands.jsonl');
  const { core } = await makeCore(t, {
    mode: 'fail_before_session_once',
    env: { MOCK_FAIL_BEFORE_SESSION_MARKER: marker, MOCK_COMMAND_LOG: logPath },
  });
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const first = await core.send(conversation.id, '第一轮').result;
  assert.equal(first.ok, false);
  assert.equal(first.resumeRejected, false);
  const afterFirst = core.getConversation(conversation.id);
  assert.equal(afterFirst.turnCount, 1, '失败轮次仍然计数');
  assert.equal(afterFirst.episodes.at(-1).sessionEstablished, false, '没见过 session.bound 就不能认为会话已建立');

  const second = await core.send(conversation.id, '第二轮').result;
  assert.equal(second.ok, true);
  const commands = await readCommandLog(logPath);
  assert.equal(commands.length, 2);
  assert.equal(commands[0].expect_existing, false);
  assert.equal(commands[1].expect_existing, false, '上一轮没建立会话，下一轮仍应允许新建');
  assert.equal(core.getConversation(conversation.id).episodes.at(-1).sessionEstablished, true);
});

test('记忆与上下文：身份、核心记忆、本轮召回进入 execute.context', async (t) => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'claw-commands-'));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const logPath = path.join(logDir, 'commands.jsonl');
  const { core } = await makeCore(t, { env: { MOCK_COMMAND_LOG: logPath } });

  const coreFact = await core.remember({ text: '用户喜欢喝乌龙茶', kind: 'preference', scope: 'user', pinned: true });
  const recallFact = await core.remember({ text: '用户上周买了紫砂壶', kind: 'fact', scope: 'user' });
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const events = collector(core);

  const outcome = await core.send(conversation.id, '我的紫砂壶怎么样').result;
  assert.equal(outcome.ok, true);

  const commands = await readCommandLog(logPath);
  assert.equal(commands.length, 1);
  const { context } = commands[0];
  assert.ok(context, 'execute 必须带 context');
  assert.match(context.identity, /Claw/);
  assert.match(context.state, /乌龙茶/);
  assert.match(context.recall, /紫砂壶/);

  const started = events.find((event) => event.kind === 'turn.started');
  assert.match(started.episodeId, /^ep-/);
  assert.ok(started.contextManifest.memoryIds.includes(coreFact.id));
  assert.ok(started.contextManifest.memoryIds.includes(recallFact.id));
});

test('episode 达到 maxTurns 后在下一轮前轮转，并注入交接摘要', async (t) => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'claw-commands-'));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const logPath = path.join(logDir, 'commands.jsonl');
  const { core } = await makeCore(t, {
    env: { MOCK_COMMAND_LOG: logPath },
    coreOptions: { rotationPolicy: { maxTurns: 2, idleMs: 24 * 60 * 60 * 1000 } },
  });

  const conversation = await core.createConversation({ cwd: process.cwd() });
  const first = await core.send(conversation.id, '第一件事').result;
  const second = await core.send(conversation.id, '第二件事').result;
  const third = await core.send(conversation.id, '第三件事').result;

  assert.equal(first.sessionId, second.sessionId);
  assert.notEqual(third.sessionId, second.sessionId, '超过 maxTurns 后应换 DSH session');
  assert.ok(third.handoffFrom, '结果应标明从哪段 episode 交接');

  const after = core.getConversation(conversation.id);
  assert.equal(after.episodes.length, 2);
  assert.equal(after.episodes[0].status, 'closed');
  assert.match(after.episodes[0].summary, /第一件事/);
  assert.equal(after.episodes[1].handoffFrom, after.episodes[0].id);
  assert.equal(after.sessionId, third.sessionId);

  const commands = await readCommandLog(logPath);
  assert.equal(commands.length, 3);
  assert.equal(commands[0].session_id, first.sessionId);
  assert.equal(commands[1].session_id, second.sessionId);
  assert.equal(commands[2].session_id, third.sessionId);
  assert.equal(commands[0].expect_existing, false, '首轮允许新建 DSH 会话');
  assert.equal(commands[1].expect_existing, true, '同一会话续接必须要求 DSH 会话存在');
  assert.equal(commands[2].expect_existing, false, '轮转出的新会话首轮允许新建');
  assert.equal(commands[1].context.handoff, null);
  assert.match(commands[2].context.handoff, /<claw-handoff>/);
  assert.match(commands[2].context.handoff, /第一件事/);
});

test('显式 newEpisode 在下一轮前轮转，即使未达到阈值', async (t) => {
  const { core } = await makeCore(t);
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const first = await core.send(conversation.id, '一').result;
  const second = await core.send(conversation.id, '二', { newEpisode: true }).result;

  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(core.getConversation(conversation.id).episodes.length, 2);
  assert.equal(core.getConversation(conversation.id).episodes[0].closeReason, 'forced');
});

test('有未闭环计划时即使达到轮数阈值也不轮转', async (t) => {
  const { core } = await makeCore(t, {
    mode: 'rich',
    coreOptions: { rotationPolicy: { maxTurns: 1, idleMs: 0 } },
  });
  const conversation = await core.createConversation({ cwd: process.cwd() });

  const first = await core.send(conversation.id, '整理一下').result;
  const second = await core.send(conversation.id, '再整理一下').result;
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(core.getConversation(conversation.id).episodes.length, 1);
  assert.deepEqual(core.getMemoryState(conversation.id).openLoops, ['排优先级']);
  assert.equal(core.currentEpisode(conversation.id).boundaryReadyAt, null);
});

test('自动记忆：用户陈述与自发反馈观察入库，过期条目自动整理', async (t) => {
  const { core } = await makeCore(t, { coreOptions: { selfFeedback: { enabled: true } } });
  const conversation = await core.createConversation({ cwd: process.cwd() });
  const events = collector(core);

  await core.send(conversation.id, '我喜欢喝乌龙茶。').result;
  assert.ok(events.some((event) => event.kind === 'memory.updated' && event.conversationId === conversation.id));
  let items = core.listMemories({ conversationId: conversation.id });
  assert.ok(items.some((item) => item.text === '用户喜欢 喝乌龙茶' && item.source === 'auto-capture'));
  assert.ok(items.some((item) => item.kind === 'note' && item.source === 'after-turn' && item.scope === 'conversation'));

  const expired = await core.remember({
    text: '过期临时记忆',
    scope: 'user',
    expiresAt: '2000-01-01T00:00:00.000Z',
  });
  await core.send(conversation.id, '好的').result;

  items = core.listMemories({ conversationId: conversation.id });
  assert.equal(items.some((item) => item.id === expired.id), false, '过期条目自动归档，不再进入召回/核心');
  const archived = core.listMemories({ conversationId: conversation.id, includeArchived: true });
  assert.ok(archived.some((item) => item.id === expired.id && item.archivedAt));
  assert.ok(core.listMemoryJournal().some((entry) => entry.reason === 'consolidate'));
});

test('核心记忆管理：编辑、归档、恢复、删除与撤销日志可达', async (t) => {
  const { core } = await makeCore(t);
  const item = await core.remember({ text: '用户喜欢乌龙茶', scope: 'user' });
  const updated = await core.updateMemory(item.id, { text: '用户喜欢绿茶', pinned: true });
  assert.equal(updated.text, '用户喜欢绿茶');
  assert.equal(updated.pinned, true);

  await core.archiveMemory(item.id);
  assert.equal((await core.listMemories()).some((entry) => entry.id === item.id), false);
  await core.restoreMemory(item.id);
  assert.equal((await core.listMemories()).some((entry) => entry.id === item.id), true);

  assert.equal(await core.forgetMemory(item.id), true);
  const entry = core.listMemoryJournal()[0];
  assert.equal(entry.reason, 'forget');
  assert.equal(await core.undoMemoryChange(entry.id), true);
  assert.equal(core.getMemoryItem(item.id).text, '用户喜欢绿茶');
});

async function readCommandLog(file) {
  const raw = await readFile(file, 'utf8');
  return raw.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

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
