/**
 * DSH Desktop Bot 本地服务：静态页面 + JSON API + SSE。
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
 *   onSettingsChanged  设置保存后的回调（Electron 壳用它即时切换桌宠/托盘/快捷键）
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_NAME,
  ClawCore,
  ClawMemoryStore,
  ConversationStore,
  MODEL_SYNC_SOURCE_PROFILE,
  ModelSyncError,
  chooseProfileName,
  defaultDataDir,
  defaultWorkspace,
  detectDshInstallations,
  flattenModelProviders,
  inspectDshInstall,
  inspectDshProfile,
  installDshBotProfile,
  isReservedProfileName,
  mergeModelProviderPatches,
  normalizePetEyes,
  normalizeModelSelection,
  profileDirPath,
  readDshProfiles,
  resolveLaunch,
  writeProfileAndReload,
} from '../src/core/index.js';
import { backupCorruptFile, writeFileAtomic } from '../src/core/fs-utils.js';
import { SubBots } from '../src/core/sub-bots.js';
import { cleanupOrphanUploads } from '../src/core/upload-cleanup.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const publicDir = path.join(here, 'public');
const repoRuntimeDir = path.join(repoRoot, 'runtime');

const DEFAULT_SETTINGS = {
  theme: 'dark',
  language: 'zh',
  permission: 'ask',
  model: null,
  selfFeedback: { enabled: true },
  petMode: { enabled: true },
  avatar: { shape: 'blob', color: 'blue', eyes: { mode: 'fill', color: '#ffffff' } },
  // agent 的工作目录和源码仓库分开：默认放用户目录，初始化时可改。
  workspace: defaultWorkspace(),
  dsh: { installRoot: '', profile: '' },
  setup: { completedAt: null },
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
  return relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function sendDelivery(req, res, source, eventId, index) {
  const event = source?.events.find((item) => item.eventId === eventId && item.kind === 'dsh.card' && item.card.kind === 'delivery');
  const file = event?.card.files[index];
  if (!file) return json(res, 404, { error: '交付文件不存在' });
  let handle;
  try {
    const root = await realpath(source.cwd);
    const target = await realpath(path.resolve(event.card.cwd, file.path));
    if (!isInside(root, target)) return json(res, 403, { error: '交付文件必须在会话工作区内' });
    if (!(await stat(target)).isFile()) return json(res, 404, { error: '交付文件不存在' });
    handle = await open(target, 'r');
    const info = await handle.stat();
    if (!info.isFile()) return json(res, 404, { error: '交付文件不存在' });
    const name = encodeURIComponent(path.basename(target)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${name}`,
      'content-length': info.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } catch {
    if (!res.headersSent) return json(res, 404, { error: '交付文件已移动或无法读取' });
    res.destroy();
  } finally {
    await handle?.close();
  }
}

/** 本地服务只接受回环 Host；浏览器带 Origin 时还必须同源。 */
function isTrustedLocalRequest(req, port) {
  let host;
  try {
    host = new URL(`http://${req.headers.host ?? ''}`);
  } catch {
    return false;
  }
  if (host.username || host.password || host.pathname !== '/' || host.search || host.hash) return false;
  if (host.hostname !== '127.0.0.1' && host.hostname !== 'localhost') return false;
  if (Number(host.port || 80) !== port) return false;

  const origin = req.headers.origin;
  if (!origin) return true;
  let source;
  try {
    source = new URL(origin);
  } catch {
    return false;
  }
  return source.protocol === 'http:'
    && (source.hostname === '127.0.0.1' || source.hostname === 'localhost')
    && Number(source.port || 80) === port;
}

/** 工作区可以是绝对路径或 ~/...；不允许落在源码仓库里。 */
function normalizeWorkspaceInput(input, { repoRoot: root = null, fallback = '' } = {}) {
  let raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) raw = fallback;
  if (!raw) return { error: '请填写工作区目录' };
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) raw = path.join(os.homedir(), raw.slice(1));
  if (!path.isAbsolute(raw)) return { error: '工作区需要是绝对路径' };
  const resolved = path.resolve(raw);
  if (root && isInside(root, resolved)) return { error: '工作区不能放在源码仓库里' };
  return { workspace: resolved };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {{port?:number, mock?:boolean, mockMode?:string, dataDir?:string, profile?:string, installRoot?:string, log?:boolean}} options
 */
