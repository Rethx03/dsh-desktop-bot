/**
 * 使用本机 DSH profile 的真实模型验证子 Bot 闭环。
 * CLAW_DSH_ROOT 可指定完整的 DSH 安装目录，CLAW_DSH_PROFILE 默认 clawdev。
 * 测试应用数据和工作区位于新建的临时目录。
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../app/server.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'claw-sub-bots-real-'));
const workspace = path.join(root, 'workspace');
const dataDir = path.join(root, 'data');
const token = `MOSS-${randomBytes(4).toString('hex').toUpperCase()}`;
await mkdir(workspace);
await mkdir(dataDir);
await writeFile(path.join(workspace, 'verify-note.txt'), `${token}\n`);
await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({
  workspace, setup: { completedAt: new Date().toISOString() }, permission: 'never',
  model: {
    provider: process.env.CLAW_E2E_PROVIDER ?? 'deepseek-account',
    id: process.env.CLAW_E2E_MODEL ?? 'deepseek-flash',
  },
}));
console.log('验收数据目录', root);
const options = { port: 0, dataDir, installRoot: process.env.CLAW_DSH_ROOT, profile: process.env.CLAW_DSH_PROFILE ?? 'clawdev' };
let server = await startServer(options);

async function json(route, body) {
  const response = await fetch(server.url + route, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok, `${route}: ${JSON.stringify(result)}`);
  return result;
}

async function waitFor(label, check, timeout = 110_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) {
      console.log('PASS', label);
      return result;
    }
    await delay(300);
  }
  assert.fail(label);
}

try {
  assert.equal(server.settings().setup.required, false, server.settings().setup.startupError);
  const { conversation: main } = await json('/api/conversations', { title: '主 Bot 验收' });
  const send = (text) => json('/api/turn', { conversationId: main.id, text });
  const mainEvents = async () => (await json(`/api/conversations/${main.id}/events`)).events;
  const finish = (id) => waitFor('主 Bot 结束当前轮次', async () => {
    const event = (await mainEvents()).find((item) => item.turnId === id && item.kind === 'turn.ended');
    if (event) assert.ok(event.ok, JSON.stringify(event.error));
    return event;
  });
  const list = async () => (await json('/api/sub-bots')).bots;

  const first = await send([
    '按顺序调用产品工具 bot_child_create 与 bot_child_send。',
    '创建名为「档案员」的子 Bot，role 为档案整理，color 为 green，shape 为 leaf。',
    '委派内容为「用 DSH 原生文件读取工具读取工作区 verify-note.txt，报告唯一代号并记住它，供后续追问。」',
    '你自己只确认已委派并结束这轮，保留主 Bot 的工作自由，不要读该文件。',
    '第一次收到档案员完成通知后，自动调用 bot_child_send 追问同一档案员「刚才的代号是什么？只用会话记忆，不再读文件。」',
    '收到这个追问的结果后只报告代号，结束即可。只追问一次。',
  ].join('\n'));
  const firstMain = await finish(first.turnId);
  const bot = await waitFor('工作台出现带名称和形象的子 Bot', async () => (await list()).find((entry) => entry.name === '档案员'));
  assert.deepEqual(bot.avatar, { shape: 'leaf', color: 'green' });
  const childEvents = async () => (await json(`/api/sub-bots/${bot.id}/events`)).events;
  const childTurns = async () => (await childEvents()).filter((event) => event.kind === 'turn.ended');
  const firstTwo = await waitFor('子 Bot 执行原生工具并收到主 Bot 自动追问', async () => {
    const completed = await childTurns();
    for (const event of completed) assert.ok(event.ok, JSON.stringify(event.error));
    return completed.length >= 2 ? completed : null;
  });
  assert.notEqual(firstMain.sessionId, firstTwo[0].sessionId);
  assert.equal(firstTwo[1].sessionId, firstTwo[0].sessionId);
  assert.match(firstTwo[0].text, new RegExp(token));
  assert.match(firstTwo[1].text, new RegExp(token));
  const childLog = await childEvents();
  assert.ok(childLog.some((event) => event.kind === 'tool.started' && event.turnId === firstTwo[0].turnId));
  assert.ok(!childLog.some((event) => event.kind === 'tool.started' && event.turnId === firstTwo[1].turnId));
  await waitFor('主 Bot 收到第二次异步通知', async () => {
    const events = await mainEvents();
    const notice = events.find((event) => event.kind === 'turn.started' && event.sourceTaskId === firstTwo[1].sourceTaskId);
    return notice && events.some((event) => event.kind === 'turn.ended' && event.turnId === notice.turnId && event.ok) &&
      !server.core.isBusy;
  });

  const sleep = await send(`仅调用 bot_child_manage 将 ${bot.id} 设为 sleep，并确认。`);
  await finish(sleep.turnId);
  await waitFor('子 Bot 睡眠', async () => (await list())[0].status === 'sleeping');
  await server.close();
  server = await startServer(options);
  assert.equal((await list())[0].id, bot.id);
  assert.equal((await list())[0].status, 'sleeping');
  assert.equal((await childTurns()).length, 2);
  const wake = await send(`调用 bot_child_manage 唤醒 ${bot.id}，然后用 bot_child_send 委派「仅根据原会话记忆回答最初的档案代号，不用工具读取文件。」收到完成通知后只总结代号。`);
  await finish(wake.turnId);
  const third = await waitFor('重启后唤醒并续接同一 DSH session', async () => (await childTurns())[2]);
  assert.ok(third.ok, JSON.stringify(third.error));
  assert.equal(third.sessionId, firstTwo[0].sessionId);
  assert.match(third.text, new RegExp(token));
  assert.ok(!(await childEvents()).some((event) => event.kind === 'tool.started' && event.turnId === third.turnId));
  await waitFor('重启后结果回传主 Bot', async () => (await mainEvents()).some(
    (event) => event.kind === 'turn.ended' && event.sourceTaskId === third.sourceTaskId && event.text.includes(token),
  ));
  console.log('通过真实 DSH 子 Bot 闭环验收');
} finally {
  await server.close();
}
