import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../../app/server.mjs';

async function until(predicate) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(35);
  }
  assert.fail('未观察到预期的工作台或任务状态');
}

test('主 Bot 异步派发并追问，子 Bot 历史可见且可跨重启唤醒', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claw-sub-bots-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  await mkdir(workspace);
  await mkdir(dataDir);
  await writeFile(path.join(workspace, 'report-count'), '0');
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspace }));
  const options = { mock: true, mockMode: 'sub_bots', port: 0, dataDir, log: false };
  let server = await startServer(options);
  t.after(() => server.close());

  const request = (route, body) => fetch(server.url + route, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  async function json(route, body) {
    const response = await request(route, body);
    const payload = await response.json();
    assert.ok(response.ok, `${route}: ${JSON.stringify(payload)}`);
    return payload;
  }
  const { conversation: main } = await json('/api/conversations', { title: '主 Bot' });
  const turns = (events, kind) => events.filter((event) => event.kind === kind);
  const mainEvents = async () => (await json(`/api/conversations/${main.id}/events`)).events;
  const childEvents = async (bot) => (await json(`/api/sub-bots/${bot.id}/events`)).events;
  const bots = async () => (await json('/api/sub-bots')).bots;

  await json('/api/turn', { conversationId: main.id, text: '创建档案员' });
  const bot = await until(async () => (await bots()).find((entry) => entry.status === 'running'));
  assert.deepEqual(bot.avatar, { shape: 'leaf', color: 'green' });
  assert.equal(bot.name, '档案员');
  const mainTurn = await until(async () => turns(await mainEvents(), 'turn.ended')[0]);
  assert.match(mainTurn.text, /继续主 Bot 的工作/);
  assert.equal(turns(await childEvents(bot), 'turn.ended').length, 0);
  assert.equal((await request('/api/turn', { conversationId: bot.id, text: '直接向子 Bot 发消息' })).status, 404);

  await writeFile(path.join(workspace, 'release-first-turn'), 'ok');
  await until(async () => ((await bots())[0].status === 'sleeping') &&
    turns(await mainEvents(), 'turn.ended').some((event) => /收到子 Bot 回复：MOSS-72/.test(event.text)));
  await until(async () => !server.core.isBusy);
  await json('/api/turn', { conversationId: main.id, text: '检查宿主错误' });
  await until(async () => turns(await mainEvents(), 'turn.ended').some((event) => event.text === '宿主错误已正确返回。'));
  const before = turns(await childEvents(bot), 'turn.ended');
  assert.deepEqual(before.map((event) => event.text), ['已记住 MOSS-72', 'MOSS-72']);
  assert.equal(before[0].sessionId, before[1].sessionId);
  assert.ok((await childEvents(bot)).some((event) => event.kind === 'question.decided' && event.answered));
  await server.close();
  server = await startServer(options);
  assert.equal((await bots())[0].id, bot.id);
  assert.equal((await bots())[0].status, 'sleeping');
  assert.equal(turns(await childEvents(bot), 'turn.ended').length, 2);
  await json('/api/turn', { conversationId: main.id, text: '唤醒档案员' });
  await until(async () => (await readFile(path.join(workspace, 'report-count'), 'utf8')) === '2');
  const after = turns(await childEvents(bot), 'turn.ended');
  assert.equal(after.length, 3);
  assert.equal(after[2].sessionId, before[0].sessionId);
  assert.equal(after[2].text, 'MOSS-72');
  const notices = turns(await mainEvents(), 'turn.started').filter((event) => event.childNotice);
  assert.equal(notices.length, 4);
  assert.equal(new Set(notices.map((event) => event.sourceTaskId)).size, 4);
  assert.ok(notices.every((event) => event.childNoticeDetails.botId === bot.id));
  assert.deepEqual(notices.slice(1).map((event) => event.childNoticeDetails.reply), ['已记住 MOSS-72', 'MOSS-72', 'MOSS-72']);
  const tasks = await until(async () => {
    const ledger = JSON.parse(await readFile(path.join(dataDir, 'sub-bots', 'index.json'), 'utf8'));
    return ledger.tasks.every((task) => task.delivered) ? ledger.tasks : null;
  });
  assert.ok(tasks.every((task) => !Object.hasOwn(task, 'prompt') && !Object.hasOwn(task, 'text')));
  await until(async () => !server.core.isBusy);
  await json('/api/turn', { conversationId: main.id, text: '归档档案员' });
  await until(async () => (await bots()).length === 0);
  const archived = await json(`/api/sub-bots/${bot.id}/events`);
  assert.equal(archived.bot.status, 'archived');
  assert.equal(turns(archived.events, 'turn.ended').length, 3);
});
