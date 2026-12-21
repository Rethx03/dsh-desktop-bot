import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const serverPath = path.join(repoRoot, 'app', 'server.mjs');

async function startServer(t, { mode = 'normal', port, dataDir: fixedDataDir = null, env = {} }) {
  const dataDir = fixedDataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'claw-ui-')));
  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLAW_MOCK: '1',
      CLAW_MOCK_MODE: mode,
      CLAW_UI_PORT: String(port),
      CLAW_UI_DATA: dataDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/state`);
      if (response.ok) {
        t.after(async () => {
          child.kill();
          if (!fixedDataDir) await rm(dataDir, { recursive: true, force: true });
        });
        return { base, child, logs, dataDir };
      }
    } catch {
      // 还没起来
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill();
  throw new Error(`server did not start:\n${logs.join('')}`);
}

async function getJson(base, pathName, options) {
  const response = await fetch(`${base}${pathName}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const body = await response.json();
  assert.ok(response.ok, `${pathName} -> ${response.status} ${JSON.stringify(body)}`);
  return body;
}

function rawRequest(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: 'GET', headers }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

test('本地 API 拒绝非回环 Host 与跨源 Origin', async (t) => {
  const { base } = await startServer(t, { port: 8814 });
  assert.equal(await rawRequest(`${base}/api/state`, { Host: 'evil.example' }), 403);
  assert.equal(await rawRequest(`${base}/api/state`, { Origin: 'http://evil.example' }), 403);
  assert.equal(await rawRequest(`${base}/api/state`, { Origin: base }), 200);
  const state = await getJson(base, '/api/state');
  assert.equal(state.appName, 'DSH Desktop Bot');
});

async function waitFor(base, conversationId, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { events } = await getJson(base, `/api/conversations/${conversationId}/events`);
    const found = events.find(predicate);
    if (found) return events;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('waitFor timeout');
}

test('DSH 卡片跨轮更新、按会话控制并下载已声明的工作区交付物', async (t) => {
  const { base, dataDir } = await startServer(t, { mode: 'dsh_cards', port: 8823 });
  const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const cwd = path.join(dataDir, 'workspace');
  await mkdir(cwd);
  await writeFile(path.join(cwd, '报告.html'), '<p>交付内容</p>');
  await writeFile(path.join(dataDir, 'private.txt'), 'outside');
  const { conversation: first } = await getJson(base, '/api/conversations', post({ title: '任务', cwd }));
  const { conversation: second } = await getJson(base, '/api/conversations', post({ title: '另一会话', cwd }));
  await getJson(base, '/api/turn', post({ conversationId: first.id, text: '启动卡片' }));
  const initial = await waitFor(base, first.id, (event) => event.kind === 'turn.ended');
  const cards = initial.filter((event) => event.kind === 'dsh.card');
  assert.deepEqual(cards.map((event) => event.card.kind), ['job', 'goal', 'workflow', 'delivery']);
  const [{ sessionId }] = cards;
  await getJson(base, '/api/turn', post({ conversationId: second.id, text: '开始另一轮' }));
  const secondEvents = await waitFor(base, second.id, (event) => event.kind === 'turn.ended');
  assert.ok(secondEvents.every((event) => event.kind !== 'dsh.card'));
  await waitFor(base, first.id, (event) => event.card?.outputDelta?.includes('其它会话'));

  const control = (kind, id, action, extra = {}) => fetch(`${base}/api/dsh-control`, post({ conversationId: first.id, sessionId, kind, id, action, ...extra }));
  assert.equal((await control('job', 'job-1', 'cancel', { conversationId: second.id })).status, 409);
  assert.equal((await control('job', 'job-1', 'pause')).status, 409);
  const paused = await control('goal', 'goal-1', 'pause', { revision: 1 });
  assert.equal(paused.status, 200, await paused.text());
  assert.equal((await control('goal', 'goal-1', 'resume', { revision: 1 })).status, 409);
  assert.equal((await control('goal', 'goal-1', 'resume', { revision: 2 })).status, 200);
  assert.equal((await control('workflow', 'workflow-1', 'cancel')).status, 200);
  assert.equal((await control('job', 'job-1', 'cancel')).status, 200);
  const replay = await waitFor(base, first.id, (event) => event.card?.kind === 'job' && event.card.status === 'idle');
  assert.equal(replay.filter((event) => event.kind === 'turn.started').length, 1);
  const delivery = cards.find((event) => event.card.kind === 'delivery');
  const download = (index, owner = first.id) => `${base}/api/conversations/${owner}/deliveries/${delivery.eventId}/${index}`;
  assert.equal((await fetch(download(0), { method: 'HEAD' })).status, 200);
  const file = await fetch(download(0));
  assert.match(file.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/);
  assert.equal(await file.text(), '<p>交付内容</p>');
  assert.equal((await fetch(download(1))).status, 403);
  assert.equal((await fetch(download(2))).status, 404);
  assert.equal((await fetch(download(0, second.id))).status, 404);
});

