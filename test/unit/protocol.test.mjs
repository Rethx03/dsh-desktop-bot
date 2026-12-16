import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPROVAL_DECISIONS,
  ERROR_CODES,
  buildApprovalReply,
  buildCancel,
  buildExecute,
  buildModels,
  buildQuestionReply,
  parseLine,
  translate,
} from '../../src/protocol/index.js';

test('parseLine 接受合法 ready 帧', () => {
  const result = parseLine('{"v":1,"type":"ready","runtime":"claw","protocol_version":1}');
  assert.equal(result.ok, true);
  assert.equal(result.frame.type, 'ready');
});

test('parseLine 拒绝非 JSON、错误版本、未知类型', () => {
  assert.equal(parseLine('not json').ok, false);
  assert.equal(parseLine('{"v":2,"type":"ready"}').ok, false);
  assert.equal(parseLine('{"v":1,"type":"nope"}').ok, false);
  assert.equal(parseLine('').ok, false);
});

test('parseLine 校验各帧的必填字段', () => {
  assert.equal(parseLine('{"v":1,"type":"session","session_id":"s"}').ok, false, '缺 request_id');
  assert.equal(parseLine('{"v":1,"type":"session","request_id":"r"}').ok, false, '缺 session_id');
  assert.equal(parseLine('{"v":1,"type":"tool_call","request_id":"r","call_id":"c","name":"n"}').ok, true);
  assert.equal(parseLine('{"v":1,"type":"result","request_id":"r","status":"weird"}').ok, false, '非法 status');
  assert.equal(parseLine('{"v":1,"type":"protocol_error","code":"X"}').ok, true);
});

test('translate 覆盖所有帧类型', () => {
  assert.equal(translate({ type: 'session', request_id: 'r', session_id: 's', resumed: true }).kind, 'session.bound');
  assert.equal(translate({ type: 'text', request_id: 'r', content: 'a' }).kind, 'assistant.delta');
  assert.equal(translate({ type: 'thinking', request_id: 'r', content: 'a' }).kind, 'reasoning.delta');
  assert.equal(translate({ type: 'tool_call', request_id: 'r', call_id: 'c', name: 'write' }).kind, 'tool.started');
  assert.equal(translate({ type: 'tool_result', request_id: 'r', call_id: 'c' }).kind, 'tool.finished');
  assert.equal(translate({ type: 'usage', request_id: 'r', input_tokens: 1, output_tokens: 2 }).kind, 'usage.reported');
  assert.equal(translate({ type: 'approval', request_id: 'r', approval_id: 'a' }).kind, 'approval.requested');
  assert.equal(translate({ type: 'result', request_id: 'r', status: 'completed' }).kind, 'turn.ended');
  assert.equal(translate({ type: 'protocol_error', code: 'X' }).kind, 'run.failed');
  assert.equal(translate({ type: 'unknown' }), null);
});

test('translate 保留 requestId 与来源帧', () => {
  const event = translate({ type: 'text', request_id: 'req-1', content: 'hi' });
  assert.equal(event.requestId, 'req-1');
  assert.equal(event.from, 'text');
});

