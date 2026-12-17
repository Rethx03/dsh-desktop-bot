/**
 * npm run ui:build
 * electron scripts/e2e-reply-ui.cjs
 *
 * 使用产品工作台和一个本地事件源测试流式回复。无需调用模型。
 */
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const publicDir = path.resolve(__dirname, '..', 'app', 'public');
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'claw-reply-ui-'));
const conversationId = 'conv-reply-ui';
const prefix = '第一项已核对。\n\n**第二项';
const suffix = '的完整标题**\n来源和总结都已保留。';
const answer = prefix + suffix;
const clients = new Set();
let history = [];
let eventSeq = 0;
let connections = 0;

app.setPath('userData', dataDir);

function event(turnId, kind, fields = {}) {
  return { kind, conversationId, eventId: `evt-${++eventSeq}`, turnId, ...fields };
}

function started(turnId, childNotice = false) {
  return event(turnId, 'turn.started', {
    prompt: '请汇总结果',
    ...(childNotice ? { childNotice, childNoticeDetails: { name: '小鲸', status: 'completed', reply: '已查完。' } } : {}),
  });
}

function finished(turnId, text) {
  return event(turnId, 'turn.ended', { status: 'completed', ok: true, text });
}

function deliver(...events) {
  history.push(...events);
  for (const res of clients) {
    for (const item of events) res.write(`data: ${JSON.stringify(item)}\n\n`);
  }
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    clients.add(res);
    connections += 1;
    res.write('retry: 50\n\n');
    req.on('close', () => clients.delete(res));
    return;
  }
  if (pathname.startsWith('/api/')) {
    const result = pathname === '/api/state'
      ? { settings: { theme: 'dark' }, conversations: [{ id: conversationId }] }
      : pathname === '/api/sub-bots' ? { bots: [] } : { events: history };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!/^[\w.-]+\.(html|js|css|png)$/.test(file)) return res.writeHead(404).end();
  const content = await readFile(path.join(publicDir, file)).catch(() => null);
  if (!content) return res.writeHead(404).end();
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.html': 'text/html' };
  res.writeHead(200, { 'content-type': mime[path.extname(file)] });
  res.end(content);
});

async function until(check, label) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail(label);
}

app.whenReady().then(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/?still`;
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  const js = (code) => win.webContents.executeJavaScript(code);
  const replyText = () => js("document.querySelector('#stream .cm-msg--bot')?.innerText ?? ''");
  const endsWithSummary = async () => (await replyText()).includes(suffix.split('\n').at(-1));
  async function load(events) {
    history = events;
    const oldConnections = connections;
    await win.loadURL(url);
    await until(() => connections > oldConnections, '工作台订阅事件流');
  }
  try {
    const replay = 'turn-replay';
    await load([started(replay, true), event(replay, 'assistant.delta', { text: prefix })]);
    await until(async () => (await replyText()).includes('第二项'), '恢复正在生成的历史轮次');
    deliver(event(replay, 'assistant.delta', { text: suffix }));
    await until(endsWithSummary, '恢复运行中的回复后，后续增量立即显示');
    deliver(finished(replay, answer));
    assert.equal(await js("document.querySelectorAll('.child-notice').length"), 1);
    console.log('PASS 回放进行中的子 Bot 回调后，当前回复继续流式显示');

    const loss = 'turn-loss';
    await load([started(loss), event(loss, 'assistant.delta', { text: prefix })]);
    await until(async () => (await replyText()).includes('第二项'), '展示已收到的前缀');
    deliver(finished(loss, answer), started('turn-next'));
    await until(endsWithSummary, '缺少增量时用完整结果补齐');
    assert.equal(await js("document.querySelectorAll('#stream .cm-msg--bot').length"), 1);
    console.log('PASS 流式帧缺失时，完整结果回填原消息，随后仍可开始新一轮');

    const reconnect = 'turn-reconnect';
    await load([started(reconnect), event(reconnect, 'assistant.delta', { text: prefix })]);
    await until(async () => (await replyText()).includes('第二项'), '断线前展示已收到的前缀');
    const oldConnections = connections;
    history.push(event(reconnect, 'assistant.delta', { text: suffix }), finished(reconnect, answer));
    for (const res of clients) res.end();
    await until(() => connections > oldConnections, '事件流自动重连');
    await until(endsWithSummary, '重连补读断线期间落盘的最终回复');
    await until(() => js("document.getElementById('send').getAttribute('aria-label') === '发送'"), '重连后恢复输入区');
    assert.equal(await js("document.querySelectorAll('#stream .cm-msg--bot').length"), 1);
    console.log('PASS 断线丢失增量和结束事件后，重连恢复回复和输入区');
  } finally {
    win.destroy();
    for (const res of clients) res.end();
    await new Promise((resolve) => server.close(resolve));
  }
}).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