export async function startServer(options = {}) {
  const port = options.port ?? Number(process.env.CLAW_UI_PORT ?? 8787);
  const mockMode = options.mock ?? process.env.CLAW_MOCK === '1';
  const mockBehavior = options.mockMode ?? process.env.CLAW_MOCK_MODE ?? 'normal';
  const log = options.log ?? true;
  const dataDir = options.dataDir ?? process.env.CLAW_UI_DATA ?? defaultDataDir();
  const settingsPath = path.join(dataDir, 'settings.json');

  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));

  async function loadSettings() {
    try {
      const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new TypeError('settings.json 不是对象');
      return {
        ...DEFAULT_SETTINGS,
        ...saved,
        // 自发反馈固定开启：旧设置里的 enabled:false 也不再生效。
        selfFeedback: { ...DEFAULT_SETTINGS.selfFeedback, ...(saved.selfFeedback ?? {}), enabled: true },
        petMode: {
          ...DEFAULT_SETTINGS.petMode,
          ...(saved.petMode ?? {}),
          enabled: saved.petMode?.enabled !== false,
        },
        avatar: { ...DEFAULT_SETTINGS.avatar, ...(saved.avatar ?? {}) },
        dsh: { ...DEFAULT_SETTINGS.dsh, ...(saved.dsh ?? {}) },
        setup: { ...DEFAULT_SETTINGS.setup, ...(saved.setup ?? {}) },
      };
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) {
        await backupCorruptFile(settingsPath).catch(() => {});
      }
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  async function saveSettings() {
    await writeFileAtomic(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }

  function notifySettingsChanged() {
    if (typeof options.onSettingsChanged !== 'function') return;
    try {
      options.onSettingsChanged();
    } catch (error) {
      console.error('[dsh-desktop-bot] settings change listener failed:', error);
    }
  }

  const settings = await loadSettings();
  // 旧设置里没有眼睛这一项，或者存了非法值：统一收敛成能直接喂给引擎的形状。
  settings.avatar = { ...settings.avatar, eyes: normalizePetEyes(settings.avatar?.eyes) };
  const normalizedWorkspace = normalizeWorkspaceInput(settings.workspace, { repoRoot, fallback: defaultWorkspace() });
  settings.workspace = normalizedWorkspace.workspace ?? defaultWorkspace();

  const uploadsDir = path.join(dataDir, 'uploads');
  await mkdir(uploadsDir, { recursive: true });
  const store = await new ConversationStore(path.join(dataDir, 'conversations')).init();
  await store.recoverInterrupted();
  const memory = await new ClawMemoryStore(path.join(dataDir, 'memory.json')).init();

  const clients = new Set();
  const forceSetup = process.env.CLAW_REQUIRE_SETUP === '1';
  const skipSetup = process.env.CLAW_SKIP_SETUP === '1';
  let setupRequired = !settings.setup?.completedAt && (forceSetup || (!mockMode && !skipSetup));
  let startupError = null;
  let profileInstalling = false;
  let modelSyncBusy = false;

  let core = null;
  let coreKey = null;
  let activeConfig = null;
  let coreStarting = null;
  let startingCore = null;
  let closing = false;
  let closePromise = null;

  function publish(event) {
    if (closing) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(payload);
  }

  const subBots = new SubBots({
    dataDir,
    launch: () => launchFor(activeConfig, { hostTools: false }),
    settings: () => settings,
    publish,
    mainCore: () => core,
    available: () => Boolean(core && !setupRequired && !modelSyncBusy && !closing),
  });
  await subBots.init();

  function mockLaunch() {
    return {
      command: process.execPath,
      args: [path.join(repoRoot, 'test', 'fixtures', 'mock-runtime.mjs')],
      // Electron 壳里 process.execPath 是 electron.exe；必须让它以 Node 模式跑 mock。
      env: { MOCK_MODE: mockBehavior, ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  function launchFor(config, { hostTools = true } = {}) {
    const launch = mockMode ? mockLaunch() : resolveLaunch({ installRoot: config.installRoot, profile: config.profile });
    return { ...launch, env: { ...launch.env, CLAW_HOST_BOT_TOOLS: hostTools ? '1' : '0' } };
  }

  function configKey(config) {
    if (mockMode) return 'mock';
    return `${config.installRoot}\u0000${config.profile}`;
  }

  function bindCoreEvents(instance) {
    instance.onEvent('*', (event) => {
      if (event.kind === 'core.idle') subBots.kick();
      else publish(event);
    });
  }

  async function closeCore() {
    const previous = core;
    core = null;
    coreKey = null;
    activeConfig = null;
    if (previous) await previous.close().catch(() => {});
  }

  async function ensureCore(config) {
    if (closing) throw new Error('应用正在关闭');
    const key = configKey(config);
    if (core && coreKey === key) return core;
    if (coreStarting) await coreStarting.catch(() => {});
    if (closing) throw new Error('应用正在关闭');
    if (core && coreKey === key) return core;
    await closeCore();
    if (closing) throw new Error('应用正在关闭');
    const startPromise = (async () => {
      let next = null;
      try {
        next = await ClawCore.create({
          store,
          memory,
          launch: launchFor(config),
          selfFeedback: settings.selfFeedback,
          onHostTool: (frame, parent) => subBots.handle(frame, parent),
        });
        startingCore = next;
        if (closing) throw new Error('应用正在关闭');
        await next.start();
        if (closing) throw new Error('应用正在关闭');
      } catch (error) {
        await next?.close().catch(() => {});
        throw error;
      } finally {
        if (startingCore === next) startingCore = null;
      }
      core = next;
      coreKey = key;
      activeConfig = { installRoot: config.installRoot || '', profile: config.profile || '' };
      bindCoreEvents(core);
      return core;
    })();
    coreStarting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (coreStarting === startPromise) coreStarting = null;
    }
  }

  /**
   * 默认模型：用户选择的若还在目录里就保留，否则优先 deepseek-flash，再取第一个。
   * 思考强度的清洗统一交给 normalizeModelSelection：非法档位清空，回到模型默认。
   */
  async function ensureModel({ requested = settings.model, providers = null } = {}) {
    if (!core) return { providers: [], all: [], model: settings.model };
    if (providers === null) {
      try {
        providers = await core.listModels();
      } catch {
        return { providers: [], all: [], model: settings.model };
      }
    }
    const all = flattenModelProviders(providers);
    const normalized = normalizeModelSelection(requested, providers);
    const preferred = all.find((entry) => entry.provider === 'deepseek-account' && entry.id === 'deepseek-flash');
    const fallback = preferred ?? all[0] ?? null;
    const chosen = normalized ?? (fallback ? normalizeModelSelection(fallback, providers) : null);
    settings.model = chosen;
    await saveSettings();
    return { providers, all, model: settings.model };
  }

  function modelSyncBusyError(message = '当前有任务正在运行，请结束或停止后再刷新模型') {
    return Object.assign(new Error(message), { status: 409, code: 'CLAW_MODEL_SYNC_BUSY' });
  }

  /**
   * 从 DSH Desktop 的 desktop profile 同步模型提供商到 Bot 使用的 profile，
   * 需要时重启 DSH runtime 使新配置生效，然后重新读取模型目录。
   */
  async function refreshModelsFromDesktop() {
    if (mockMode) {
      const modelResult = await ensureModel();
      return {
        providers: modelResult.providers,
        model: modelResult.model,
        sync: {
          mock: true,
          sourceProfile: MODEL_SYNC_SOURCE_PROFILE,
          targetProfile: null,
          sourceFound: false,
          changed: false,
          restarted: false,
          modelEntries: 0,
          providers: [],
        },
      };
    }
    if (profileInstalling) {
      throw Object.assign(new Error('正在安装 Profile，请稍候再刷新模型'), { status: 409, code: 'CLAW_PROFILE_INSTALL_BUSY' });
    }
    if (modelSyncBusy) throw modelSyncBusyError('正在同步模型配置，请稍候…');
    let maintenanceCore = null;
    try {
      modelSyncBusy = true;
      maintenanceCore = core;
      // 在读取/合并 profile 前就关掉新轮次入口；已通过 /api/turn 路由检查但尚未
      // 调用 core.send 的请求会在这里被拦住，避免 closeCore() 时被连带掐掉。
      maintenanceCore?.beginMaintenance();
      const config = activeConfig ?? resolveRuntimeConfig();
      const targetProfile = String(config.profile ?? '').trim();
      if (!targetProfile || isReservedProfileName(targetProfile)) {
        throw Object.assign(new Error('当前 DSH profile 不支持同步 DSH Desktop 的模型配置'), { status: 400, code: 'CLAW_MODEL_SYNC_PROFILE' });
      }
      if (core?.isBusy || subBots.isBusy) throw modelSyncBusyError();

      const targetPath = path.join(profileDirPath(targetProfile), 'cordis.patch.yml');
      const sourcePath = path.join(profileDirPath(MODEL_SYNC_SOURCE_PROFILE), 'cordis.patch.yml');
      let sourceFound = true;
      let sourceText = '';
      try {
        sourceText = await readFile(sourcePath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') sourceFound = false;
        else throw error;
      }
      let targetExisted = true;
      let targetText = '';
      try {
        targetText = await readFile(targetPath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') targetExisted = false;
        else throw error;
      }

      const merged = sourceFound
        ? mergeModelProviderPatches(sourceText, targetText)
        : { changed: false, text: targetText, modelEntries: 0, providers: [] };
      const baseSync = {
        mock: false,
        sourceProfile: MODEL_SYNC_SOURCE_PROFILE,
        targetProfile,
        sourceFound,
        changed: merged.changed,
        restarted: false,
        modelEntries: merged.modelEntries,
        providers: merged.providers,
      };

      if (!merged.changed) {
        const modelResult = await ensureModel();
        return { providers: modelResult.providers, model: modelResult.model, sync: baseSync };
      }

      // 读文件期间可能刚有一轮开始；写配置和重启前再检查一次。
      if (core?.isBusy || subBots.isBusy) throw modelSyncBusyError();
      const modelResult = await writeProfileAndReload({
        targetPath,
        targetExisted,
        previousText: targetText,
        nextText: merged.text,
        writeFile: writeFileAtomic,
        removeFile: (filePath) => rm(filePath, { force: true }),
        applyRuntime: async () => {
          await closeCore();
          const instance = await ensureCore(config);
          const providers = await instance.listModels();
          return ensureModel({ requested: settings.model, providers });
        },
        restoreRuntime: async () => {
          await closeCore();
          await ensureCore(config);
          await ensureModel();
        },
        onRollbackError: (rollbackError) => {
          console.error('[dsh-desktop-bot] model sync rollback failed:', rollbackError);
        },
      });
      return {
        providers: modelResult.providers,
        model: modelResult.model,
        sync: { ...baseSync, restarted: true },
      };
    } finally {
      try {
        maintenanceCore?.endMaintenance();
      } finally {
        modelSyncBusy = false;
        subBots.kick();
      }
    }
  }

  function configuredInstallRoot() {
    return options.installRoot ?? process.env.CLAW_DSH_ROOT ?? '';
  }

  function setupDetectionPayload() {
    const detected = detectDshInstallations();
    const profiles = readDshProfiles({ runtimeDir: repoRuntimeDir })
      .filter((item) => !isReservedProfileName(item.name));
    const explicitRoot = configuredInstallRoot();
    const explicitInfo = explicitRoot ? inspectDshInstall(explicitRoot) : null;
    const savedRoot = String(settings.dsh?.installRoot ?? '').trim();
    const savedRootInfo = savedRoot ? inspectDshInstall(savedRoot) : null;
    const installRoot = explicitInfo?.valid
      ? explicitInfo.root
      : (savedRootInfo?.valid ? savedRootInfo.root : '') || detected[0]?.root || explicitInfo?.root || savedRootInfo?.root || '';
    const requestedProfile = options.profile && !isReservedProfileName(options.profile) ? options.profile : '';
    const profile = requestedProfile || chooseProfileName(profiles, {
      env: process.env,
      saved: settings.dsh?.profile ?? '',
    });
    return {
      detected,
      profiles,
      defaults: {
        installRoot,
        profile,
        workspace: settings.workspace || defaultWorkspace(),
        theme: settings.theme,
        permission: settings.permission,
        selfFeedback: settings.selfFeedback,
        model: settings.model,
        dataDir,
      },
    };
  }

  function resolveRuntimeConfig() {
    const detection = setupDetectionPayload();
    return {
      installRoot: options.installRoot ?? detection.defaults.installRoot,
      profile: options.profile ?? detection.defaults.profile,
    };
  }

  function statePayload() {
    const running = !setupRequired && core ? core : null;
    const runtime = running && activeConfig
      ? {
          mode: mockMode ? 'mock' : 'dsh',
          installRoot: activeConfig.installRoot || null,
          profile: activeConfig.profile || null,
          dataDir,
        }
      : null;
    return {
      appName: APP_NAME,
      version: pkg.version,
      conversations: running ? running.listConversations() : [],
      settings,
      pendingApprovals: running ? running.pendingApprovals() : [],
      pendingQuestions: running ? running.pendingQuestions() : [],
      selfFeedback: running ? running.getSelfFeedback() : settings.selfFeedback,
      memoryRevision: memory.revision,
      mock: mockMode,
      workspace: settings.workspace,
      setup: {
        required: setupRequired,
        dataDir,
        startupError,
      },
      runtime,
    };
  }

  if (!setupRequired) {
    try {
      await mkdir(settings.workspace, { recursive: true });
      await ensureCore(resolveRuntimeConfig());
      await ensureModel();
    } catch (error) {
      startupError = error?.message ?? String(error);
      await closeCore();
      setupRequired = true;
    }
  }

  let actualPort = port;
  const server = createServer(async (req, res) => {
    try {
      if (closing) return json(res, 503, { error: '应用正在关闭' });
      if (!isTrustedLocalRequest(req, actualPort)) return json(res, 403, { error: 'forbidden' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      const pathname = url.pathname;

      if (pathname === '/api/setup/detect' && req.method === 'GET') {
        return json(res, 200, setupDetectionPayload());
      }
      if (pathname === '/api/setup/probe' && req.method === 'POST') {
        if (profileInstalling) {
          return json(res, 409, { error: '正在安装 Profile，请稍候…', code: 'CLAW_PROFILE_INSTALL_BUSY' });
        }
        const body = await readBody(req);
        const rootInfo = inspectDshInstall(body.installRoot);
        if (!rootInfo.valid) {
          return json(res, 400, { error: rootInfo.errors.join('；') || 'DSH 安装目录无效', details: rootInfo });
        }
        const profile = String(body.profile ?? '').trim();
        if (isReservedProfileName(profile)) {
          return json(res, 400, { error: `Profile "${profile}" 由 DSH Desktop 保留，不能用于本应用`, code: 'PROFILE_RESERVED' });
        }
        const profileInfo = inspectDshProfile(profile, { runtimeDir: repoRuntimeDir });
        if (!profileInfo.ready) {
          return json(res, 400, { error: profileInfo.error ?? 'DSH profile 不可用', profile: profileInfo });
        }
        try {
          const instance = await ensureCore({ installRoot: rootInfo.root, profile });
          const providers = await instance.listModels();
          return json(res, 200, { ok: true, installRoot: rootInfo.root, profile, profileInfo, providers });
        } catch (error) {
          return json(res, 502, { error: `DSH 启动失败：${error?.message ?? error}`, code: error?.code ?? 'CLAW_DSH_START_FAILED' });
        }
      }
      if (pathname === '/api/setup/install-profile' && req.method === 'POST') {
        if (!setupRequired) {
          return json(res, 409, { error: '初始化已完成，无需安装 profile', code: 'CLAW_SETUP_NOT_REQUIRED' });
        }
        if (profileInstalling) {
          return json(res, 409, { error: '正在安装 Profile，请稍候…', code: 'CLAW_PROFILE_INSTALL_BUSY' });
        }
        profileInstalling = true;
        try {
          const body = await readBody(req);
          const rootInfo = inspectDshInstall(body.installRoot);
          if (!rootInfo.valid) {
            return json(res, 400, { error: rootInfo.errors.join('；') || 'DSH 安装目录无效', details: rootInfo });
          }
          const result = await installDshBotProfile({
            installRoot: rootInfo.root,
            profile: body.profile,
            runtimeDir: repoRuntimeDir,
            allowExisting: false,
          });
          return json(res, 200, {
            ok: true,
            alreadyReady: result.alreadyReady,
            bundleUpdated: result.bundleUpdated,
            installRoot: result.installRoot,
            profile: result.profile,
            profileInfo: result.profileInfo,
            detection: setupDetectionPayload(),
          });
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : 'PROFILE_INSTALL_FAILED';
          const status = ['INVALID_INSTALL_ROOT', 'INVALID_PROFILE_NAME', 'INVALID_RUNTIME'].includes(code)
            ? 400
            : ['PROFILE_RESERVED', 'PROFILE_EXISTS', 'PROFILE_TEMPLATE_NAME'].includes(code)
              ? 409
              : 502;
          return json(res, status, {
            error: error?.message ?? String(error),
            code,
            ...(error?.details ? { details: error.details } : {}),
          });
        } finally {
          profileInstalling = false;
        }
      }
      if (pathname === '/api/setup/complete' && req.method === 'POST') {
        if (profileInstalling) {
          return json(res, 409, { error: '正在安装 Profile，请稍候…', code: 'CLAW_PROFILE_INSTALL_BUSY' });
        }
        const body = await readBody(req);
        const rootInfo = inspectDshInstall(body.installRoot);
        if (!rootInfo.valid) {
          return json(res, 400, { error: rootInfo.errors.join('；') || 'DSH 安装目录无效', details: rootInfo });
        }
        const profile = String(body.profile ?? '').trim();
        if (isReservedProfileName(profile)) {
          return json(res, 400, { error: `Profile "${profile}" 由 DSH Desktop 保留，不能用于本应用`, code: 'PROFILE_RESERVED' });
        }
        const profileInfo = inspectDshProfile(profile, { runtimeDir: repoRuntimeDir });
        if (!profileInfo.ready) {
          return json(res, 400, { error: profileInfo.error ?? 'DSH profile 不可用', profile: profileInfo });
        }
        const workspaceCheck = normalizeWorkspaceInput(body.workspace, {
          repoRoot,
          fallback: settings.workspace || defaultWorkspace(),
        });
        if (workspaceCheck.error) return json(res, 400, { error: workspaceCheck.error });
        const workspace = workspaceCheck.workspace;

        if (body.theme === 'dark' || body.theme === 'light') settings.theme = body.theme;
        if (body.permission === 'ask' || body.permission === 'never') settings.permission = body.permission;
        // 自发反馈固定开启；旧客户端/旧引导页传来的 enabled:false 不再生效。
        settings.selfFeedback = { ...settings.selfFeedback, enabled: true };
        settings.workspace = workspace;
        settings.dsh = { ...settings.dsh, installRoot: rootInfo.root, profile };
        await mkdir(workspace, { recursive: true });

        const requestedEffort = typeof body.model?.reasoningEffort === 'string' && body.model.reasoningEffort !== ''
          ? body.model.reasoningEffort
          : '';
        const previousEffort = settings.model
          && body.model?.provider === settings.model.provider
          && body.model?.id === settings.model.id
          && typeof settings.model.reasoningEffort === 'string'
          ? settings.model.reasoningEffort
          : '';
        const requestedModel = body.model
          && typeof body.model.provider === 'string'
          && typeof body.model.id === 'string'
          ? {
              provider: body.model.provider,
              id: body.model.id,
              ...(requestedEffort || previousEffort ? { reasoningEffort: requestedEffort || previousEffort } : {}),
            }
          : settings.model;
        try {
          const instance = await ensureCore({ installRoot: rootInfo.root, profile });
          instance.setSelfFeedback(settings.selfFeedback);
          const modelResult = await ensureModel({ requested: requestedModel });
          settings.setup = { ...settings.setup, completedAt: new Date().toISOString() };
          await saveSettings();
          setupRequired = false;
          startupError = null;
          return json(res, 200, { ok: true, state: statePayload(), model: modelResult.model });
        } catch (error) {
          return json(res, 502, { error: `DSH 启动失败：${error?.message ?? error}`, code: error?.code ?? 'CLAW_DSH_START_FAILED' });
        }
      }
      if (pathname === '/api/setup/reset' && req.method === 'POST') {
        if (subBots.isBusy) return json(res, 409, { error: '子 Bot 正在执行任务' });
        await closeCore();
        settings.setup = { ...settings.setup, completedAt: null };
        await saveSettings();
        setupRequired = true;
        startupError = null;
        return json(res, 200, { ok: true, state: statePayload() });
      }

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
      if ((setupRequired || !core) && pathname.startsWith('/api/')) {
        if (modelSyncBusy) {
          return json(res, 409, { error: '正在同步 DSH 模型配置，请稍候', code: 'CLAW_MODEL_SYNC_BUSY' });
        }
        return json(res, 409, { error: '请先完成初始化配置', code: 'CLAW_SETUP_REQUIRED' });
      }
      if (pathname === '/api/models' && req.method === 'GET') {
        return json(res, 200, { providers: await core.listModels() });
      }
      if (pathname === '/api/sub-bots' && req.method === 'GET') {
        return json(res, 200, { bots: subBots.list(), approvals: subBots.approvals() });
      }
      if (pathname === '/api/data/orphan-uploads' && ['GET', 'POST'].includes(req.method)) {
        return json(res, 200, await cleanupOrphanUploads(dataDir, { remove: req.method === 'POST' }));
      }
      const subBotEvents = pathname.match(/^\/api\/sub-bots\/(bot-[a-f0-9-]+)\/events$/);
      if (subBotEvents && req.method === 'GET') {
        const timeline = await subBots.timeline(subBotEvents[1]);
        return timeline ? json(res, 200, timeline) : json(res, 404, { error: '子 Bot 不存在' });
      }
      if (pathname === '/api/models/refresh' && req.method === 'POST') {
        await readBody(req);
        try {
          return json(res, 200, await refreshModelsFromDesktop());
        } catch (error) {
          const status = Number.isInteger(error?.status)
            ? error.status
            : error instanceof ModelSyncError
              ? 400
              : 500;
          return json(res, status, {
            error: error?.message ?? String(error),
            ...(typeof error?.code === 'string' ? { code: error.code } : {}),
            ...(typeof error?.rollbackOk === 'boolean' ? { rollbackOk: error.rollbackOk } : {}),
          });
        }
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
        const conversationId = decodeURIComponent(eventsMatch[1]);
        if (!core.getConversation(conversationId)) return json(res, 404, { error: 'unknown conversation' });
        return json(res, 200, { events: await core.events(conversationId) });
      }
      const deliveryMatch = pathname.match(/^\/api\/(conversations|sub-bots)\/([^/]+)\/deliveries\/([a-f0-9-]+)\/(\d+)$/i);
      if (deliveryMatch && ['GET', 'HEAD'].includes(req.method)) {
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'forbidden' });
        const [, scope, encodedId, eventId, index] = deliveryMatch;
        const id = decodeURIComponent(encodedId);
        const conversation = scope === 'conversations' ? core.getConversation(id) : null;
        const source = scope === 'sub-bots' ? await subBots.deliverySource(id)
          : conversation ? { cwd: conversation.cwd, events: await core.events(id) } : null;
        return await sendDelivery(req, res, source, eventId, Number(index));
      }
      const episodesMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/episodes$/);
      if (episodesMatch && req.method === 'GET') {
        return json(res, 200, { episodes: core.listEpisodes(decodeURIComponent(episodesMatch[1])) });
      }
      if (pathname === '/api/memories' && req.method === 'GET') {
        const conversationId = url.searchParams.get('conversationId');
        const includeArchived = url.searchParams.get('includeArchived') === '1';
        const archivedOnly = url.searchParams.get('archivedOnly') === '1';
        return json(res, 200, {
          memories: core.listMemories({ conversationId, includeArchived, archivedOnly }),
          state: conversationId ? core.getMemoryState(conversationId) : null,
          revision: memory.revision,
        });
      }
      if (pathname === '/api/memories' && req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.text !== 'string' || body.text.trim() === '') {
          return json(res, 400, { error: '记忆内容不能为空' });
        }
        try {
          const item = await core.remember({
            text: body.text,
            kind: body.kind ?? 'fact',
            scope: body.scope ?? 'user',
            conversationId: body.conversationId ?? null,
            pinned: body.pinned === true,
            importance: body.importance ?? null,
            tags: body.tags ?? [],
            expiresAt: body.expiresAt ?? null,
            evidence: body.evidence ?? null,
            source: body.source === 'ui' ? 'ui' : 'api',
          });
          return json(res, 201, { memory: item });
        } catch (error) {
          return json(res, 400, { error: error.message });
        }
      }
      if (pathname === '/api/memories/journal' && req.method === 'GET') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100));
        const conversationId = url.searchParams.get('conversationId');
        return json(res, 200, { entries: core.listMemoryJournal({ limit, conversationId }) });
      }
      if (pathname === '/api/memories/consolidate' && req.method === 'POST') {
        return json(res, 200, await core.consolidateMemory({ actor: 'user' }));
      }
      const undoMatch = pathname.match(/^\/api\/memories\/journal\/([^/]+)\/undo$/);
      if (undoMatch && req.method === 'POST') {
        const ok = await core.undoMemoryChange(decodeURIComponent(undoMatch[1]));
        return json(res, ok ? 200 : 404, { ok });
      }
      const memoryActionMatch = pathname.match(/^\/api\/memories\/([^/]+)\/(archive|restore|supersede)$/);
      if (memoryActionMatch && req.method === 'POST') {
        const [, memoryId, action] = memoryActionMatch;
        if (action === 'archive') {
          const item = await core.archiveMemory(decodeURIComponent(memoryId));
          return json(res, item ? 200 : 404, item ? { memory: item } : { error: 'memory not found' });
        }
        if (action === 'restore') {
          const item = await core.restoreMemory(decodeURIComponent(memoryId));
          return json(res, item ? 200 : 404, item ? { memory: item } : { error: 'memory not found' });
        }
        const body = await readBody(req);
        const item = await core.supersedeMemory(decodeURIComponent(memoryId), body.newId ?? null);
        return json(res, item ? 200 : 404, item ? { memory: item } : { error: 'memory or replacement not found' });
      }
      const memoryPatchMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryPatchMatch && req.method === 'PATCH') {
        const body = await readBody(req);
        try {
          const item = await core.updateMemory(decodeURIComponent(memoryPatchMatch[1]), body, {
            actor: 'user',
            expectedUpdatedAt: body.expectedUpdatedAt ?? null,
          });
          return json(res, item ? 200 : 404, item ? { memory: item } : { error: 'memory not found' });
        } catch (error) {
          return json(res, error.code === 'CLAW_MEMORY_CONFLICT' ? 409 : 400, { error: error.message });
        }
      }
      const memoryMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryMatch && req.method === 'GET') {
        const item = core.getMemoryItem(decodeURIComponent(memoryMatch[1]));
        return json(res, item ? 200 : 404, item ? { memory: item } : { error: 'memory not found' });
      }
      if (memoryMatch && req.method === 'DELETE') {
        const ok = await core.forgetMemory(decodeURIComponent(memoryMatch[1]));
        return json(res, ok ? 200 : 404, { ok });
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
            'x-content-type-options': 'nosniff',
          });
          res.end(data);
        } catch {
          return json(res, 404, { error: 'attachment not found' });
        }
        return;
      }
      if (pathname === '/api/turn' && req.method === 'POST') {
        if (modelSyncBusy) {
          return json(res, 409, { error: '正在同步 DSH 模型配置，请稍后再发送', code: 'CLAW_MODEL_SYNC_BUSY' });
        }
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        const conversation = core.getConversation(body.conversationId);
        if (!conversation) return json(res, 404, { error: 'unknown conversation' });
        if (conversation.sessionLost) return json(res, 409, { error: 'session lost' });
        if (isInside(repoRoot, conversation.cwd)) {
          return json(res, 409, { error: '这个会话的工作区在源码仓库里，已停用；请在新工作区开一个新对话' });
        }
        const attachments = Array.isArray(body.attachments) ? body.attachments : null;
        if (text.trim() === '' && !(attachments && attachments.length > 0)) {
          return json(res, 400, { error: '消息内容不能为空' });
        }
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
        if (modelSyncBusy) {
          return json(res, 409, { error: '正在同步 DSH 模型配置，请稍后再发送', code: 'CLAW_MODEL_SYNC_BUSY' });
        }
        const storedAttachments = [];
        const writtenUploads = [];
        const cleanupUploads = async () => {
          await Promise.all(writtenUploads.map((filePath) => rm(filePath, { force: true }).catch(() => {})));
        };
        try {
          for (const item of attachments ?? []) {
            const bytes = Buffer.from(item.data, 'base64');
            const file = `${randomUUID()}${uploadExtension(item)}`;
            const filePath = path.join(uploadsDir, file);
            await writeFile(filePath, bytes);
            writtenUploads.push(filePath);
            storedAttachments.push({ ...item, url: `/api/uploads/${file}`, size: bytes.length });
          }
        } catch (error) {
          await cleanupUploads();
          throw error;
        }
        // 附件落盘期间可能开始了模型配置同步；发送前再确认一次，避免请求落进正在重启的 core。
        if (modelSyncBusy) {
          await cleanupUploads();
          return json(res, 409, { error: '正在同步 DSH 模型配置，请稍后再发送', code: 'CLAW_MODEL_SYNC_BUSY' });
        }
        try {
          const turn = core.send(conversation.id, text, {
            model: settings.model,
            reasoningEffort: settings.model?.reasoningEffort ?? null,
            approvalPolicy: settings.permission,
            attachments: storedAttachments.length > 0 ? storedAttachments : null,
            newEpisode: body.newEpisode === true,
          });
          return json(res, 202, { turnId: turn.turnId });
        } catch (error) {
          await cleanupUploads();
          return json(res, 409, { error: error.message, code: error.code });
        }
      }
      if (pathname === '/api/cancel' && req.method === 'POST') {
        // 停止当前轮次：没有在跑的轮次时返回 ok:false，UI 据此收起运行态。
        const body = await readBody(req);
        return json(res, 200, { ok: core.cancel(body.conversationId) });
      }
      if (pathname === '/api/dsh-control' && req.method === 'POST') {
        const body = await readBody(req);
        if (!core.getConversation(body.conversationId)) return json(res, 404, { error: '会话不存在' });
        try {
          await core.controlDsh(body.conversationId, body);
          return json(res, 200, { ok: true });
        } catch (error) {
          return json(res, 409, { error: error.message });
        }
      }
      if (pathname === '/api/approvals' && req.method === 'POST') {
        const body = await readBody(req);
        const ok = core.answerApproval(body.approvalId, body.decision) ||
          subBots.answer('answerApproval', body.approvalId, body.decision);
        return json(res, ok ? 200 : 404, { ok });
      }
      if (pathname === '/api/questions' && req.method === 'POST') {
        const body = await readBody(req);
        const ok = core.answerQuestion(body.askId, body.answers);
        return json(res, ok ? 200 : 404, { ok });
      }
      if (pathname === '/api/settings' && req.method === 'PUT') {
        const patch = await readBody(req);
        let nextModel = null;
        if (patch.model && typeof patch.model.provider === 'string' && typeof patch.model.id === 'string') {
          let providers;
          try {
            providers = await core.listModels();
          } catch (error) {
            return json(res, 502, {
              error: `读取模型目录失败：${error?.message ?? error}`,
              code: 'CLAW_MODELS_UNAVAILABLE',
            });
          }
          nextModel = normalizeModelSelection(patch.model, providers);
          if (!nextModel) {
            return json(res, 400, { error: '所选模型不在当前 DSH 模型目录中', code: 'CLAW_UNKNOWN_MODEL' });
          }
        }
        if (patch.theme === 'light' || patch.theme === 'dark') settings.theme = patch.theme;
        if (typeof patch.language === 'string') settings.language = patch.language;
        if (patch.permission === 'ask' || patch.permission === 'never') settings.permission = patch.permission;
        if (patch.petMode && typeof patch.petMode.enabled === 'boolean') {
          settings.petMode = { ...settings.petMode, enabled: patch.petMode.enabled };
        }
        if (nextModel) settings.model = nextModel;
        // 形象是「形状 + 颜色 + 眼睛」一起存；旧设置里的 preset 由界面按预设还原
        if (patch.avatar && typeof patch.avatar.shape === 'string' && typeof patch.avatar.color === 'string') {
          settings.avatar = {
            shape: patch.avatar.shape,
            color: patch.avatar.color,
            // 没带眼睛的请求（老界面）保持原样，不把用户选过的眼睛冲掉。
            eyes: patch.avatar.eyes === undefined ? settings.avatar.eyes : normalizePetEyes(patch.avatar.eyes),
          };
        }
        if (typeof patch.workspace === 'string') {
          const check = normalizeWorkspaceInput(patch.workspace, { repoRoot });
          if (check.error) return json(res, 400, { error: check.error });
          settings.workspace = check.workspace;
          await mkdir(settings.workspace, { recursive: true });
        }
        if (patch.selfFeedback) {
          settings.selfFeedback = core.setSelfFeedback({
            enabled: true,
            prompt: patch.selfFeedback.prompt,
          });
        }
        // 自发反馈固定开启：无论旧设置或请求如何，都不允许关闭。
        settings.selfFeedback = { ...settings.selfFeedback, enabled: true };
        await saveSettings();
        notifySettingsChanged();
        return json(res, 200, { settings });
      }

      if (pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

      let file;
      try {
        file = pathname === '/' ? path.join(publicDir, 'index.html') : path.join(publicDir, decodeURIComponent(pathname));
      } catch {
        return json(res, 400, { error: 'bad path' });
      }
      if (!isInside(publicDir, file) || !existsSync(file)) return json(res, 404, { error: 'not found' });
      const content = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
      });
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
  actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}`;
  subBots.kick();

  if (log) {
    console.log(`${APP_NAME} 工作台: ${url}${mockMode ? '  (mock runtime)' : ''}`);
    if (setupRequired) {
      console.log('首次启动：等待初始化配置');
    } else {
      console.log(`model: ${settings.model ? `${settings.model.provider}/${settings.model.id}` : '(none)'}  权限: ${settings.permission}`);
      if (!mockMode && !settings.model) console.warn('模型目录为空，检查 DSH 登录态');
    }
  }

  return {
    url,
    port: actualPort,
    get core() {
      return core;
    },
    settings: () => statePayload(),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      for (const res of clients) res.end();
      clients.clear();
      closePromise = Promise.allSettled([
        new Promise((resolve) => server.close(resolve)),
        core?.close(), startingCore?.close(), coreStarting?.catch(() => {}), subBots.close(),
      ]).then((results) => {
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
      return closePromise;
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