test('buildExecute 只带显式提供的可选字段', () => {
  const command = buildExecute({ requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p' });
  assert.deepEqual(command, { v: 1, type: 'execute', request_id: 'r', session_id: 's', cwd: 'C:\\w', prompt: 'p' });
  const withModel = buildExecute({ requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p', model: { provider: 'a', id: 'b' } });
  assert.deepEqual(withModel.model, { provider: 'a', id: 'b' });
  const withEffort = buildExecute({
    requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p',
    model: { provider: 'a', id: 'b' }, reasoningEffort: 'high',
  });
  assert.equal(withEffort.reasoning_effort, 'high');
  assert.equal('reasoning_effort' in command, false);
});

test('buildExecute 携带 expect_existing 布尔值', () => {
  const base = { requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p' };
  assert.equal('expect_existing' in buildExecute(base), false, '未提供时保持旧宿主行为');
  assert.equal(buildExecute({ ...base, expectExisting: false }).expect_existing, false);
  assert.equal(buildExecute({ ...base, expectExisting: true }).expect_existing, true);
});

test('buildApprovalReply 拒绝非法决策', () => {
  assert.equal(buildApprovalReply('a', 'allow').decision, 'allow');
  assert.throws(() => buildApprovalReply('a', 'maybe'));
  assert.deepEqual(APPROVAL_DECISIONS, ['allow', 'allow_session', 'deny']);
});

test('buildCancel 携带 request_id', () => {
  assert.deepEqual(buildCancel('r1'), { v: 1, type: 'cancel', request_id: 'r1' });
});

test('models 命令与帧', () => {
  assert.deepEqual(buildModels(), { v: 1, type: 'models' });
  assert.equal(parseLine('{"v":1,"type":"models","providers":[]}').ok, true);
  assert.equal(parseLine('{"v":1,"type":"models"}').ok, false);
});

test('after_turn 只在提供 prompt 时进入命令', () => {
  const base = { requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p' };
  assert.equal('after_turn' in buildExecute(base), false);
  const withAfter = buildExecute({ ...base, afterTurn: { prompt: '回顾一下' } });
  assert.deepEqual(withAfter.after_turn, { prompt: '回顾一下' });
});

test('translate 标记 after_turn 帧并传递 result 摘要', () => {
  const frame = translate({ type: 'text', request_id: 'r', content: 'x', after_turn: true });
  assert.equal(frame.afterTurn, true);

  const result = translate({
    type: 'result',
    request_id: 'r',
    status: 'completed',
    after_turn: { status: 'completed', output: '观察' },
  });
  assert.deepEqual(result.afterTurn, { status: 'completed', output: '观察' });
});

test('plan / progress / artifact / agents 帧翻译', () => {
  const plan = translate({ type: 'plan', request_id: 'r', title: '计划', steps: [{ text: 'a', state: 'todo' }] });
  assert.equal(plan.kind, 'plan.updated');
  assert.equal(plan.steps.length, 1);

  const progress = translate({ type: 'progress', request_id: 'r', steps: [] });
  assert.equal(progress.kind, 'progress.updated');

  const artifact = translate({ type: 'artifact', request_id: 'r', path: 'D:\\a\\b.md', action: 'write' });
  assert.equal(artifact.kind, 'artifact.created');
  assert.equal(artifact.name, 'b.md');

  const agents = translate({ type: 'agents', request_id: 'r', agents: [{ id: 'a', state: 'running' }] });
  assert.equal(agents.kind, 'agents.updated');

  assert.equal(parseLine('{"v":1,"type":"plan","request_id":"r","steps":[]}').ok, true);
  assert.equal(parseLine('{"v":1,"type":"plan","request_id":"r"}').ok, false);
  assert.equal(parseLine('{"v":1,"type":"artifact","request_id":"r"}').ok, false);
});

test('question 帧与 question_reply 命令', () => {
  const event = translate({
    type: 'question',
    request_id: 'r',
    ask_id: 'ask-1',
    questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A', description: '更稳' }, { label: 'B' }] }],
  });
  assert.equal(event.kind, 'question.asked');
  assert.equal(event.askId, 'ask-1');
  assert.deepEqual(event.questions[0].options, ['A', 'B']);
  assert.deepEqual(event.questions[0].optionDetails, [{ label: 'A', description: '更稳' }, { label: 'B' }]);

  assert.deepEqual(buildQuestionReply('ask-1', [{ id: 'q1', selected: ['A'] }]), {
    v: 1,
    type: 'question_reply',
    ask_id: 'ask-1',
    answers: [{ id: 'q1', selected: ['A'] }],
  });
  assert.equal(buildQuestionReply('ask-1', null).answers, null);
  assert.equal(parseLine('{"v":1,"type":"question","request_id":"r","ask_id":"a","questions":[]}').ok, true);
  assert.equal(parseLine('{"v":1,"type":"question","request_id":"r","questions":[]}').ok, false);
});

test('image 帧', () => {
  const event = translate({ type: 'image', request_id: 'r', src: 'data:image/png;base64,AA', caption: '截图' });
  assert.equal(event.kind, 'image.created');
  assert.equal(event.caption, '截图');
  assert.equal(parseLine('{"v":1,"type":"image","request_id":"r","src":"data:image/png;base64,AA"}').ok, true);
  assert.equal(parseLine('{"v":1,"type":"image","request_id":"r"}').ok, false);
});

test('execute 携带附件', () => {
  const command = buildExecute({
    requestId: 'r1',
    sessionId: 's1',
    cwd: 'C:\\ws',
    prompt: '看图',
    attachments: [{ kind: 'image', name: 'a.png', mediaType: 'image/png', data: 'AAAA' }],
  });
  assert.equal(command.attachments.length, 1);
  assert.equal(command.attachments[0].kind, 'image');
  assert.equal(buildExecute({ requestId: 'r', sessionId: 's', cwd: 'c', prompt: 'p' }).attachments, undefined);
});

test('错误码是稳定契约', () => {
  assert.equal(ERROR_CODES.MISSING_RESULT, 'CLAW_MISSING_RESULT');
  assert.equal(ERROR_CODES.RESUME_REJECTED, 'CLAW_RESUME_REJECTED');
});

test('execute 携带 Claw 上下文包（identity/state/handoff/recall）', () => {
  const context = {
    version: 'v1',
    identity: '你是 Claw',
    state: '当前目标：整理日程',
    handoff: null,
    recall: '<claw-memory>...</claw-memory>',
  };
  const command = buildExecute({
    requestId: 'r',
    sessionId: 's',
    cwd: 'C:\\w',
    prompt: '继续',
    context,
  });
  assert.deepEqual(command.context, context);
  assert.equal('context' in buildExecute({ requestId: 'r', sessionId: 's', cwd: 'C:\\w', prompt: 'p' }), false);
});
