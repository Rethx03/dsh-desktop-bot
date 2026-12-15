import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatModel, resetIds } from '../../src/ui/chat-model.js';
import { toolLabel, toolTarget } from '../../src/ui/tool-labels.js';

function run(events) {
  resetIds();
  const model = new ChatModel();
  const actions = [];
  for (const event of events) actions.push(...model.apply(event));
  return { model, actions };
}

test('工具标签：已知映射、未知回退原名、空值兜底', () => {
  assert.equal(toolLabel('write'), '写入文件');
  assert.equal(toolLabel('pwsh'), '运行命令');
  assert.equal(toolLabel('mystery_tool'), 'mystery_tool');
  assert.equal(toolLabel(''), '工具');
  assert.equal(toolLabel(undefined), '工具');
});

test('工具目标：从常见字段提取并截断', () => {
  assert.equal(toolTarget('{"file_path":"C:\\\\a\\\\b.md"}'), 'C:\\a\\b.md');
  assert.equal(toolTarget('{"command":"Get-Item x"}'), 'Get-Item x');
  assert.equal(toolTarget({ url: 'https://example.com' }), 'https://example.com');
  const long = toolTarget({ command: 'x'.repeat(200) });
  assert.ok(long.length <= 72 && long.endsWith('…'));
});

test('一轮文本：用户消息 → 流式助手消息', () => {
  const { model, actions } = run([
    { kind: 'turn.started', turnId: 't1', prompt: '你好' },
    { kind: 'reasoning.delta', text: '想一下' },
    { kind: 'assistant.delta', text: '你' },
    { kind: 'assistant.delta', text: '好' },
    { kind: 'turn.ended', status: 'completed', ok: true },
  ]);
  const snapshot = model.snapshot();
  assert.equal(snapshot.length, 3, '用户、思考、助手三条');
  assert.equal(snapshot[0].role, 'user');
  assert.equal(snapshot[1].kind, 'thinking');
  assert.equal(snapshot[1].done, true, '开始输文本时思考应收起');
  assert.equal(snapshot[1].label, undefined, '标题交给组件：进行中「正在思考」，结束后「已思考」');
  assert.equal(snapshot[2].role, 'bot');
  assert.equal(snapshot[2].text, '你好');
  assert.ok(actions.some((a) => a.op === 'push' && a.text === '你'));
});

test('思考块：思考中默认展开，结束后收起', () => {
  const thinking = run([
    { kind: 'turn.started', turnId: 't1', prompt: '你好' },
    { kind: 'reasoning.delta', text: '想一下' },
  ]).model.snapshot()[1];
  assert.equal(thinking.done, false);
  assert.equal(thinking.open, true, '思考中默认展开');

  const finished = run([
    { kind: 'turn.started', turnId: 't1', prompt: '你好' },
    { kind: 'reasoning.delta', text: '想一下' },
    { kind: 'assistant.delta', text: '好' },
    { kind: 'turn.ended', status: 'completed', ok: true },
  ]).model.snapshot()[1];
  assert.equal(finished.open, false, '想完了就收起');
});

test('用户消息的附件显示在气泡内（atts：图片缩略图 + 文件标签）', () => {
  const { model } = run([
    {
      kind: 'turn.started',
      turnId: 't1',
      prompt: '看看这张图',
      attachments: [
        { kind: 'image', name: 'shot.png', url: '/api/uploads/x.png', size: 4096 },
        { kind: 'file', name: 'notes.md', size: 5 },
      ],
    },
  ]);
  const snapshot = model.snapshot();
  const user = snapshot.find((m) => m.kind === 'text' && m.role === 'user');
  assert.equal(user.text, '看看这张图', '文件名不再拼进正文');
  assert.deepEqual(user.atts, [
    { kind: 'image', name: 'shot.png', size: '4.0 KB', src: '/api/uploads/x.png' },
    { kind: 'file', name: 'notes.md', size: '5 B' },
  ]);
  // 不再额外拆出独立的 image 消息
  assert.equal(snapshot.filter((m) => m.kind === 'image').length, 0);
});

test('用户消息保留文件在正文中的位置标记', () => {
  const { model } = run([
    {
      kind: 'turn.started',
      turnId: 't1',
      prompt: '文件[[att:0]]明白了吗',
      attachments: [{ kind: 'file', name: '架构对照-v0.1.md', size: 2048 }],
    },
  ]);
  const user = model.snapshot().find((m) => m.kind === 'text' && m.role === 'user');
  assert.equal(user.text, '文件[[att:0]]明白了吗');
  assert.deepEqual(user.atts, [{ kind: 'file', name: '架构对照-v0.1.md', size: '2.0 KB' }]);
});