test('工作台 API：建会话 → 发消息 → 事件落盘（含自发反馈）', async (t) => {
  const { base } = await startServer(t, { port: 8801 });

  const state = await getJson(base, '/api/state');
  assert.equal(state.appName, 'DSH Desktop Bot');
  assert.equal(state.mock, true);
  assert.ok(state.settings.selfFeedback.enabled, '自发反馈默认开启');
  assert.equal(state.settings.petMode.enabled, true, '桌宠模式默认开启');
  assert.ok(state.settings.model, '启动时自动选定模型');

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'api-probe' }),
  });
  assert.match(conversation.id, /^conv-/);

  const turn = await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '你好' }),
  });
  assert.match(turn.turnId, /^turn-/);

  const events = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  const ended = events.find((event) => event.kind === 'turn.ended');
  assert.equal(ended.status, 'completed');
  assert.equal(ended.afterTurn?.status, 'completed', '自发反馈结果随轮次返回');
  assert.ok(events.some((event) => event.afterTurn === true), '小动作的帧带 after_turn 标记');

  const read = await getJson(base, `/api/conversations/${conversation.id}/events`);
  assert.ok(read.events.length > 5, '事件可回放');
});

test('工作台 API：审批卡交互（手动允许）', async (t) => {
  const { base } = await startServer(t, { mode: 'approval', port: 8802 });
  await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ permission: 'ask' }),
  });

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'approval-probe' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '写文件' }),
  });

  const requested = await waitFor(base, conversation.id, (event) => event.kind === 'approval.requested');
  const approval = requested.find((event) => event.kind === 'approval.requested');
  assert.ok(approval.approvalId);

  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.pendingApprovals, [approval.approvalId]);

  await getJson(base, '/api/approvals', {
    method: 'POST',
    body: JSON.stringify({ approvalId: approval.approvalId, decision: 'allow' }),
  });

  const done = await waitFor(base, conversation.id, (event) => event.kind === 'approval.decided');
  const decided = done.find((event) => event.kind === 'approval.decided');
  assert.equal(decided.decision, 'allow');
  assert.equal(decided.reason, 'user');

  const finished = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  assert.equal(finished.find((event) => event.kind === 'turn.ended').ok, true);
});

test('工作台 API：停止进行中的一轮', async (t) => {
  const { base } = await startServer(t, { mode: 'slow', port: 8808 });

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'cancel-probe' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '慢任务' }),
  });
  await waitFor(base, conversation.id, (event) => event.kind === 'turn.started');

  const cancelled = await getJson(base, '/api/cancel', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id }),
  });
  assert.equal(cancelled.ok, true);

  const ended = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  assert.equal(ended.find((event) => event.kind === 'turn.ended').status, 'cancelled');

  const again = await getJson(base, '/api/cancel', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id }),
  });
  assert.equal(again.ok, false, '没有在跑的轮次时返回 ok:false');
});

