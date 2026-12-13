/**
 * Claw 核心 e2e：完全走 UI 会用的那套 API（ClawCore），跑两轮真实对话。
 *
 * 用法：node scripts/e2e-core.mjs [--report <path>]
 */
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClawCore, ConversationStore } from '../src/core/index.js';
import { resolveLaunch } from '../src/core/launch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const workspace = path.join(repoRoot, '.e2e-workspace');
const dataDir = path.join(repoRoot, '.e2e-data');
const reportArg = process.argv.indexOf('--report');
const reportPath = reportArg > -1 ? process.argv[reportArg + 1] : null;
const model = {
  provider: process.env.CLAW_E2E_PROVIDER ?? 'deepseek-account',
  id: process.env.CLAW_E2E_MODEL ?? 'deepseek-flash',
};

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  await rm(workspace, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const launch = resolveLaunch({ profile: process.env.CLAW_DSH_PROFILE ?? 'clawdev' });
  const store = await new ConversationStore(dataDir).init();
  const core = await ClawCore.create({ store, launch });
  const bootStart = Date.now();
  await core.start();
  const bootMs = Date.now() - bootStart;
  console.log(`ready in ${bootMs}ms\n`);

  const providers = await core.listModels();
  const catalog = providers.flatMap((provider) => provider.models.map((entry) => ({ provider: provider.provider, ...entry })));
  console.log(`models: ${catalog.map((entry) => `${entry.provider}/${entry.id}`).join(', ') || '(none)'}\n`);
  check('模型目录可读', catalog.length > 0, `${providers.length} 个 provider`);
  check('目录包含本次使用的模型', catalog.some((entry) => entry.provider === model.provider && entry.id === model.id), `${model.provider}/${model.id}`);

  const conversation = await core.createConversation({ title: 'e2e', cwd: workspace });
  const events = [];
  core.onEvent('*', (event) => {
    events.push(event);
    if (['turn.started', 'assistant.delta', 'tool.started', 'tool.finished', 'turn.ended', 'session.lost', 'approval.decided'].includes(event.kind)) {
      const detail =
        event.kind === 'assistant.delta'
          ? JSON.stringify(event.text).slice(0, 40)
          : event.kind === 'tool.started'
            ? event.tool
            : event.kind === 'turn.ended'
              ? `${event.status} ${event.ok}`
              : '';
      console.log(`  ${event.kind.padEnd(18)} ${detail}`);
    }
  });

  const t1 = Date.now();
  const first = await core.send(conversation.id, '请在工作目录创建文件 core-notes.md，内容只有一行：# Claw Core。请直接使用写文件能力，不要用命令行。完成后用一句话确认。', { model }).result;
  const turn1Ms = Date.now() - t1;
  check('第 1 轮完成', first.ok, `${first.status} ${first.error?.code ?? ''}`);
  check('session 由 Claw 生成', /^claw-[0-9a-f-]{36}$/.test(first.sessionId ?? ''), first.sessionId ?? 'null');

  const afterFirst = core.getConversation(conversation.id);
  check('第 1 轮后会话 idle 且 turnCount=1', afterFirst.state === 'idle' && afterFirst.turnCount === 1, `${afterFirst.state}/${afterFirst.turnCount}`);
  check('有工具调用事件', events.some((e) => e.kind === 'tool.started'));

  const files = await readdir(workspace);
  check('工作目录出现产物', files.includes('core-notes.md'), files.join(','));

  const t2 = Date.now();
  const second = await core.send(conversation.id, '上一轮你创建的文件叫什么名字？只回答文件名。', { model }).result;
  const turn2Ms = Date.now() - t2;
  check('第 2 轮完成', second.ok, `${second.status} ${second.error?.code ?? ''}`);
  check('两轮同一 session', second.sessionId === first.sessionId, `${first.sessionId} / ${second.sessionId}`);
  check('记得上一轮文件名', /core-notes\.md/.test(second.text), second.text.slice(0, 40));
  check('第 2 轮更快（热进程）', turn2Ms < turn1Ms, `${turn2Ms}ms vs ${turn1Ms}ms`);

  const afterSecond = core.getConversation(conversation.id);
  check('第 2 轮后 turnCount=2', afterSecond.turnCount === 2, String(afterSecond.turnCount));

  // 冷恢复：杀掉 runtime 进程再重开，必须 resume 同一会话（而不是新开）
  await core.restart();
  const t3 = Date.now();
  const third = await core.send(conversation.id, '请再说一次上一轮创建的文件名，只回答文件名。', { model }).result;
  const turn3Ms = Date.now() - t3;
  check('重启后仍能完成', third.ok, `${third.status} ${third.error?.code ?? ''}`);
  check('重启后 resume 同一 session', third.sessionId === first.sessionId, `${third.sessionId}`);
  check('重启后记忆仍在', /core-notes\.md/.test(third.text), third.text.slice(0, 40));

  const transcript = await core.transcript(conversation.id);
  check('事件回放得到 3 轮', transcript.turns.length === 3, `${transcript.turns.length} 轮`);
  check('回放里工具记录完整', transcript.turns[0].tools.length > 0 && transcript.turns[0].tools[0].status === 'ok');

  const persisted = await store.readEvents(conversation.id);
  const kinds = new Set(persisted.map((e) => e.kind));
  check('事件已落盘', kinds.has('turn.started') && kinds.has('turn.ended') && kinds.has('assistant.delta'), `${persisted.length} 条`);

  check('会话列表可读', core.listConversations().length === 1);

  await core.close();

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`);

  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(
      reportPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        bootMs,
        turn1Ms,
        turn2Ms,
        turn3Ms,
        transcriptTurns: transcript.turns.length,
        conversation: core.getConversation(conversation.id),
        persistedEvents: persisted.length,
        checks,
      }, null, 2)}\n`,
      'utf8',
    );
    console.log(`报告：${reportPath}`);
  }

  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error('core e2e 失败：', error);
  process.exitCode = 1;
});
