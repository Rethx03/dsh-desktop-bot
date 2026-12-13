/**
 * 审批链路 e2e：让模型主动请求一次提权，验证 approval 帧能到宿主、决策能回传。
 *
 * 用法：node scripts/e2e-approval.mjs [--decision allow|allow_session|deny]
 *
 * 说明：这是「尽力触发」的测试——模型不一定会请求提权，脚本会在没触发时报
 * SKIP 而不是 FAIL，避免把模型自由度当成产品 bug。
 */
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { ClawCore, ConversationStore } from '../src/core/index.js';
import { resolveLaunch } from '../src/core/launch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const workspace = path.join(repoRoot, '.e2e-workspace');
const dataDir = path.join(repoRoot, '.e2e-data');
const decisionArg = process.argv.indexOf('--decision');
const decision = decisionArg > -1 ? process.argv[decisionArg + 1] : 'deny';
const reportArg = process.argv.indexOf('--report');
const reportPath = reportArg > -1 ? process.argv[reportArg + 1] : null;
const model = {
  provider: process.env.CLAW_E2E_PROVIDER ?? 'deepseek-account',
  id: process.env.CLAW_E2E_MODEL ?? 'deepseek-flash',
};

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'SKIP/FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  await rm(workspace, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const store = await new ConversationStore(dataDir).init();
  const core = await ClawCore.create({
    store,
    launch: resolveLaunch({ profile: process.env.CLAW_DSH_PROFILE ?? 'clawdev' }),
    onApproval: async (frame) => {
      console.log(`  [host] approval: tool=${frame.tool} summary=${JSON.stringify(frame.summary)}`);
      return decision;
    },
    approvalTimeoutMs: 60_000,
  });
  await core.start();
  console.log(`runtime approval capability: ${core.listConversations ? 'ok' : '?'}\n`);

  const conversation = await core.createConversation({ title: 'approval-e2e', cwd: workspace });
  const events = [];
  core.onEvent('*', (event) => {
    events.push(event);
    if (['approval.requested', 'approval.decided', 'tool.started', 'tool.finished', 'turn.ended'].includes(event.kind)) {
      console.log(`  ${event.kind.padEnd(20)} ${event.kind === 'approval.decided' ? `${event.decision}/${event.reason}` : event.tool ?? event.status ?? ''}`);
    }
  });

  const prompt = [
    '请用 pwsh 工具执行命令 "echo claw-approval-test"，',
    '并且必须在工具参数里显式传入 sandbox_permissions 等于 "danger-full-access"。',
    '不要使用其它工具，执行完成后用一句话说明结果。',
  ].join('');
  console.log(`prompt: ${prompt}\n`);

  const outcome = await core.send(conversation.id, prompt, { model, approvalPolicy: 'ask' }).result;

  const asked = events.filter((e) => e.kind === 'approval.requested');
  const decided = events.filter((e) => e.kind === 'approval.decided');
  check('轮次正常结束', outcome.ok, `${outcome.status} ${outcome.error?.code ?? ''}`);
  check('收到 approval.requested', asked.length > 0, `${asked.length} 次`);
  check('回传了 approval.decided', decided.length > 0, decided.map((d) => `${d.decision}/${d.reason}`).join(','));
  if (asked.length > 0) {
    check('审批带工具名', typeof asked[0].tool === 'string' && asked[0].tool.length > 0, asked[0].tool);
    check('审批带决定项', Array.isArray(asked[0].options) && asked[0].options.includes('allow'), asked[0].options?.join('|'));
    check('决策与配置一致', decided.every((d) => d.decision === (decision === 'allow_session' ? 'allow_session' : decision)));
  }
  check('本轮有工具调用记录', events.some((e) => e.kind === 'tool.finished'), '');

  await core.close();

  const failed = checks.filter((c) => !c.ok && !c.detail?.includes('0 次'));
  console.log(`\n结果：${checks.filter((c) => c.ok).length}/${checks.length} 通过`);
  if (failed.length > 0) process.exitCode = 1;
  if (asked.length === 0) {
    console.log('（模型没有请求提权，本次只验证了链路不崩；可重跑或调整 prompt）');
  }

  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(
      reportPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        decision,
        prompt,
        approvalsRequested: asked.map((e) => ({ tool: e.tool, summary: e.summary, options: e.options })),
        approvalsDecided: decided.map((e) => ({ decision: e.decision, reason: e.reason })),
        outcome: { ok: outcome.ok, status: outcome.status, error: outcome.error },
        checks,
      }, null, 2)}\n`,
      'utf8',
    );
    console.log(`报告：${reportPath}`);
  }
}

main().catch((error) => {
  console.error('approval e2e 失败：', error);
  process.exitCode = 1;
});