test('工具调用：开始与结束更新同一条', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: '写文件' },
    { kind: 'tool.started', callId: 'c1', tool: 'write', input: '{"file_path":"a.md"}' },
    { kind: 'tool.finished', callId: 'c1', tool: 'write', output: 'ok', isError: false },
  ]);
  const tool = model.snapshot().find((m) => m.kind === 'tool');
  assert.equal(tool.action, '写入文件');
  assert.equal(tool.target, 'a.md');
  assert.equal(tool.status, 'ok');
  assert.equal(tool.output, 'ok');
});

test('审批：请求与决策更新同一条 ask', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'approval.requested', approvalId: 'ap-1', tool: 'pwsh', summary: '运行命令' },
    { kind: 'approval.decided', approvalId: 'ap-1', decision: 'allow', reason: 'user' },
  ]);
  const ask = model.snapshot().find((m) => m.kind === 'ask');
  assert.equal(ask.status, 'allowed');
  assert.equal(ask.by, '你');
  assert.equal(ask.title, '需要确认：运行命令');
  assert.equal(ask.capability, undefined, '标题已含动作，不再重复挂标签');
});

test('失败轮次产出 notice', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'turn.ended', status: 'failed', ok: false, error: { code: 'CLAW_X', message: 'boom' } },
  ]);
  const notice = model.snapshot().find((m) => m.kind === 'notice');
  assert.equal(notice.tone, 'fail');
  assert.match(notice.detail, /boom/);
  assert.deepEqual(notice.actions, ['重试']);
});

test('run.failed 之后轮次失败：只留一张卡，并补上重试', () => {
  const { model, actions } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'run.failed', code: 'CLAW_TURN_TIMEOUT', message: 'turn exceeded 600000ms' },
    { kind: 'turn.ended', status: 'failed', ok: false, error: { code: 'CLAW_TURN_TIMEOUT', message: 'turn exceeded 600000ms' } },
  ]);
  const notices = model.snapshot().filter((m) => m.kind === 'notice');
  assert.equal(notices.length, 1, '同一次失败不出现两张同义卡');
  assert.equal(notices[0].tone, 'fail');
  assert.match(notices[0].detail, /CLAW_TURN_TIMEOUT/);
  assert.deepEqual(notices[0].actions, ['重试']);
  assert.ok(actions.some((a) => a.op === 'update' && a.id === notices[0].id));
});

test('run.failed 之后轮次照常完成：这张卡保留，且不带重试', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'run.failed', code: 'BUSY', message: 'protocol error' },
    { kind: 'turn.ended', status: 'completed', ok: true },
  ]);
  const notices = model.snapshot().filter((m) => m.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].tone, 'warn');
  assert.equal(notices[0].actions, undefined);
});

test('resume 被拒：不补同义失败卡，由 session.lost 那张接手', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'turn.ended', status: 'failed', ok: false, resumeRejected: true, error: { code: 'CLAW_RESUME_REJECTED', message: 'gone' } },
    { kind: 'session.lost' },
  ]);
  const notices = model.snapshot().filter((m) => m.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].actions, ['新开会话']);
});

test('停止一轮：还挂着的审批就地收掉，不再留按钮', () => {
  const { model, actions } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'tool.started', callId: 'c1', tool: 'write', input: '{"file_path":"a.md"}' },
    { kind: 'approval.requested', approvalId: 'ap-1', tool: 'pwsh', summary: '运行命令' },
    { kind: 'turn.ended', status: 'cancelled', ok: false },
  ]);
  const ask = model.snapshot().find((m) => m.kind === 'ask');
  assert.equal(ask.status, 'denied');
  assert.equal(ask.reason, '已停止');
  assert.ok(actions.some((a) => a.op === 'update' && a.id === 'ap-1'));
  const tool = model.snapshot().find((m) => m.kind === 'tool');
  assert.equal(tool.status, 'idle', '没有结果的工具卡不再停在「进行中」');
  assert.ok(actions.some((a) => a.op === 'update' && a.id === 'c1'));
  assert.ok(model.snapshot().some((m) => m.kind === 'notice' && m.title === '已停止'));
});

test('正常完成的轮次不动还在跑的工具卡（结果没到就先留着）', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'tool.started', callId: 'c1', tool: 'write', input: '{"file_path":"a.md"}' },
    { kind: 'turn.ended', status: 'completed', ok: true },
  ]);
  assert.equal(model.snapshot().find((m) => m.kind === 'tool').status, 'run');
});

test('自发反馈：after_turn 文本不进消息流，也不污染主回复', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'assistant.delta', text: '主回复' },
    { kind: 'assistant.delta', text: ' 观察', afterTurn: true },
    { kind: 'turn.ended', status: 'completed', ok: true, afterTurn: { status: 'completed', output: ' 观察' } },
  ]);
  const snapshot = model.snapshot();
  const bot = snapshot.find((m) => m.kind === 'text' && m.role === 'bot');
  assert.equal(bot.text, '主回复');
  assert.equal(snapshot.filter((m) => m.kind === 'notice').length, 0, '小动作只走状态栏，不占消息卡');
});

