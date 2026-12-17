import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startServer } from '../../app/server.mjs';

async function options(mockMode) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claw-shutdown-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir);
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspace: path.join(root, 'workspace') }));
  return { dataDir, mockMode, mock: true, port: 0, log: false };
}

async function json(url, route, body) {
  const response = await fetch(url + route, body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  assert.ok(response.ok, `${route} returned ${response.status}`);
  return response.json();
}

async function until(check) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail('未观察到预期状态');
}

test('服务关闭有界停止同时运行且忽略取消和 shutdown 的主 Bot 与子 Bot', { timeout: 11_000 }, async (t) => {
  const config = await options('sub_bots_shutdown');
  const server = await startServer(config);
  t.after(() => server.close());
  const { conversation } = await json(server.url, '/api/conversations', {});
  await json(server.url, '/api/turn', { conversationId: conversation.id, text: '开始' });
  const bot = await until(async () => (await json(server.url, '/api/sub-bots')).bots[0]);
  await until(async () => (await json(server.url, `/api/sub-bots/${bot.id}/events`)).events.some((event) => event.kind === 'assistant.delta'));
  const started = Date.now();
  const closing = server.close();
  assert.equal(server.close(), closing);
  await closing;
  assert.ok(Date.now() - started < 7000);
  const primary = await server.core.events(conversation.id);
  assert.equal(primary.findLast((event) => event.kind === 'turn.ended').status, 'cancelled');
  const ledger = JSON.parse(await readFile(path.join(config.dataDir, 'sub-bots', 'index.json'), 'utf8'));
  assert.equal(ledger.tasks[0].status, 'cancelled');
  assert.equal(ledger.tasks[0].error, null);
  const childFile = path.join(config.dataDir, 'sub-bots', bot.id, 'events', `${ledger.bots[0].conversationId}.jsonl`);
  assert.match(await readFile(childFile, 'utf8'), /"kind":"turn.ended".*"status":"cancelled"/);
});

test('宿主被强制终止后，重启补写未结束轮次，让会话可继续输入', { timeout: 15_000 }, async (t) => {
  const config = await options('slow');
  const script = 'import {startServer} from "./app/server.mjs"; const server = await startServer(JSON.parse(process.argv[1])); console.log(server.url);';
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(config)], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  const [url] = await once(lines, 'line');
  const { conversation } = await json(url, '/api/conversations', {});
  const { turnId } = await json(url, '/api/turn', { conversationId: conversation.id, text: '开始后立即崩溃' });
  const route = `/api/conversations/${conversation.id}/events`;
  await until(async () => (await json(url, route)).events.some((event) => event.kind === 'session.bound'));
  child.kill('SIGKILL');
  await exited;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const restored = await startServer({ ...config, mockMode: 'normal' });
    try {
      const { events } = await json(restored.url, route);
      const endings = events.filter((event) => event.kind === 'turn.ended' && event.turnId === turnId);
      assert.equal(endings.length, 1);
      assert.equal(endings[0].error.code, 'CLAW_HOST_INTERRUPTED');
      if (attempt === 0) {
        assert.equal(restored.core.getConversation(conversation.id).state, 'failed');
        const next = await restored.core.send(conversation.id, '重启后继续').result;
        assert.equal(next.ok, true);
        assert.equal(next.sessionId, endings[0].sessionId);
      }
    } finally {
      await restored.close();
    }
  }
});

test('子 Bot 待审批可从主工作台发现并响应，处理后清除提示', async (t) => {
  const server = await startServer(await options('sub_bots_approval'));
  t.after(() => server.close());
  const { conversation } = await json(server.url, '/api/conversations', {});
  await json(server.url, '/api/turn', { conversationId: conversation.id, text: '委派' });
  const state = await until(async () => {
    const snapshot = await json(server.url, '/api/sub-bots');
    return snapshot.approvals.length ? snapshot : null;
  });
  const [bot] = state.bots;
  assert.equal(bot.status, 'approval');
  assert.equal(state.approvals[0].parentId, conversation.id);
  assert.equal(state.approvals[0].botId, bot.id);
  await json(server.url, '/api/approvals', { approvalId: state.approvals[0].approvalId, decision: 'allow' });
  await until(async () => (await json(server.url, '/api/sub-bots')).approvals.length === 0);
  await until(async () => (await json(server.url, `/api/sub-bots/${bot.id}/events`)).events.some((event) => event.kind === 'turn.ended' && event.ok));
});
