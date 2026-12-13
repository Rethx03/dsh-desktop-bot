/**
 * Claw 工作台本地服务：静态页面 + JSON API + SSE 事件流。
 *
 * 环境变量：
 *   CLAW_UI_PORT   端口，默认 8787
 *   CLAW_MOCK=1    使用 mock runtime（UI 开发/自动化测试用，不调模型）
 *   CLAW_PROFILE   profile 名，默认 clawdev
 */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClawCore, ConversationStore, resolveLaunch } from '../src/core/index.js';
import { DEFAULT_SELF_FEEDBACK_PROMPT } from '../src/core/claw-core.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const publicDir = path.join(here, 'public');
const dataDir = process.env.CLAW_UI_DATA ?? path.join(repoRoot, '.app-data');
const settingsPath = path.join(dataDir, 'settings.json');
const port = Number(process.env.CLAW_UI_PORT ?? 8787);
const mockMode = process.env.CLAW_MOCK === '1';

const DEFAULT_SETTINGS = {
  theme: 'light',
  language: 'zh',
  permission: 'ask',
  model: null,
  selfFeedback: { enabled: true, prompt: DEFAULT_SELF_FEEDBACK_PROMPT },
  avatar: { preset: 'classic' },
};

const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));

async function loadSettings() {
  try {
    const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
    return { ...DEFAULT_SETTINGS, ...saved, selfFeedback: { ...DEFAULT_SETTINGS.selfFeedback, ...(saved.selfFeedback ?? {}) } };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

async function saveSettings(settings) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

const settings = await loadSettings();
const store = await new ConversationStore(path.join(dataDir, 'conversations')).init();
const launch = mockMode
  ? {
      command: process.execPath,
      args: [path.join(repoRoot, 'test', 'fixtures', 'mock-runtime.mjs')],
      env: { MOCK_MODE: process.env.CLAW_MOCK_MODE ?? 'normal' },
    }
  : resolveLaunch({ profile: process.env.CLAW_PROFILE ?? 'clawdev' });

const core = await ClawCore.create({ store, launch, selfFeedback: settings.selfFeedback });
await core.start();

// 默认模型：优先 deepseek-account/deepseek-flash，否则取目录第一个。
async function ensureModel() {
  try {
    const providers = await core.listModels();
    const all = providers.flatMap((provider) => provider.models.map((entry) => ({ provider: provider.provider, id: entry.id, name: entry.name })));
    if (settings.model && all.some((entry) => entry.provider === settings.model.provider && entry.id === settings.model.id)) return all;
    const preferred = all.find((entry) => entry.provider === 'deepseek-account' && entry.id === 'deepseek-flash');
    settings.model = preferred ? { provider: preferred.provider, id: preferred.id } : all[0] ? { provider: all[0].provider, id: all[0].id } : null;
    await saveSettings(settings);
    return all;
  } catch {
    return [];
  }
}
const catalog = await ensureModel();

/* ---------------- SSE ---------------- */

const clients = new Set();
core.onEvent('*', (event) => {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(payload);
});

/* ---------------- HTTP ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function statePayload() {
  return {
    version: pkg.version,
    conversations: core.listConversations(),
    settings,
    pendingApprovals: core.pendingApprovals(),
    selfFeedback: core.getSelfFeedback(),
    mock: mockMode,
    workspace: repoRoot,
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (pathname === '/api/state' && req.method === 'GET') return json(res, 200, statePayload());
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (pathname === '/api/models' && req.method === 'GET') {
      const providers = await core.listModels();
      return json(res, 200, { providers });
    }
    if (pathname === '/api/conversations' && req.method === 'GET') {
      return json(res, 200, { conversations: core.listConversations() });
    }
    if (pathname === '/api/conversations' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = await core.createConversation({ title: body.title ?? '新对话', cwd: body.cwd ?? repoRoot });
      return json(res, 201, { conversation });
    }
    const eventsMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/events$/);
    if (eventsMatch && req.method === 'GET') {
      return json(res, 200, { events: await core.events(decodeURIComponent(eventsMatch[1])) });
    }
    if (pathname === '/api/turn' && req.method === 'POST') {
      const body = await readBody(req);
      const conversation = core.getConversation(body.conversationId);
      if (!conversation) return json(res, 404, { error: 'unknown conversation' });
      if (conversation.sessionLost) return json(res, 409, { error: 'session lost' });
      try {
        const turn = core.send(conversation.id, body.text, {
          model: settings.model,
          approvalPolicy: settings.permission,
        });
        return json(res, 202, { turnId: turn.turnId });
      } catch (error) {
        return json(res, 409, { error: error.message, code: error.code });
      }
    }
    if (pathname === '/api/approvals' && req.method === 'POST') {
      const body = await readBody(req);
      const ok = core.answerApproval(body.approvalId, body.decision);
      return json(res, ok ? 200 : 404, { ok });
    }
    if (pathname === '/api/settings' && req.method === 'PUT') {
      const patch = await readBody(req);
      if (patch.theme === 'light' || patch.theme === 'dark') settings.theme = patch.theme;
      if (typeof patch.language === 'string') settings.language = patch.language;
      if (patch.permission === 'ask' || patch.permission === 'never') settings.permission = patch.permission;
      if (patch.model && typeof patch.model.provider === 'string' && typeof patch.model.id === 'string') {
        settings.model = { provider: patch.model.provider, id: patch.model.id };
      }
      if (patch.avatar?.preset) settings.avatar = { preset: String(patch.avatar.preset) };
      if (patch.selfFeedback) {
        const next = core.setSelfFeedback({
          enabled: patch.selfFeedback.enabled,
          prompt: patch.selfFeedback.prompt,
        });
        settings.selfFeedback = next;
      }
      await saveSettings(settings);
      return json(res, 200, { settings });
    }

    if (pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

    // 静态文件
    let file;
    try {
      file = pathname === '/' ? path.join(publicDir, 'index.html') : path.join(publicDir, decodeURIComponent(pathname));
    } catch {
      return json(res, 400, { error: 'bad path' });
    }
    if (!file.startsWith(publicDir) || !existsSync(file)) return json(res, 404, { error: 'not found' });
    const content = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(content);
  } catch (error) {
    json(res, 500, { error: error.message });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Claw 工作台: http://127.0.0.1:${port}${mockMode ? '  (mock runtime)' : ''}`);
  console.log(`model: ${settings.model ? `${settings.model.provider}/${settings.model.id}` : '(none)'}  权限: ${settings.permission}`);
  if (!mockMode && catalog.length === 0) console.warn('模型目录为空，检查 DSH 登录态');
});