test('自发反馈回复「无」时消息流不受影响', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'assistant.delta', text: '好' },
    { kind: 'turn.ended', status: 'completed', ok: true, afterTurn: { status: 'completed', output: '无' } },
  ]);
  assert.equal(model.snapshot().filter((m) => m.kind === 'notice').length, 0);
});

test('会话丢失产出可操作 notice', () => {
  const { model } = run([{ kind: 'session.lost' }]);
  const notice = model.snapshot()[0];
  assert.equal(notice.kind, 'notice');
  assert.deepEqual(notice.actions, ['新开会话']);
});

test('计划 / 进度 / 产物 / 子代理 / 总结 折叠成对应卡片', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'plan.updated', title: '整理日程', steps: [{ text: 'a', state: 'todo' }] },
    { kind: 'progress.updated', title: '整理日程', steps: [{ text: 'a', state: 'run' }] },
    { kind: 'artifact.created', path: 'D:\\notes.md', name: 'notes.md', action: 'write' },
    { kind: 'agents.updated', agents: [{ id: 'a1', state: 'running' }] },
    { kind: 'agents.updated', agents: [{ id: 'a1', state: 'idle' }] },
    { kind: 'turn.summary', stats: ['耗时 1.0s'], files: [{ path: 'D:\\notes.md', delta: '写入' }] },
    { kind: 'turn.ended', status: 'completed', ok: true },
  ]);
  const kinds = model.snapshot().map((m) => m.kind);
  assert.deepEqual(kinds, ['text', 'plan', 'progress', 'artifact', 'agents', 'summary']);
  const agents = model.snapshot().find((m) => m.kind === 'agents');
  assert.equal(agents.agents[0].state, 'idle', 'agents 卡片就地更新而不是重复追加');
  const summary = model.snapshot().find((m) => m.kind === 'summary');
  assert.deepEqual(summary.stats, ['耗时 1.0s']);
  assert.equal(summary.files[0].path, 'D:\\notes.md');
});

test('图片卡片', () => {
  resetIds();
  const model = new ChatModel();
  model.apply({ kind: 'turn.started', turnId: 't1', prompt: 'x' });
  model.apply({ kind: 'image.created', src: 'data:image/png;base64,AA', caption: '截图' });
  assert.ok(model.snapshot().some((m) => m.kind === 'image'));
});

test('问答卡：保留所有问题、多选、说明与选项描述', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    {
      kind: 'question.asked',
      askId: 'ask-1',
      turnId: 't1',
      questions: [
        {
          id: 'q1',
          text: '选哪个方案？',
          detail: '会影响后续步骤',
          header: '方案',
          optionDetails: [{ label: '方案 A', description: '更稳' }, { label: '方案 B' }],
          multiSelect: false,
        },
        { id: 'q2', text: '还想要哪些？', options: ['日志', '截图'], multiSelect: true },
      ],
    },
  ]);
  const card = model.snapshot().find((m) => m.kind === 'question');
  assert.equal(card.askId, 'ask-1');
  assert.equal(card.questions.length, 2);
  assert.equal(card.questions[0].detail, '会影响后续步骤');
  assert.deepEqual(card.questions[0].options, [
    { label: '方案 A', description: '更稳' },
    { label: '方案 B' },
  ]);
  assert.equal(card.questions[1].multiSelect, true);
  assert.deepEqual(card.questions[1].options, [{ label: '日志' }, { label: '截图' }]);
  assert.equal(card.status, 'pending');
});

test('问答决策就地更新卡片；轮次取消时未决提问失效', () => {
  const { model, actions } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'question.asked', askId: 'ask-1', turnId: 't1', questions: [{ id: 'q1', options: ['A', 'B'] }] },
    {
      kind: 'question.decided',
      askId: 'ask-1',
      answered: true,
      answers: [{ id: 'q1', selected: ['A'] }],
    },
    { kind: 'question.asked', askId: 'ask-2', turnId: 't1', questions: [{ id: 'q2', options: ['C'] }] },
    { kind: 'turn.ended', turnId: 't1', status: 'cancelled', ok: false },
  ]);
  const [first, second] = model.snapshot().filter((m) => m.kind === 'question');
  assert.equal(first.status, 'answered');
  assert.deepEqual(first.answers, [{ id: 'q1', selected: ['A'] }]);
  assert.equal(second.status, 'expired', '停止后不能留下可点的提问按钮');
  assert.ok(actions.some((action) => action.op === 'update' && action.id === 'ask-2'));
});