test('工作台 API：设置持久化', async (t) => {
  const { base } = await startServer(t, { port: 8803 });
  const updated = await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ permission: 'never', selfFeedback: { enabled: false }, theme: 'dark' }),
  });
  assert.equal(updated.settings.permission, 'never');
  assert.equal(updated.settings.theme, 'dark');
  assert.equal(updated.settings.selfFeedback.enabled, true, '自发反馈固定开启，旧客户端关闭请求无效');

  const state = await getJson(base, '/api/state');
  assert.equal(state.selfFeedback.enabled, true, '核心也始终开启自发反馈');
  assert.equal(state.settings.permission, 'never');
});

test('工作台 API：模型思考强度可配置并随轮次下发', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-ui-reasoning-'));
  const commandLog = path.join(dataDir, 'mock-commands.log');
  const { base } = await startServer(t, {
    port: 8818,
    dataDir,
    env: { MOCK_COMMAND_LOG: commandLog },
  });
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const selected = { provider: 'mock', id: 'mock-1', reasoningEffort: 'low' };
  const updated = await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ model: selected }),
  });
  assert.deepEqual(updated.settings.model, selected);
  assert.deepEqual((await getJson(base, '/api/state')).settings.model, selected);

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: '思考强度' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '你好' }),
  });
  await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');

  const commands = (await readFile(commandLog, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const execute = commands.find((command) => command.type === 'execute');
  assert.deepEqual(execute.model, { provider: 'mock', id: 'mock-1' });
  assert.equal(execute.reasoning_effort, 'low');
});

test('模型刷新接口：mock 下同步并返回最新模型目录', async (t) => {
  const { base } = await startServer(t, { port: 8817 });
  const result = await getJson(base, '/api/models/refresh', { method: 'POST', body: '{}' });
  assert.ok(Array.isArray(result.providers) && result.providers.length > 0);
  assert.equal(result.sync.mock, true);
  assert.equal(result.sync.changed, false);
  assert.equal(result.sync.restarted, false);
  assert.ok(result.model && typeof result.model.provider === 'string');
});

test('工作台 API：模型选择按目录归一化，非法档位清洗、未知模型拒绝', async (t) => {
  const { base } = await startServer(t, { port: 8819 });
  const cleaned = await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ model: { provider: 'mock', id: 'mock-1', reasoningEffort: 'ultra' } }),
  });
  assert.deepEqual(cleaned.settings.model, { provider: 'mock', id: 'mock-1' });

  const bad = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: { provider: 'mock', id: 'no-such-model' }, theme: 'light' }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'CLAW_UNKNOWN_MODEL');

  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.settings.model, cleaned.settings.model);
  assert.notEqual(state.settings.theme, 'light', '模型校验失败时不应部分应用同一请求');
});

