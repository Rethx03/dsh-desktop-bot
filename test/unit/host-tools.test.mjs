import assert from 'node:assert/strict';
import test from 'node:test';
import { installHostTools } from '../../runtime/host-tools.js';

test('宿主业务失败和无效应答让 DSH 工具执行失败', async (t) => {
  const registered = new Map();
  const frames = [];
  const agent = {};
  const runtime = { activeRequestId: 'turn-one', activeAgent: agent, write: (frame) => frames.push(frame) };
  const bridge = installHostTools(runtime, (tool) => tool, {
    register: (tool) => { registered.set(tool.name, tool); return () => registered.delete(tool.name); },
  });
  t.after(() => bridge.close());
  const exec = { agent, signal: new AbortController().signal };
  for (const [name, message] of [
    ['bot_child_send', '子 Bot 不存在，请先查询列表'],
    ['bot_child_answer', '问题 ID 或选项无效'],
    ['bot_child_send', '请先唤醒子 Bot'],
    ['bot_child_create', '未知的子 Bot 颜色'],
  ]) {
    const call = registered.get(name).execute({}, exec);
    bridge.reply({ ...frames.at(-1), result: { ok: false, error: message } });
    await assert.rejects(call, { message });
  }
  const tool = registered.get('bot_child_manage');
  const invalid = tool.execute({}, exec);
  bridge.reply({ ...frames.at(-1), result: {} });
  await assert.rejects(invalid, /无效的应答/);

  const success = tool.execute({}, exec);
  const frame = frames.at(-1);
  bridge.reply({ ...frame, request_id: 'turn-other', result: { ok: false } });
  bridge.reply({ ...frame, result: { ok: true, bots: [] } });
  assert.deepEqual(JSON.parse(await success), { ok: true, bots: [] });
});
