import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const serverPath = path.join(repoRoot, 'app', 'server.mjs');

async function startServer(t, { mode = 'normal', port, dataDir: fixedDataDir = null }) {
  const dataDir = fixedDataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'claw-ui-')));
  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLAW_MOCK: '1',
      CLAW_MOCK_MODE: mode,
      CLAW_UI_PORT: String(port),
      CLAW_UI_DATA: dataDir,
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

test('工作台 API：建会话 → 发消息 → 事件落盘（含自发反馈）', async (t) => {
  const { base } = await startServer(t, { port: 8801 });

  const state = await getJson(base, '/api/state');
  assert.equal(state.mock, true);
  assert.ok(state.settings.selfFeedback.enabled, '自发反馈默认开启');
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
  assert.equal(updated.settings.selfFeedback.enabled, false);

  const state = await getJson(base, '/api/state');
  assert.equal(state.selfFeedback.enabled, false, '核心已同步自发反馈开关');
  assert.equal(state.settings.permission, 'never');
});

test('工作台静态页面可加载', async (t) => {
  const { base } = await startServer(t, { port: 8804 });
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Claw<\/title>/);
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
    body: JSON.stringify({ theme: 'dark', permission: 'never', selfFeedback: { enabled: false } }),
  });
  await new Promise((resolve) => {
    first.child.once('close', resolve);
    first.child.kill();
  });

  const second = await startServer(t, { port: 8805, dataDir });
  const state = await getJson(second.base, '/api/state');
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.permission, 'never');
  assert.equal(state.selfFeedback.enabled, false);
});

test('关闭自发反馈后，新一轮不再带 after_turn', async (t) => {
  const { base } = await startServer(t, { port: 8806 });
  await getJson(base, '/api/settings', { method: 'PUT', body: JSON.stringify({ selfFeedback: { enabled: false } }) });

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
  assert.equal(ended.afterTurn ?? null, null);
  assert.equal(events.filter((event) => event.afterTurn === true).length, 0);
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

test('附件：校验类型与数量，正常附件进入 turn.started', async (t) => {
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
    text: '看看这个',
    attachments: [{ kind: 'file', name: 'notes.md', mediaType: 'text/markdown', data: Buffer.from('hi').toString('base64') }],
  });
  assert.equal(accepted.status, 202);

  const events = await waitFor(base, conversation.id, (event) => event.kind === 'turn.ended');
  const started = events.find((event) => event.kind === 'turn.started');
  assert.equal(started.attachments[0].kind, 'file');
  assert.equal(started.attachments[0].name, 'notes.md');
  assert.equal(started.attachments[0].size, 2);
  assert.match(started.attachments[0].url, /^\/api\/uploads\/[0-9a-f-]+\.md$/);

  // 附件真实落盘，并且能按 URL 回读（消息区图片预览就走这条）
  const stored = await fetch(`${base}${started.attachments[0].url}`);
  assert.equal(stored.status, 200);
  assert.equal(stored.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(Buffer.from(await stored.arrayBuffer()).toString('utf8'), 'hi');
});
