/**
 * 造一份 UI 演示数据：建会话、发一轮、等结束，然后关掉服务。
 *
 * 用法：node scripts/seed-ui-demo.mjs [--data <dir>] [--mock]
 * 之后用同一 dataDir 启动 app/server.mjs 或 electron/main.cjs 即可看到内容。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../app/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const dataArg = process.argv.indexOf('--data');
const dataDir = dataArg > -1 ? path.resolve(process.argv[dataArg + 1]) : path.join(repoRoot, '.tmp', 'ui-demo-data');
const mock = process.argv.includes('--mock') || process.env.CLAW_MOCK === '1';

const server = await startServer({ port: 0, mock, dataDir, log: false });
const core = server.core;

// 演示用：遇到问答卡自动选第一个选项，避免 seed 卡住。
core.onEvent('*', (event) => {
  if (event.kind !== 'question.asked') return;
  const question = event.questions?.[0];
  const picked = question?.options?.[0];
  if (!picked) return;
  setTimeout(() => {
    core.answerQuestion(event.askId, [{ id: question.id, selected: [picked] }]);
  }, 400);
});

const workspace = server.settings().workspace;
const conversation = await core.createConversation({ title: '整理今天的日程', cwd: workspace });
const turn = core.send(conversation.id, '帮我把今天的安排整理成三条，每条不超过 12 个字。');
const outcome = await turn.result;

console.log(`dataDir : ${dataDir}`);
console.log(`conv    : ${conversation.id}`);
console.log(`turn    : ${outcome.status} ${outcome.ok ? 'ok' : outcome.error?.code}`);
await server.close();
