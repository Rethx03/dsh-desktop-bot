/**
 * Claw 本地服务：静态页面 + JSON API + SSE。
 *
 * 两种用法：
 *   1. CLI：node app/server.mjs（默认 8787，供浏览器调试）
 *   2. 嵌入：import { startServer } from './server.mjs'（Electron 主进程用 port:0）
 *
 * 选项：
 *   port      0 表示随机端口
 *   mock      true 时用 mock runtime（不调模型）
 *   mockMode  mock runtime 的行为（normal/approval/slow/crash…）
 *   dataDir   设置与事件存储目录
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ClawCore, ConversationStore, resolveLaunch } from '../src/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const publicDir = path.join(here, 'public');

const DEFAULT_SETTINGS = {
  theme: 'dark',
  language: 'zh',
  permission: 'ask',
  model: null,
  selfFeedback: { enabled: true },
  avatar: { preset: 'classic' },
  // agent 的工作目录和源码仓库分开：默认放用户目录，可在设置里改。
  workspace: path.join(os.homedir(), 'ClawWorkspace'),
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/** 用户附件的落盘扩展名与回读 Content-Type。 */
const UPLOAD_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};

const MEDIA_TYPE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'text/csv': '.csv',
};

function uploadExtension(item) {
  const named = path.extname(String(item.name ?? '')).toLowerCase();
  if (UPLOAD_MIME[named]) return named;
  return MEDIA_TYPE_EXT[item.mediaType] ?? '.bin';
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {{port?:number, mock?:boolean, mockMode?:string, dataDir?:string, profile?:string, log?:boolean}} options
 */
export async function startServer(options = {}) {
  const port = options.port ?? Number(process.env.CLAW_UI_PORT ?? 8787);
  const mockMode = options.mock ?? process.env.CLAW_MOCK === '1';
  const mockBehavior = options.mockMode ?? process.env.CLAW_MOCK_MODE ?? 'normal';
  const log = options.log ?? true;
  const dataDir = options.dataDir ?? process.env.CLAW_UI_DATA ?? path.join(repoRoot, '.app-data');
  const settingsPath = path.join(dataDir, 'settings.json');

  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));

  async function loadSettings() {
    try {
      const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
      return { ...DEFAULT_SETTINGS, ...saved, selfFeedback: { ...DEFAULT_SETTINGS.selfFeedback, ...(saved.selfFeedback ?? {}) } };
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  async function saveSettings() {
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  }

  const settings = await loadSettings();
  if (typeof settings.workspace !== 'string' || settings.workspace.trim() === '') {
    settings.workspace = DEFAULT_SETTINGS.workspace;
  }
  await mkdir(settings.workspace, { recursive: true });
  const uploadsDir = path.join(dataDir, 'uploads');
  await mkdir(uploadsDir, { recursive: true });
  const store = await new ConversationStore(path.join(dataDir, 'conversations')).init();
  const launch = mockMode
    ? {
        command: process.execPath,
        args: [path.join(repoRoot, 'test', 'fixtures', 'mock-runtime.mjs')],
        env: { MOCK_MODE: mockBehavior },
      }
    : resolveLaunch({ profile: options.profile ?? process.env.CLAW_PROFILE ?? 'clawdev' });

  const core = await ClawCore.create({ store, launch, selfFeedback: settings.selfFeedback });
  await core.start();

  // 默认模型：优先 deepseek-account/deepseek-flash，否则取目录第一个。
  async function ensureModel() {
    try {
      const providers = await core.listModels();
      const all = providers.flatMap((provider) =>
        provider.models.map((entry) => ({ provider: provider.provider, id: entry.id, name: entry.name })),
      );
      if (settings.model && all.some((entry) => entry.provider === settings.model.provider && entry.id === settings.model.id)) return all;
      const preferred = all.find((entry) => entry.provider === 'deepseek-account' && entry.id === 'deepseek-flash');
      settings.model = preferred
        ? { provider: preferred.provider, id: preferred.id }
        : all[0]
          ? { provider: all[0].provider, id: all[0].id }
          : null;
      await saveSettings();
      return all;
    } catch {
      return [];
    }
  }
  const catalog = await ensureModel();

  const clients = new Set();
  core.onEvent('*', (event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(payload);
  });

  function statePayload() {
    return {
      version: pkg.version,
      conversations: core.listConversations(),
      settings,
      pendingApprovals: core.pendingApprovals(),
      pendingQuestions: core.pendingQuestions(),
      selfFeedback: core.getSelfFeedback(),
      mock: mockMode,
    workspace: settings.workspace,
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
        return json(res, 200, { providers: await core.listModels() });
      }
      if (pathname === '/api/conversations' && req.method === 'GET') {
        return json(res, 200, { conversations: core.listConversations() });
      }
      if (pathname === '/api/conversations' && req.method === 'POST') {
        const body = await readBody(req);
        const conversation = await core.createConversation({ title: body.title ?? '新对话', cwd: body.cwd ?? settings.workspace });
        return json(res, 201, { conversation });
      }
      const eventsMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/events$/);
      if (eventsMatch && req.method === 'GET') {
        return json(res, 200, { events: await core.events(decodeURIComponent(eventsMatch[1])) });
      }
      // 用户附件：落盘后回读，供消息区展示（图片预览 / 文件下载）
      const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (uploadMatch && req.method === 'GET') {
        const name = path.basename(decodeURIComponent(uploadMatch[1]));
        try {
          const data = await readFile(path.join(uploadsDir, name));
          res.writeHead(200, {
            'content-type': UPLOAD_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
            'cache-control': 'private, max-age=31536000, immutable',
          });
          res.end(data);
        } catch {
          return json(res, 404, { error: 'attachment not found' });
        }
        return;
      }
      if (pathname === '/api/turn' && req.method === 'POST') {
        const body = await readBody(req);
        const conversation = core.getConversation(body.conversationId);
        if (!conversation) return json(res, 404, { error: 'unknown conversation' });
        if (conversation.sessionLost) return json(res, 409, { error: 'session lost' });
        if (isInside(repoRoot, conversation.cwd)) {
          return json(res, 409, { error: '这个会话的工作区在源码仓库里，已停用；请在新工作区开一个新对话' });
        }
        const attachments = Array.isArray(body.attachments) ? body.attachments : null;
        if (attachments) {
          if (attachments.length > 8) return json(res, 413, { error: '一条消息最多 8 个附件' });
          let total = 0;
          for (const item of attachments) {
            if (item?.kind !== 'image' && item?.kind !== 'file') return json(res, 400, { error: '附件类型不对' });
            if (typeof item.data !== 'string' || item.data === '') return json(res, 400, { error: '附件缺少内容' });
            total += Buffer.byteLength(item.data, 'base64');
          }
          if (total > 20 * 1024 * 1024) return json(res, 413, { error: '附件总大小超过 20MB' });
        }
        const storedAttachments = [];
        for (const item of attachments ?? []) {
          const bytes = Buffer.from(item.data, 'base64');
          const file = `${randomUUID()}${uploadExtension(item)}`;
          await writeFile(path.join(uploadsDir, file), bytes);
          storedAttachments.push({ ...item, url: `/api/uploads/${file}`, size: bytes.length });
        }
        try {
          const turn = core.send(conversation.id, body.text, {
            model: settings.model,
            approvalPolicy: settings.permission,
            attachments: storedAttachments.length > 0 ? storedAttachments : null,
          });
          return json(res, 202, { turnId: turn.turnId });
        } catch (error) {
          return json(res, 409, { error: error.message, code: error.code });
        }
      }
      if (pathname === '/api/cancel' && req.method === 'POST') {
        // 停止当前轮次：没有在跑的轮次时返回 ok:false，UI 据此收起运行态。
        const body = await readBody(req);
        return json(res, 200, { ok: core.cancel(body.conversationId) });
      }
      if (pathname === '/api/approvals' && req.method === 'POST') {
        const body = await readBody(req);
        const ok = core.answerApproval(body.approvalId, body.decision);
        return json(res, ok ? 200 : 404, { ok });
      }
      if (pathname === '/api/questions' && req.method === 'POST') {
        const body = await readBody(req);
        const ok = core.answerQuestion(body.askId, body.answers);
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
        if (typeof patch.workspace === 'string' && path.isAbsolute(patch.workspace)) {
          const next = path.resolve(patch.workspace);
          if (isInside(repoRoot, next)) {
            return json(res, 400, { error: '工作区不能放在源码仓库里' });
          }
          settings.workspace = next;
          await mkdir(settings.workspace, { recursive: true });
        }
        if (patch.selfFeedback) {
          settings.selfFeedback = core.setSelfFeedback({
            enabled: patch.selfFeedback.enabled,
            prompt: patch.selfFeedback.prompt,
          });
        }
        await saveSettings();
        return json(res, 200, { settings });
      }

      if (pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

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

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  if (log) {
    console.log(`Claw 工作台: ${url}${mockMode ? '  (mock runtime)' : ''}`);
    console.log(`model: ${settings.model ? `${settings.model.provider}/${settings.model.id}` : '(none)'}  权限: ${settings.permission}`);
    if (!mockMode && catalog.length === 0) console.warn('模型目录为空，检查 DSH 登录态');
  }

  return {
    url,
    port: actualPort,
    core,
    settings: () => statePayload(),
    async close() {
      for (const res of clients) res.end();
      clients.clear();
      await new Promise((resolve) => server.close(resolve));
      await core.close();
    },
  };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  startServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
