/**
 * 真实链路 e2e：Claw 核心 → 热进程 runtime → DSH 内核 → 工具。
 *
 * 一轮新会话 + 一轮续接，全程使用仓库内 .e2e-workspace 安全目录。
 * 用法：node scripts/e2e-real-runtime.mjs [--report <path>]
 */
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuntimeClient } from '../src/core/client.js';
import { resolveLaunch } from '../src/core/launch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const workspace = path.join(repoRoot, '.e2e-workspace');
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

function printEvent(event, t0) {
  const at = String(Date.now() - t0).padStart(5);
  const detail =
    event.kind === 'assistant.delta'
      ? JSON.stringify(event.text)
      : event.kind === 'tool.started'
        ? `${event.tool} ${String(event.input).slice(0, 60)}`
        : event.kind === 'tool.finished'
          ? `${event.isError ? 'error' : 'ok'} ${event.output.slice(0, 60)}`
          : event.kind === 'turn.ended'
            ? `${event.status} ${event.stopReason ?? ''}`
            : '';
  console.log(`  ${at}ms  ${event.kind.padEnd(18)} ${detail}`);
}

async function main() {
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });

  const launch = resolveLaunch({ profile: process.env.CLAW_DSH_PROFILE ?? 'clawdev' });
  console.log(`runtime : ${launch.args.slice(0, 2).join(' ')} --profile ${launch.args.at(-1)}`);
  console.log(`workspace: ${workspace}\n`);

  const started = Date.now();
  const client = new RuntimeClient({
    ...launch,
    cwd: workspace,
    handshakeTimeoutMs: 30_000,
    onStderr: (line) => console.log(`  · ${line}`),
  });

  const bootStart = Date.now();
  const ready = await client.start();
  const bootMs = Date.now() - bootStart;
  console.log(`ready after ${bootMs}ms · capabilities=${JSON.stringify(ready.capabilities)}\n`);

  const sessionId = `claw-e2e-${Date.now().toString(36)}`;
  const turns = [];

  // 第 1 轮：新会话 + 真实工具调用
  let t0 = Date.now();
  const turn1 = client.execute({
    sessionId,
    prompt: '请在工作目录创建文件 e2e-notes.md，内容只有一行：# Claw E2E。请直接使用写文件能力，不要用命令行。完成后用一句话确认。',
    cwd: workspace,
    model,
    turnTimeoutMs: 180_000,
  });
  client.onEvent((event) => {
    if (event.requestId === turn1.requestId) printEvent(event, t0);
  });
  const result1 = await turn1.result;
  turns.push({ turn: 1, ms: Date.now() - t0, ...summarize(result1) });
  check('第 1 轮完成', result1.ok, `${result1.error?.code ?? result1.status} ${result1.error?.message ?? ''}`);
  check('第 1 轮返回同一 session', result1.sessionId === sessionId, result1.sessionId ?? 'null');
  check('第 1 轮有工具调用', result1.events.some((e) => e.kind === 'tool.started'));

  const files = await readdir(workspace);
  check('工作目录出现产物', files.length > 0, files.join(','));

  // 第 2 轮：同一进程内续接（热进程的核心证据）
  t0 = Date.now();
  const turn2 = client.execute({
    sessionId,
    prompt: '上一轮你创建的文件叫什么名字？只回答文件名。',
    cwd: workspace,
    model,
    turnTimeoutMs: 120_000,
  });
  client.onEvent((event) => {
    if (event.requestId === turn2.requestId) printEvent(event, t0);
  });
  const result2 = await turn2.result;
  const turn2Ms = Date.now() - t0;
  turns.push({ turn: 2, ms: turn2Ms, ...summarize(result2) });
  check('第 2 轮完成', result2.ok, `${result2.error?.code ?? result2.status} ${result2.error?.message ?? ''}`);
  check('第 2 轮仍是同一 session', result2.sessionId === sessionId, result2.sessionId ?? 'null');
  check('第 2 轮记得上一轮文件名', /e2e-notes\.md/.test(result2.text), result2.text.slice(0, 60));
  check('第 2 轮明显快于第 1 轮（热进程复用）', turn2Ms < turns[0].ms / 2, `${turn2Ms}ms vs ${turns[0].ms}ms`);

  await client.close();

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过，总耗时 ${Date.now() - started}ms`);

  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(
      reportPath,
      `${JSON.stringify({ at: new Date().toISOString(), bootMs, workspace, sessionId, turns, checks }, null, 2)}\n`,
      'utf8',
    );
    console.log(`报告：${reportPath}`);
  }

  if (failed.length > 0) {
    for (const item of failed) console.log(`  FAILED: ${item.name} ${item.detail}`);
    process.exitCode = 1;
  }
}

function summarize(result) {
  return {
    ok: result.ok,
    status: result.status,
    sessionId: result.sessionId,
    text: result.text.slice(0, 200),
    stopReason: result.stopReason,
    error: result.error,
    eventKinds: [...new Set(result.events.map((e) => e.kind))],
  };
}

main().catch((error) => {
  console.error('e2e 失败：', error);
  process.exitCode = 1;
});
