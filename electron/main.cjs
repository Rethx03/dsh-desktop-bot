/**
 * Electron 壳：本地服务 + 独立引导窗口 / 主工作台窗口。
 *
 * 应用名：DSH Desktop Bot
 *
 * 窗口流：
 *   - 启动时如果服务端要求初始化，只创建一个独立的 setup 窗口；完成后关闭它并打开主窗口。
 *   - 已经完成初始化时直接创建主窗口。
 *   - 主窗口「设置 → 重新运行初始化」会先重置服务端初始化状态，再打开 setup 窗口并关闭主窗口。
 *   - 浏览器直接访问服务时，页面内的 setup-screen 仍作为兜底。
 *
 * 环境变量：
 *   CLAW_MOCK=1                 使用 mock runtime
 *   CLAW_CAPTURE=<png 路径>      截图（默认截首屏窗口；若脚本触发窗口切换则跟随新窗口）
 *   CLAW_CAPTURE_DELAY=ms       截图前等待（默认 2500）
 *   CLAW_CAPTURE_JS=<脚本>       在首屏窗口执行验收脚本
 *   CLAW_UI_DATA=<目录>          设置与事件目录；同时把 Electron userData 放到
 *                                该目录下的 .electron-user-data（用于隔离测试）
 *
 * 用 CJS 写主进程：Electron 的 ESM main 对 'electron' 的解析不稳定（会被
 * node_modules/electron 的启动器包截胡），require('electron') 才是内置模块。
 */
const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage } = require('electron');
const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');

const here = __dirname;
const repoRoot = path.resolve(here, '..');
const APP_NAME = 'DSH Desktop Bot';
const APP_ID = 'com.dshdesktopbot.app';
const CAPTURE_WAIT_MS = 25_000;
app.setName(APP_NAME);
const iconPath = path.join(repoRoot, 'build', 'icon.ico');
const capturePath = process.env.CLAW_CAPTURE;
const captureDelay = Number(process.env.CLAW_CAPTURE_DELAY ?? 2500);

let server = null;
let mainWindow = null;
let setupWindow = null;
let captureTarget = null;
let pendingMainWindow = false;

function isAllowedExternalUrl(url) {
  return typeof url === 'string' && /^(https?:|mailto:)/i.test(url);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function shutdown() {
  try {
    await server?.close();
  } finally {
    app.quit();
  }
}

function secureWindowContents(win, localOrigin) {
  // 只允许停留在本地工作台；外部链接交给系统浏览器，新窗口一律拒绝。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      event.preventDefault();
      return;
    }
    if (target.origin === localOrigin) return;
    event.preventDefault();
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
  });
}

function createManagedWindow(kind, localOrigin) {
  const isSetup = kind === 'setup';
  const win = new BrowserWindow({
    width: isSetup ? 1080 : 1120,
    height: 760,
    minWidth: 900,
    minHeight: isSetup ? 600 : 560,
    center: true,
    backgroundColor: '#08080a',
    icon: iconPath,
    frame: false,
    show: false,
    title: APP_NAME,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  secureWindowContents(win, localOrigin);
  const shown = new Promise((resolve) => {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return resolve(false);
      win.show();
      captureTarget = win;
      resolve(true);
    });
    win.once('closed', () => resolve(false));
  });
  return { win, shown };
}

function windowUrl() {
  return server.url + (process.env.CLAW_URL_SUFFIX ?? '');
}

async function openSetupWindow(localOrigin) {
  if (setupWindow && !setupWindow.isDestroyed()) {
    if (!setupWindow.isVisible()) setupWindow.show();
    setupWindow.focus();
    return setupWindow;
  }
  const { win, shown } = createManagedWindow('setup', localOrigin);
  setupWindow = win;
  win.on('closed', () => {
    if (setupWindow === win) setupWindow = null;
  });
  await win.loadURL(windowUrl());
  const visible = await shown;
  if (!visible) throw new Error('setup window closed before it was shown');
  console.log('[dsh-desktop-bot] setup window ready');
  return win;
}

async function openMainWindow(localOrigin) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }
  const { win, shown } = createManagedWindow('main', localOrigin);
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  await win.loadURL(windowUrl());
  const visible = await shown;
  if (!visible) throw new Error('main window closed before it was shown');
  console.log('[dsh-desktop-bot] main window ready');
  return win;
}

async function waitForCaptureWindow() {
  const deadline = Date.now() + CAPTURE_WAIT_MS;
  while (Date.now() < deadline) {
    const candidates = pendingMainWindow
      ? [mainWindow]
      : [captureTarget, mainWindow, setupWindow];
    for (const win of candidates) {
      if (!win || win.isDestroyed()) continue;
      if (win.isVisible() && !win.webContents.isLoading()) return win;
    }
    await delay(100);
  }
  const fallback = [captureTarget, mainWindow, setupWindow].find((win) => win && !win.isDestroyed());
  if (fallback) return fallback;
  throw new Error('no window available for capture');
}