test('工作台静态页面可加载', async (t) => {
  const { base } = await startServer(t, { port: 8804 });
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>DSH Desktop Bot<\/title>/);
  assert.match(html, /id="setup-screen"/);
  assert.match(html, /id="setup-dsh-root"/);
  assert.match(html, /id="setup-profile"/);
  assert.match(html, /id="setup-install-profile"/);
  assert.match(html, /一键配置运行环境/);
  assert.match(html, /id="setup-advanced"/);
  assert.match(html, /id="setup-env-state"/);
  assert.doesNotMatch(html, /id="setup-data-dir"/);
  assert.doesNotMatch(html, /id="setup-self-feedback"/);
  assert.match(html, /id="setup-workspace"/);
  assert.match(html, /id="setup-theme-seg"/);
  assert.match(html, /id="refresh-models"/);
  assert.match(html, /id="pet-mode"/);
  assert.doesNotMatch(html, /id="self-feedback"/);
  assert.match(html, /avatar-group--inline/);
  assert.match(html, /id="update-row"/);
  assert.match(html, /id="update-status"/);
  assert.match(html, /id="update-action"/);
  assert.doesNotMatch(html, /\.dsh-desktop-bot-worker/);
  assert.doesNotMatch(html, /系统数据目录/);
  const bundle = await fetch(`${base}/bundle.js`);
  assert.equal(bundle.status, 200);
  const js = await bundle.text();
  assert.match(js, /claw-messages|createStream/);

  // 应用图标：favicon 由同一份 PNG 提供
  const htmlWithIcon = await (await fetch(`${base}/`)).text();
  assert.match(htmlWithIcon, /rel="icon" type="image\/png" href="\.\/icon\.png"/);
  const icon = await fetch(`${base}/icon.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
});

test('设置跨服务重启持久化', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-ui-persist-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const first = await startServer(t, { port: 8805, dataDir });
  await getJson(first.base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({
      theme: 'dark',
      permission: 'never',
      petMode: { enabled: false },
      selfFeedback: { enabled: false },
    }),
  });
  await new Promise((resolve) => {
    first.child.once('close', resolve);
    first.child.kill();
  });

  const second = await startServer(t, { port: 8805, dataDir });
  const state = await getJson(second.base, '/api/state');
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.permission, 'never');
  assert.equal(state.settings.petMode.enabled, false, '桌宠模式开关跨重启持久化');
  assert.equal(state.selfFeedback.enabled, true, '自发反馈关闭请求不持久化');
});

test('设置文件损坏时保留损坏备份并使用默认设置启动', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-settings-corrupt-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(path.join(dataDir, 'settings.json'), '{not json', 'utf8');
  const { base } = await startServer(t, { port: 8815, dataDir });
  const state = await getJson(base, '/api/state');
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.permission, 'ask');
  const names = await readdir(dataDir);
  assert.ok(names.some((name) => name.startsWith('settings.json.corrupt-')));
});

test('会话事件接口拒绝编码路径穿越', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-events-traversal-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(path.join(dataDir, 'secret.jsonl'), `${JSON.stringify({ secret: true })}\n`, 'utf8');
  const { base } = await startServer(t, { port: 8816, dataDir });
  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'traversal-probe' }),
  });
  assert.match(conversation.id, /^conv-/);
  const response = await fetch(`${base}/api/conversations/..%2f..%2fsecret/events`);
  assert.equal(response.status, 404);
  assert.doesNotMatch(await response.text(), /secret/);
});

test('自发反馈始终开启：关闭请求不生效，新一轮仍带 after_turn', async (t) => {
  const { base } = await startServer(t, { port: 8806 });
  const updated = await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ selfFeedback: { enabled: false } }),
  });
  assert.equal(updated.settings.selfFeedback.enabled, true);

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'no-after-turn' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '你好' }),
  });

  const events = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  const ended = events.find((event) => event.kind === 'turn.ended');
  assert.equal(ended.ok, true);
  assert.equal(ended.afterTurn?.status, 'completed');
  assert.ok(events.filter((event) => event.afterTurn === true).length > 0);
});

test('工作台 API：问答卡交互', async (t) => {
  const { base } = await startServer(t, { mode: 'choice', port: 8807 });
  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'choice-probe' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '问我一件事' }),
  });

  const askedEvents = await waitFor(base, conversation.id, (event) => event.kind === 'question.asked');
  const asked = askedEvents.find((event) => event.kind === 'question.asked');
  assert.ok(asked.askId);

  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.pendingQuestions, [asked.askId]);

  await getJson(base, '/api/questions', {
    method: 'POST',
    body: JSON.stringify({ askId: asked.askId, answers: [{ id: 'q1', selected: ['方案 B'] }] }),
  });

  const decidedEvents = await waitFor(base, conversation.id, (event) => event.kind === 'question.decided');
  const decided = decidedEvents.find((event) => event.kind === 'question.decided');
  assert.equal(decided.answered, true);

  const finished = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  assert.equal(finished.find((event) => event.kind === 'turn.ended').text, '你选了 方案 B。');
});

test('工作区默认在仓库外，且可以切换', async (t) => {
  const { base } = await startServer(t, { port: 8809 });
  const state = await getJson(base, '/api/state');
  assert.ok(path.isAbsolute(state.workspace));
  assert.ok(!state.workspace.startsWith(repoRoot), '工作区不能落在源码仓库里');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await getJson(base, '/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ workspace: dir }),
  });

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'workspace-probe' }),
  });
  assert.equal(conversation.cwd, dir);
});

test('源码仓库里的旧会话拒绝执行（防止 agent 改源码）', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-legacy-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(path.join(dataDir, 'conversations'), { recursive: true });
  await writeFile(
    path.join(dataDir, 'conversations', 'index.json'),
    JSON.stringify({
      version: 1,
      conversations: [
        {
          id: 'conv-legacy',
          title: 'legacy',
          cwd: repoRoot,
          sessionId: null,
          state: 'idle',
          sessionLost: false,
          turnCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
    'utf8',
  );

  const { base } = await startServer(t, { port: 8810, mock: true, dataDir });

  const response = await fetch(`${base}/api/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: 'conv-legacy', text: '改点东西' }),
  });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.match(body.error, /源码仓库/);
});

