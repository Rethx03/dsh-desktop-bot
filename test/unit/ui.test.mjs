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
  assert.equal(snapshot[2].role, 'bot');
  assert.equal(snapshot[2].text, '你好');
  assert.ok(actions.some((a) => a.op === 'push' && a.text === '你'));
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
  assert.equal(ask.capability, '运行命令');
});

test('失败轮次产出 notice', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'turn.ended', status: 'failed', ok: false, error: { code: 'CLAW_X', message: 'boom' } },
  ]);
  const notice = model.snapshot().find((m) => m.kind === 'notice');
  assert.equal(notice.tone, 'fail');
  assert.match(notice.detail, /boom/);
});

test('自发反馈：after_turn 文本变成「小动作」而不是主回复', () => {
  const { model } = run([
    { kind: 'turn.started', turnId: 't1', prompt: 'x' },
    { kind: 'assistant.delta', text: '主回复' },
    { kind: 'assistant.delta', text: ' 观察', afterTurn: true },
    { kind: 'turn.ended', status: 'completed', ok: true, afterTurn: { status: 'completed', output: ' 观察' } },
  ]);
  const snapshot = model.snapshot();
  const bot = snapshot.find((m) => m.kind === 'text' && m.role === 'bot');
  assert.equal(bot.text, '主回复');
  const note = snapshot.find((m) => m.kind === 'notice');
  assert.equal(note.title, '小动作');
  assert.equal(note.detail, '观察');
});

test('自发反馈回复「无」时不产出小动作', () => {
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

test('图片与记忆卡片', () => {
  resetIds();
  const model = new ChatModel();
  model.apply({ kind: 'turn.started', turnId: 't1', prompt: 'x' });
  model.apply({ kind: 'image.created', src: 'data:image/png;base64,AA', caption: '截图' });

  const written = model.apply({ kind: 'memory.written', id: 'mem-1', text: '用户喜欢简洁回答' });
  assert.equal(written[0].op, 'append');
  assert.deepEqual(written[0].message, { id: 'mem-1', kind: 'memory', text: '用户喜欢简洁回答' });
  assert.ok(model.snapshot().some((m) => m.kind === 'image'));

  const removed = model.apply({ kind: 'memory.removed', id: 'mem-1' });
  assert.deepEqual(removed, [{ op: 'remove', id: 'mem-1' }]);
  assert.equal(model.snapshot().filter((m) => m.kind === 'memory').length, 0);
});