async function boot() {
  const { startServer } = await import(pathToFileURL(path.join(repoRoot, 'app', 'server.mjs')).href);
  const appData = app.getPath('appData');
  const dataOverride = process.env.CLAW_UI_DATA ? path.resolve(process.env.CLAW_UI_DATA) : null;
  const dataDir = dataOverride ?? path.join(appData, APP_NAME, 'data');
  app.setPath('userData', dataOverride ? path.join(dataOverride, '.electron-user-data') : path.join(appData, APP_NAME));

  // 任务栏图标按 appId 归组；图标文件在 build/icon.ico（由 source-icon.png 生成）。
  app.setAppUserModelId(APP_ID);

  server = await startServer({
    port: 0,
    mock: process.env.CLAW_MOCK === '1',
    mockMode: process.env.CLAW_MOCK_MODE,
    dataDir,
    log: false,
  });
  const localOrigin = new URL(server.url).origin;

  ipcMain.on('win:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.on('win:maximize', (event) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    if (!target) return;
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
  });
  ipcMain.on('win:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle('dialog:choose-directory', async (event, options = {}) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const dialogOptions = {
      title: typeof options?.title === 'string' && options.title ? options.title : '选择目录',
      ...(typeof options?.defaultPath === 'string' && options.defaultPath ? { defaultPath: options.defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? null : result.filePaths[0];
  });
  // 消息里的链接交给系统浏览器；只放行网页与邮件协议，其余一律拒绝。
  ipcMain.handle('shell:open-external', async (_event, url) => {
    if (!isAllowedExternalUrl(url)) return false;
    await shell.openExternal(url);
    return true;
  });
  // 初始化完成：打开主窗口，随后关闭初始化窗口（让页面里的完成请求先拿到响应）。
  ipcMain.handle('setup:finish', async (event) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || sender !== setupWindow) return { ok: false, error: '无效的初始化窗口' };
    const current = server?.settings();
    if (!current || current.setup?.required) {
      return { ok: false, error: '运行环境尚未完成初始化' };
    }
    if (pendingMainWindow) return { ok: true };
    pendingMainWindow = true;
    try {
      await openMainWindow(localOrigin);
      if (setupWindow && !setupWindow.isDestroyed()) setupWindow.hide();
      setTimeout(() => {
        if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
      }, 150);
      pendingMainWindow = false;
      return { ok: true };
    } catch (error) {
      pendingMainWindow = false;
      console.error('[dsh-desktop-bot] failed to open main window:', error);
      return { ok: false, error: error?.message ?? String(error) };
    }
  });
  // 从主窗口重新运行初始化：由主进程重置服务端状态，再打开独立初始化窗口。
  ipcMain.handle('setup:reopen', async (event) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || sender !== mainWindow) return { ok: false, error: '只能在主窗口重新运行初始化' };
    if (setupWindow && !setupWindow.isDestroyed()) {
      setupWindow.show();
      setupWindow.focus();
      return { ok: true };
    }
    try {
      const response = await fetch(`${server.url}/api/setup/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) throw new Error(`重置初始化状态失败（${response.status}）`);
      if (!sender.isDestroyed()) sender.hide();
      await openSetupWindow(localOrigin);
      setTimeout(() => {
        if (sender && !sender.isDestroyed()) sender.close();
      }, 150);
      return { ok: true };
    } catch (error) {
      if (sender && !sender.isDestroyed()) sender.show();
      console.error('[dsh-desktop-bot] failed to reopen setup:', error);
      return { ok: false, error: error?.message ?? String(error) };
    }
  });

  const initialState = server.settings();
  const launchSetup = Boolean(initialState.setup?.required);
  const launchWindow = launchSetup
    ? await openSetupWindow(localOrigin)
    : await openMainWindow(localOrigin);

  if (process.env.CLAW_CAPTURE_JS) {
    // 等页面完成启动（绑定事件、加载状态）再执行，否则点击会打在未绑定的按钮上。
    await delay(Number(process.env.CLAW_CAPTURE_JS_DELAY ?? 1200));
    let jsError = null;
    try {
      const result = await launchWindow.webContents.executeJavaScript(process.env.CLAW_CAPTURE_JS);
      if (process.env.CLAW_CAPTURE_JS_DEBUG) console.log('[capture-js]', JSON.stringify(result));
    } catch (error) {
      jsError = error;
      console.error('[capture-js] failed:', error?.message ?? error);
    }
    if (jsError) {
      const switched = launchWindow.isDestroyed()
        || (captureTarget && captureTarget !== launchWindow)
        || pendingMainWindow;
      if (!(capturePath && switched)) throw jsError;
      console.error('[capture-js] window changed during script; continuing with the new window');
    }
  }

  if (capturePath) {
    const icon = nativeImage.createFromPath(iconPath);
    console.log(`[dsh-desktop-bot] icon empty=${icon.isEmpty()} size=${JSON.stringify(icon.getSize())}`);
    await delay(captureDelay);
    const target = await waitForCaptureWindow();
    const image = await target.webContents.capturePage();
    await writeFile(capturePath, image.toPNG());
    console.log(`[dsh-desktop-bot] captured ${capturePath} (${target === mainWindow ? 'main' : 'setup'})`);
    await shutdown();
  }
}

app.whenReady().then(boot).catch(async (error) => {
  console.error('[dsh-desktop-bot] failed to start:', error);
  await shutdown();
});

app.on('window-all-closed', () => {
  void shutdown();
});

app.on('before-quit', () => {
  if (server) void server.close().catch(() => {});
  server = null;
});