test('附件：校验类型与数量，无文字也能发送，HTML 附件不以内联脚本回读', async (t) => {
  const { base } = await startServer(t, { port: 8811, mock: true, mockMode: 'chat' });
  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'attach-probe' }),
  });
  const turn = (body) =>
    fetch(`${base}/api/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: conversation.id, ...body }),
    });

  const badKind = await turn({ text: '', attachments: [{ kind: 'video', data: 'AAAA' }] });
  assert.equal(badKind.status, 400);

  const tooMany = await turn({
    text: '',
    attachments: Array.from({ length: 9 }, () => ({ kind: 'file', data: 'AAAA', name: 'x.txt' })),
  });
  assert.equal(tooMany.status, 413);

  const accepted = await turn({
    attachments: [
      { kind: 'file', name: 'notes.md', mediaType: 'text/markdown', data: Buffer.from('hi').toString('base64') },
      { kind: 'file', name: 'evil.html', mediaType: 'text/html', data: Buffer.from('<script>alert(1)</script>').toString('base64') },
    ],
  });
  assert.equal(accepted.status, 202);

  const events = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  const ended = events.find((event) => event.kind === 'turn.ended');
  assert.equal(ended.ok, true);
  const started = events.find((event) => event.kind === 'turn.started');
  assert.equal(started.prompt, '');
  assert.equal(started.attachments[0].kind, 'file');
  assert.equal(started.attachments[0].name, 'notes.md');
  assert.equal(started.attachments[0].size, 2);
  assert.match(started.attachments[0].url, /^\/api\/uploads\/[0-9a-f-]+\.md$/);

  // 附件真实落盘，并且能按 URL 回读（消息区图片预览就走这条）
  const stored = await fetch(`${base}${started.attachments[0].url}`);
  assert.equal(stored.status, 200);
  assert.equal(stored.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(stored.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await stored.arrayBuffer()).toString('utf8'), 'hi');

  // 可执行的网页附件不能以同源 text/html 回读。
  assert.match(started.attachments[1].url, /^\/api\/uploads\/[0-9a-f-]+\.bin$/);
  const html = await fetch(`${base}${started.attachments[1].url}`);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('content-type'), 'application/octet-stream');
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
});

test('工作台 API：轮次发送被拒时清理已落盘附件', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'claw-ui-uploads-'));
  const { base } = await startServer(t, { mode: 'slow', port: 8820, dataDir });
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'upload-cleanup' }),
  });
  await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '慢任务' }),
  });
  await waitFor(base, conversation.id, (event) => event.kind === 'turn.started');

  const response = await fetch(`${base}/api/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId: conversation.id,
      text: '第二条',
      attachments: [{ kind: 'file', name: 'orphan.txt', data: Buffer.from('orphan').toString('base64') }],
    }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'CLAW_CONVERSATION_BUSY');
  assert.deepEqual(await readdir(path.join(dataDir, 'uploads')), []);
});

