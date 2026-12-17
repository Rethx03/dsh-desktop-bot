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

test('回调轮丢失末尾增量时，使用最终原文补齐回复', () => {
  const full = '第一条有来源。\n\n**第二条完整标题**\n还有后续。';
  const { model, actions } = run([
    { kind: 'turn.started', childNotice: true, childNoticeDetails: { status: 'completed' } },
    { kind: 'assistant.delta', text: '第一条有来源。\n\n**第二条' },
    { kind: 'turn.ended', status: 'completed', text: full },
    { kind: 'turn.started', prompt: '?' },
  ]);
  const [notice, reply, next] = model.messages;
  assert.equal(notice.kind, 'child-notice');
  assert.equal(reply.text, full);
  assert.equal(next.text, '?');
  assert.ok(actions.some((action) => action.op === 'update' && action.id === reply.id));
});

test('自动回调失败无法重发上一条用户输入，普通失败仍提供重试', () => {
  const { model } = run([
    { kind: 'turn.started', prompt: '用户消息' },
    { kind: 'turn.ended', status: 'failed' },
    { kind: 'turn.started', childNotice: true, childNoticeDetails: { status: 'completed' } },
    { kind: 'run.failed', code: 'CLAW_TURN_TIMEOUT' },
    { kind: 'turn.ended', status: 'failed' },
  ]);
  assert.deepEqual(model.messages[1].actions, ['重试']);
  assert.equal(model.messages.at(-1).actions, undefined);
});

test('最终原文补全工具后的回复，工具前已吻合的文字保留位置', () => {
  const { model } = run([
    { kind: 'turn.started', prompt: '核对文档' },
    { kind: 'assistant.delta', text: '我先查文档。' },
    { kind: 'tool.started', callId: 'read-1', tool: 'read' },
    { kind: 'assistant.delta', text: '结论' },
    { kind: 'turn.ended', status: 'completed', text: '我先查文档。结论见附录。' },
  ]);
  assert.deepEqual(model.messages.slice(1).map((message) => message.text ?? message.kind), [
    '我先查文档。', 'tool', '结论见附录。',
  ]);
});

test('最终原文和多段增量不符时，去掉重复尾段', () => {
  const { model, actions } = run([
    { kind: 'turn.started', prompt: '继续' },
    { kind: 'assistant.delta', text: '前半段缺字。' },
    { kind: 'tool.started', callId: 'read-1', tool: 'read' },
    { kind: 'assistant.delta', text: '后半段。' },
    { kind: 'turn.ended', status: 'completed', text: '补齐前半段缺字。后半段。' },
  ]);
  assert.deepEqual(model.messages.filter((message) => message.role === 'bot').map((message) => message.text), ['补齐前半段缺字。后半段。']);
  assert.ok(actions.some((action) => action.op === 'remove'));
});

test('只收到最终原文也显示完整回复，达到输出上限时附提示', () => {
  const { model } = run([
    { kind: 'turn.started', prompt: '写一份长稿' },
    { kind: 'turn.ended', status: 'completed', stopReason: 'max-tokens', text: '生成到这里。' },
  ]);
  assert.equal(model.messages[1].text, '生成到这里。');
  assert.equal(model.messages[2].title, '回复达到输出上限');
});

test('运行中断且最终原文为空时，已收到的回复仍然可见', () => {
  const { model } = run([
    { kind: 'turn.started', prompt: '继续' },
    { kind: 'assistant.delta', text: '已有内容。' },
    { kind: 'turn.ended', status: 'failed', text: '' },
  ]);
  assert.equal(model.messages[1].text, '已有内容。');
  assert.equal(model.messages[2].kind, 'notice');
});

test('子 Bot 回调优先使用结构化详情，历史提示回放成同一种通知', () => {
  const details = { botId: 'bot-123', name: '小鲸', status: 'completed', reply: '**整理完成**\n保留原始换行' };
  const { model } = run([
    { kind: 'turn.started', prompt: '整理工作区' },
    { kind: 'turn.ended', status: 'completed' },
    { kind: 'turn.started', childNotice: true, childNoticeDetails: details, prompt: '模型收到的提示' },
    { kind: 'assistant.delta', text: '小鲸已经整理完成。' },
    { kind: 'turn.ended', status: 'completed' },
    { kind: 'turn.started', childNotice: true, prompt: `旧提示\n${JSON.stringify(details)}` },
  ]);
  const [user, live, summary, replay] = model.snapshot();
  assert.equal(user.role, 'user');
  assert.equal(live.kind, 'child-notice');
  assert.equal(live.role, undefined);
  assert.equal(live.reply, details.reply);
  assert.equal(live.botId, details.botId);
  assert.equal(summary.role, 'bot');
  assert.equal(summary.text, '小鲸已经整理完成。');
  assert.deepEqual({ ...replay, id: live.id }, live);
});

test('缺损历史回调显示通用通知，普通消息保留原文，子 Bot 提问显示等待状态', () => {
  const prompt = '用户输入\n{"botId":"bot-123"}';
  const { model } = run([
    { kind: 'turn.started', prompt },
    { kind: 'turn.started', childNotice: true, prompt: '旧提示\n{损坏内容' },
    {
      kind: 'turn.started', childNotice: true, prompt: '宿主提示',
      childNoticeDetails: { botId: 'bot-123', questions: [{ question: '要归档吗？' }] },
    },
  ]);
  const [user, unknown, question] = model.snapshot();
  assert.equal(user.text, prompt);
  assert.equal(user.role, 'user');
  assert.equal(unknown.kind, 'child-notice');
  assert.equal(unknown.reply, undefined);
  assert.equal(question.status, 'question');
  assert.equal(question.questions[0].question, '要归档吗？');
});

test('旧回调触及历史长度上限时保留原轮次引用', () => {
  const details = { botId: 'bot-123', taskId: 'task-123', reply: '字'.repeat(24_000) };
  const { model } = run([
    { kind: 'turn.started', childNotice: true, prompt: `旧提示\n${JSON.stringify(details)}` },
  ]);
  assert.equal(model.messages[0].fullReplyTaskId, details.taskId);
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