test('工作台 API：记忆可读写，且 newEpisode 强制轮换', async (t) => {
  const { base } = await startServer(t, { port: 8812 });
  const created = await getJson(base, '/api/memories', {
    method: 'POST',
    body: JSON.stringify({ text: '用户喜欢乌龙茶', kind: 'preference', scope: 'user', pinned: true }),
  });
  assert.match(created.memory.id, /^mem-/);

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'memory-probe' }),
  });
  const listed = await getJson(base, `/api/memories?conversationId=${conversation.id}`);
  assert.ok(listed.memories.some((item) => item.id === created.memory.id));
  assert.ok(listed.revision >= 1);

  const first = await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '你好' }),
  });
  await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended' && event.turnId === first.turnId);

  const firstEpisodes = await getJson(base, `/api/conversations/${conversation.id}/episodes`);
  assert.equal(firstEpisodes.episodes.length, 1);
  const firstSession = firstEpisodes.episodes[0].dshSessionId;

  const second = await getJson(base, '/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: conversation.id, text: '换个新工作段', newEpisode: true }),
  });
  await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended' && event.turnId === second.turnId);
  const secondEpisodes = await getJson(base, `/api/conversations/${conversation.id}/episodes`);
  assert.equal(secondEpisodes.episodes.length, 2);
  assert.notEqual(secondEpisodes.episodes[1].dshSessionId, firstSession);
  assert.equal(secondEpisodes.episodes[0].status, 'closed');
  assert.equal(secondEpisodes.episodes[0].closeReason, 'forced');
  assert.equal(secondEpisodes.episodes[1].handoffFrom, secondEpisodes.episodes[0].id);

  const removed = await fetch(`${base}/api/memories/${created.memory.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const after = await getJson(base, `/api/memories?conversationId=${conversation.id}`);
  assert.equal(after.memories.some((item) => item.id === created.memory.id), false);
});

test('记忆管理 API：编辑、归档、恢复、删除撤销与自动整理', async (t) => {
  const { base } = await startServer(t, { port: 8813 });
  const created = await getJson(base, '/api/memories', {
    method: 'POST',
    body: JSON.stringify({ text: '用户喜欢乌龙茶', scope: 'user' }),
  });
  const id = created.memory.id;
  const single = await getJson(base, `/api/memories/${id}`);
  assert.equal(single.memory.text, '用户喜欢乌龙茶');

  const patched = await getJson(base, `/api/memories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ text: '用户喜欢绿茶', pinned: true, importance: 3 }),
  });
  assert.equal(patched.memory.text, '用户喜欢绿茶');
  assert.equal(patched.memory.pinned, true);

  const archived = await getJson(base, `/api/memories/${id}/archive`, { method: 'POST' });
  assert.ok(archived.memory.archivedAt);
  const active = await getJson(base, '/api/memories');
  assert.equal(active.memories.some((item) => item.id === id), false);
  const all = await getJson(base, '/api/memories?includeArchived=1');
  assert.equal(all.memories.some((item) => item.id === id), true);

  await getJson(base, `/api/memories/${id}/restore`, { method: 'POST' });
  assert.equal((await getJson(base, '/api/memories')).memories.some((item) => item.id === id), true);

  await getJson(base, `/api/memories/${id}`, { method: 'DELETE' });
  const journal = await getJson(base, '/api/memories/journal');
  const latest = journal.entries[0];
  assert.equal(latest.reason, 'forget');
  await getJson(base, `/api/memories/journal/${latest.id}/undo`, { method: 'POST' });
  assert.equal((await getJson(base, '/api/memories')).memories.find((item) => item.id === id)?.text, '用户喜欢绿茶');

  await getJson(base, '/api/memories', {
    method: 'POST',
    body: JSON.stringify({ text: '过期记忆', scope: 'user', expiresAt: '2000-01-01T00:00:00.000Z' }),
  });
  const report = await getJson(base, '/api/memories/consolidate', { method: 'POST' });
  assert.ok(report.expired >= 1);
  const afterConsolidate = await getJson(base, '/api/memories?includeArchived=1');
  assert.ok(afterConsolidate.memories.some((item) => item.text === '过期记忆' && item.archivedAt));
});
