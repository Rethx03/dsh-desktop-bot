/**
 * Electron 壳：本地服务 + 独立引导窗口 / 主工作台窗口。
 *
 * 应用名：DSH Desktop Bot
 *
 * 窗口流：
 *   - 启动时如果服务端要求初始化，只创建一个独立的 setup 窗口；完成后关闭它并打开主窗口。
 *   - 已经完成初始化时直接创建主窗口。
 *   - 主窗口「设置 → 重新运行初始化」会先重置服务端初始化状态，再打开 setup 窗口并关闭主窗口。
 *   - 主窗口最小化或点击关闭后进入桌宠模式：主窗口最小化到任务栏，桌宠置顶显示；任务栏、托盘或桌宠右键菜单可打开工作台。
 *   - 全局快捷键 Ctrl+Shift+Space 打开独立输入窗；关闭桌宠后应用通过托盘继续驻留。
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
const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage, globalShortcut, Menu, Tray, screen, Notification } = require('electron');
const path = require('node:path');
const { readFile, writeFile } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createUpdateController } = require('./update-controller.cjs');
const { createShutdown } = require('./shutdown.cjs');

// 从脚本/终端启动时 stdout/stderr 可能是一个随后被关闭的管道；忽略 EPIPE，
// 避免 console.log / electron-updater 的日志把主进程变成未捕获异常。
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (error) => {
    if (error?.code !== 'EPIPE') return;
  });
}

const here = __dirname;
const repoRoot = path.resolve(here, '..');
const APP_NAME = 'DSH Desktop Bot';
const APP_ID = 'com.dshdesktopbot.app';
const CAPTURE_WAIT_MS = 25_000;
const PET_WIDTH = 360;
/**
 * 桌宠窗口高度固定：形象的位置永远不变，回复、卡片都在窗口里贴着形象向上生长。
 * 窗口高度必须装得下最长的回复（展开后的短答 + 提示条），所以留得比较宽裕。
 */
const PET_WINDOW_HEIGHT = 600;
/** 形象单元在窗口底部占的高度（本体 184 + 底部留白 14），拖动时保证它始终可见。 */
const PET_UNIT_HEIGHT = 198;
const PET_INPUT_WIDTH = 720;
const PET_INPUT_HEIGHT = 180;
const PET_INPUT_CLOSE_MS = 260;
const PET_SHORTCUT = 'CommandOrControl+Shift+Space';
app.setName(APP_NAME);
const iconPath = path.join(repoRoot, 'build', 'icon.ico');
const capturePath = process.env.CLAW_CAPTURE;
const captureDelay = Number(process.env.CLAW_CAPTURE_DELAY ?? 2500);

let server = null;
let serverStarting = null;
let localOrigin = null;
let appDataDir = null;
let mainWindow = null;
let setupWindow = null;
let captureTarget = null;
let pendingMainWindow = false;
let isQuitting = false;
let petWindow = null;
let petInputWindow = null;
let tray = null;
let petCreating = null;
let petInputCreating = null;
let petAnchor = null;
let petDrag = null;
let petInputShownAt = 0;
let petInputClosing = false;
let petInputCloseTimer = null;
let petHideEpoch = 0;
let petInputHideEpoch = 0;
let gazeTimer = null;
let updateController = null;

function isAllowedExternalUrl(url) {
  return typeof url === 'string' && /^(https?:|mailto:)/i.test(url);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const shutdown = createShutdown({
  async cleanup() {
    isQuitting = true;
    stopPetDrag();
    stopPetCursorTracking();
    destroyTray();
    const running = server ?? await serverStarting?.catch(() => null);
    try {
      await running?.close();
    } finally {
      server = null;
    }
  },
  quit: () => app.quit(),
  onError: (error) => console.error('[dsh-desktop-bot] failed to close:', error),
});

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
  if (updateController) void updateController.autoCheck();
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }
  const { win, shown } = createManagedWindow('main', localOrigin);
  mainWindow = win;
  syncPetFeatureAvailability();
  win.on('minimize', () => {
    if (petAllowed()) void showPet();
  });
  win.on('restore', () => hidePet());
  win.on('show', () => {
    if (!win.isMinimized()) hidePet();
  });
  // 关闭工作区窗口 = 最小化到任务栏并进入桌宠模式；任务栏、托盘和桌宠右键菜单都能召回工作台。
  win.on('close', (event) => {
    if (isQuitting || !petAllowed()) return;
    event.preventDefault();
    if (!win.isMinimized()) win.minimize();
    void showPet();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  await win.loadURL(windowUrl());
  const visible = await shown;
  if (!visible) throw new Error('main window closed before it was shown');
  console.log('[dsh-desktop-bot] main window ready');
  return win;
}

/* ---------------- 桌宠与全局输入 ---------------- */

function petAllowed() {
  if (isQuitting || !server) return false;
  try {
    const state = server.settings();
    return state?.setup?.required === false && state?.settings?.petMode?.enabled !== false;
  } catch {
    return false;
  }
}

function petVisibleOnAnyDisplay(bounds) {
  return screen.getAllDisplays().some(({ workArea }) => (
    bounds.x + bounds.width > workArea.x + 60
    && bounds.x < workArea.x + workArea.width - 60
    && bounds.y + bounds.height > workArea.y + 60
    && bounds.y < workArea.y + workArea.height - 60
  ));
}

function defaultPetBounds() {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: Math.round(workArea.x + workArea.width - PET_WIDTH - 28),
    y: Math.round(workArea.y + workArea.height - PET_WINDOW_HEIGHT - 24),
    width: PET_WIDTH,
    height: PET_WINDOW_HEIGHT,
  };
}

async function loadPetAnchor() {
  if (petAnchor) return petAnchor;
  if (!appDataDir) return null;
  try {
    const raw = await readFile(path.join(appDataDir, 'pet-window.json'), 'utf8');
    const data = JSON.parse(raw);
    if (Number.isFinite(Number(data?.x)) && Number.isFinite(Number(data?.bottom))) {
      petAnchor = { x: Math.round(Number(data.x)), bottom: Math.round(Number(data.bottom)) };
    }
  } catch {
    // 还没有位置记录，或者旧文件损坏：使用默认位置即可。
  }
  return petAnchor;
}

async function savePetAnchor() {
  if (!petWindow || petWindow.isDestroyed() || !appDataDir) return;
  const bounds = petWindow.getBounds();
  petAnchor = { x: bounds.x, bottom: bounds.y + bounds.height };
  try {
    await writeFile(path.join(appDataDir, 'pet-window.json'), JSON.stringify(petAnchor), 'utf8');
  } catch (error) {
    console.warn('[dsh-desktop-bot] failed to save pet position:', error?.message ?? error);
  }
}

function initialPetBounds() {
  if (petAnchor) {
    const candidate = {
      x: petAnchor.x,
      y: petAnchor.bottom - PET_WINDOW_HEIGHT,
      width: PET_WIDTH,
      height: PET_WINDOW_HEIGHT,
    };
    if (petVisibleOnAnyDisplay(candidate)) return candidate;
  }
  return defaultPetBounds();
}

/** 拖动时保证形象始终留在某台显示器里：横向允许探出 80px，纵向按形象本体来算。 */
function clampPetPosition(x, y, width, height) {
  const display = screen.getDisplayNearestPoint({
    x: Math.round(x + width / 2),
    y: Math.round(y + height - PET_UNIT_HEIGHT / 2),
  });
  const { workArea } = display;
  const minBottom = workArea.y + PET_UNIT_HEIGHT;
  const maxBottom = workArea.y + workArea.height;
  const bottom = Math.min(Math.max(y + height, minBottom), maxBottom);
  return {
    x: Math.round(Math.min(Math.max(x, workArea.x - width + 80), workArea.x + workArea.width - 80)),
    y: Math.round(bottom - height),
  };
}

function petWindowFromEvent(event) {
  if (!petWindow || petWindow.isDestroyed()) return null;
  return BrowserWindow.fromWebContents(event.sender) === petWindow ? petWindow : null;
}

function stopPetDrag() {
  if (!petDrag) return;
  clearInterval(petDrag.timer);
  petDrag = null;
}

function cursorTrackingBounds() {
  const displays = screen.getAllDisplays();
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const display of displays) {
    const bounds = display.bounds;
    left = Math.min(left, bounds.x);
    top = Math.min(top, bounds.y);
    right = Math.max(right, bounds.x + bounds.width);
    bottom = Math.max(bottom, bounds.y + bounds.height);
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function startPetCursorTracking() {
  if (gazeTimer) return;
  if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return;
  const bounds = cursorTrackingBounds();
  if (!bounds) return;
  let lastPoint = null;
  const send = (force = false) => {
    if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return;
    const point = screen.getCursorScreenPoint();
    // 鼠标静止时不再重复推送 IPC；渲染端在布局变化时会用最后已知坐标重做命中判定。
    if (!force && lastPoint && lastPoint.x === point.x && lastPoint.y === point.y) return;
    lastPoint = { x: point.x, y: point.y };
    petWindow.webContents.send('pet:cursor', { x: point.x, y: point.y, bounds });
  };
  send(true);
  gazeTimer = setInterval(() => send(false), 33);
}

function stopPetCursorTracking() {
  if (!gazeTimer) return;
  clearInterval(gazeTimer);
  gazeTimer = null;
}

async function ensurePetWindow() {
  if (petWindow && !petWindow.isDestroyed()) return petWindow;
  if (petCreating) return petCreating;
  if (!localOrigin) throw new Error('local server is not ready');
  petCreating = (async () => {
    await loadPetAnchor();
    const bounds = initialPetBounds();
    const win = new BrowserWindow({
      ...bounds,
      title: APP_NAME,
      icon: iconPath,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: path.join(here, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    petWindow = win;
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    secureWindowContents(win, localOrigin);
    win.on('closed', () => {
      if (petWindow === win) petWindow = null;
      stopPetDrag();
      stopPetCursorTracking();
    });
    try {
      await win.loadURL(`${server.url}/pet.html`);
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
    return win;
  })();
  try {
    return await petCreating;
  } finally {
    petCreating = null;
  }
}

async function showPet() {
  if (!petAllowed()) return null;
  const epoch = petHideEpoch;
  let win;
  try {
    win = await ensurePetWindow();
  } catch (error) {
    console.error('[dsh-desktop-bot] failed to open pet window:', error?.message ?? error);
    return null;
  }
  if (epoch !== petHideEpoch || !petAllowed()) return null;
  if (!win || win.isDestroyed()) return null;
  if (!win.isVisible()) win.showInactive();
  win.setAlwaysOnTop(true, 'floating');
  win.webContents.send('pet:visibility', true);
  startPetCursorTracking();
  return win;
}

function hidePet() {
  petHideEpoch += 1;
  hidePetInput();
  stopPetCursorTracking();
  if (petWindow && !petWindow.isDestroyed()) {
    stopPetDrag();
    if (petWindow.isVisible()) petWindow.hide();
    petWindow.webContents.send('pet:visibility', false);
  }
}

function inputBoundsForDisplay() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { workArea } = display;
  return {
    x: Math.round(workArea.x + (workArea.width - PET_INPUT_WIDTH) / 2),
    y: Math.round(workArea.y + Math.min(150, Math.max(64, workArea.height * 0.12))),
    width: PET_INPUT_WIDTH,
    height: PET_INPUT_HEIGHT,
  };
}

async function ensurePetInputWindow() {
  if (petInputWindow && !petInputWindow.isDestroyed()) return petInputWindow;
  if (petInputCreating) return petInputCreating;
  if (!localOrigin) throw new Error('local server is not ready');
  petInputCreating = (async () => {
    const win = new BrowserWindow({
      ...inputBoundsForDisplay(),
      title: APP_NAME,
      icon: iconPath,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: path.join(here, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    petInputWindow = win;
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    secureWindowContents(win, localOrigin);
    win.on('blur', () => {
      if (win.isDestroyed() || !win.isVisible()) return;
      if (Date.now() - petInputShownAt < 150) return;
      requestPetInputClose();
    });
    win.on('closed', () => {
      if (petInputWindow === win) petInputWindow = null;
    });
    try {
      await win.loadURL(`${server.url}/pet-input.html`);
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
    return win;
  })();
  try {
    return await petInputCreating;
  } finally {
    petInputCreating = null;
  }
}

function clearPetInputCloseTimer() {
  if (!petInputCloseTimer) return;
  clearTimeout(petInputCloseTimer);
  petInputCloseTimer = null;
}

/** 立即隐藏输入窗（桌宠整体收起、退出等不需要动画的路径）。 */
function hidePetInput() {
  petInputHideEpoch += 1;
  clearPetInputCloseTimer();
  petInputClosing = false;
  if (petInputWindow && !petInputWindow.isDestroyed() && petInputWindow.isVisible()) petInputWindow.hide();
}

/** 让渲染进程先播完退场动画再隐藏；渲染进程没响应时兜底直接隐藏。 */
function requestPetInputClose() {
  const win = petInputWindow;
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  if (petInputClosing) return;
  petInputClosing = true;
  win.webContents.send('pet:input-closing');
  clearPetInputCloseTimer();
  petInputCloseTimer = setTimeout(() => {
    petInputCloseTimer = null;
    hidePetInput();
  }, PET_INPUT_CLOSE_MS);
}

async function openPetInput() {
  if (!petAllowed()) return false;
  if (petInputWindow && !petInputWindow.isDestroyed() && petInputWindow.isVisible()) {
    requestPetInputClose();
    return false;
  }
  const inputEpoch = petInputHideEpoch;
  const pet = await showPet();
  if (!pet) return false;
  let input;
  try {
    input = await ensurePetInputWindow();
  } catch (error) {
    console.error('[dsh-desktop-bot] failed to open pet input:', error?.message ?? error);
    return false;
  }
  if (inputEpoch !== petInputHideEpoch || !petAllowed()) return false;
  if (input.isVisible()) {
    hidePetInput();
    return false;
  }
  input.setBounds(inputBoundsForDisplay());
  petInputShownAt = Date.now();
  clearPetInputCloseTimer();
  petInputClosing = false;
  input.show();
  input.focus();
  // 页面还没加载完时 send 会被丢掉，补一次以免输入栏停在不可见的初始态。
  if (input.webContents.isLoading()) input.webContents.once('did-finish-load', () => {
    if (!input.isDestroyed() && input.isVisible()) input.webContents.send('pet:input-shown');
  });
  else input.webContents.send('pet:input-shown');
  return true;
}

function destroyPetWindows() {
  stopPetDrag();
  stopPetCursorTracking();
  clearPetInputCloseTimer();
  petInputClosing = false;
  if (petInputWindow && !petInputWindow.isDestroyed()) petInputWindow.destroy();
  petInputWindow = null;
  if (petWindow && !petWindow.isDestroyed()) petWindow.destroy();
  petWindow = null;
}

async function openWorkspaceFromPet() {
  hidePetInput();
  try {
    await openMainWindow(localOrigin);
    hidePet();
  } catch (error) {
    console.error('[dsh-desktop-bot] failed to reopen workspace:', error?.message ?? error);
  }
}

function ensureTray() {
  if (tray) return;
  try {
    tray = new Tray(iconPath);
    tray.setToolTip(APP_NAME);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开工作台', click: () => void openWorkspaceFromPet() },
      { label: '全局输入（Ctrl+Shift+Space）', click: () => void openPetInput() },
      { type: 'separator' },
      { label: '退出 DSH Desktop Bot', click: () => app.quit() },
    ]));
    tray.on('click', () => void openWorkspaceFromPet());
  } catch (error) {
    tray = null;
    console.warn('[dsh-desktop-bot] failed to create tray icon:', error?.message ?? error);
  }
}

function destroyTray() {
  if (!tray) return;
  tray.destroy();
  tray = null;
}

function popupPetMenu(win) {
  const menu = Menu.buildFromTemplate([
    { label: '打开工作台', click: () => void openWorkspaceFromPet() },
    { label: '全局输入（Ctrl+Shift+Space）', click: () => void openPetInput() },
    { type: 'separator' },
    { label: '退出 DSH Desktop Bot', click: () => app.quit() },
  ]);
  menu.popup({ window: win });
}

let petShortcutRegistered = false;

function registerPetShortcut() {
  if (petShortcutRegistered) return;
  try {
    const ok = globalShortcut.register(PET_SHORTCUT, () => void openPetInput());
    if (ok) {
      petShortcutRegistered = true;
      console.log('[dsh-desktop-bot] desktop pet shortcut ready: Ctrl+Shift+Space');
    }
    else console.warn('[dsh-desktop-bot] desktop pet shortcut unavailable: Ctrl+Shift+Space');
  } catch (error) {
    console.warn('[dsh-desktop-bot] failed to register desktop pet shortcut:', error?.message ?? error);
  }
}

function unregisterPetShortcut() {
  if (!petShortcutRegistered) return;
  try {
    globalShortcut.unregister(PET_SHORTCUT);
  } catch (error) {
    console.warn('[dsh-desktop-bot] failed to unregister desktop pet shortcut:', error?.message ?? error);
  } finally {
    petShortcutRegistered = false;
  }
}

/**
 * 设置里的「桌宠模式」开关即时生效：开启时创建托盘、注册全局输入快捷键；
 * 关闭时销毁托盘、撤销快捷键并关掉桌宠 / 全局输入窗口。
 */
function syncPetFeatureAvailability() {
  if (petAllowed()) {
    ensureTray();
    registerPetShortcut();
    return;
  }
  destroyTray();
  unregisterPetShortcut();
  destroyPetWindows();
}

function registerPetIpc() {
  ipcMain.on('pet:drag-begin', (event) => {
    const win = petWindowFromEvent(event);
    if (!win) return;
    stopPetDrag();
    const bounds = win.getBounds();
    const start = screen.getCursorScreenPoint();
    let last = { x: bounds.x, y: bounds.y };
    const timer = setInterval(() => {
      if (!petDrag || petDrag.timer !== timer || win.isDestroyed()) return;
      const cursor = screen.getCursorScreenPoint();
      const next = clampPetPosition(
        bounds.x + cursor.x - start.x,
        bounds.y + cursor.y - start.y,
        bounds.width,
        bounds.height,
      );
      if (next.x === last.x && next.y === last.y) return;
      win.setPosition(next.x, next.y, false);
      last = next;
    }, 16);
    petDrag = { win, timer };
  });
  ipcMain.on('pet:drag-end', (event) => {
    if (!petWindowFromEvent(event)) return;
    stopPetDrag();
    void savePetAnchor();
  });
  ipcMain.on('pet:set-interactive', (event, interactive) => {
    const win = petWindowFromEvent(event);
    if (!win) return;
    // 窗口固定高度后，形象上方的透明区域不该挡住桌面：只有指针在形象 / 回复区上时才接收点击。
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  });
  ipcMain.on('pet:open-menu', (event) => {
    const win = petWindowFromEvent(event);
    if (win) popupPetMenu(win);
  });
  ipcMain.on('pet:open-workspace', (event) => {
    if (!petWindowFromEvent(event)) return;
    void openWorkspaceFromPet();
  });
  ipcMain.on('pet:open-external', (event, url) => {
    if (!petWindowFromEvent(event)) return;
    // 只放行 http / https / mailto，和工作台里的外链规则一致。
    if (!isAllowedExternalUrl(url)) return;
    void shell.openExternal(url);
  });
  ipcMain.on('pet:input-close', (event) => {
    if (!petInputWindow || petInputWindow.isDestroyed()) return;
    if (BrowserWindow.fromWebContents(event.sender) === petInputWindow) hidePetInput();
  });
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

/* ---------------- 自动更新 ---------------- */

const updateLogger = {
  info: (...args) => safeLog('log', args),
  warn: (...args) => safeLog('warn', args),
  error: (...args) => safeLog('error', args),
  debug: (...args) => safeLog('debug', args),
};

function safeLog(level, args) {
  try {
    console[level]('[updater]', ...args);
  } catch {
    // 日志管道已关闭时不再把主进程带崩。
  }
}

function broadcastUpdateState(state) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('update:state', state);
  }
}

/** 从更新通知打开「设置 → 关于」。 */
function revealUpdateSettings() {
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once('did-finish-load', () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ui:open-settings', 'about');
      });
    } else {
      mainWindow.webContents.send('ui:open-settings', 'about');
    }
  };
  void openWorkspaceFromPet().finally(send);
}

function notifyUpdateDownloaded(state) {
  if (!Notification?.isSupported?.()) return;
  try {
    const label = state?.version ? `v${state.version}` : '新版本';
    const notification = new Notification({
      title: 'DSH Desktop Bot 更新已下载',
      body: `${label} 已下载，退出应用时会自动安装；点击查看并立即重启安装。`,
    });
    notification.on('click', () => revealUpdateSettings());
    notification.show();
  } catch (error) {
    console.warn('[dsh-desktop-bot] update notification failed:', error?.message ?? error);
  }
}

function initUpdater() {
  if (updateController) return updateController;
  try {
    const { autoUpdater } = require('electron-updater');
    updateController = createUpdateController({
      autoUpdater,
      app,
      onState: (state) => broadcastUpdateState(state),
      onDownloaded: (state) => notifyUpdateDownloaded(state),
      beforeInstall: shutdown.prepare,
      logger: updateLogger,
    });
    updateController.bind();
  } catch (error) {
    console.error('[dsh-desktop-bot] failed to initialize updater:', error?.message ?? error);
    updateController = null;
  }
  return updateController;
}

function registerUpdateIpc() {
  ipcMain.handle('update:get-state', () => updateController?.getState() ?? null);
  ipcMain.handle('update:check', () => updateController?.checkForUpdates() ?? null);
  ipcMain.handle('update:install', async () => {
    if (!updateController) return { ok: false, error: '更新模块未初始化' };
    const result = await updateController.installUpdate();
    if (!result.ok && isQuitting) {
      dialog.showErrorBox('更新安装失败', result.error);
      app.relaunch();
      void shutdown.requestQuit();
    }
    return result;
  });
}

async function boot() {
  const { startServer } = await import(pathToFileURL(path.join(repoRoot, 'app', 'server.mjs')).href);
  const appData = app.getPath('appData');
  const dataOverride = process.env.CLAW_UI_DATA ? path.resolve(process.env.CLAW_UI_DATA) : null;
  const dataDir = dataOverride ?? path.join(appData, APP_NAME, 'data');
  app.setPath('userData', dataOverride ? path.join(dataOverride, '.electron-user-data') : path.join(appData, APP_NAME));

  // 任务栏图标按 appId 归组；图标文件在 build/icon.ico（由 source-icon.png 生成）。
  app.setAppUserModelId(APP_ID);

  if (isQuitting) return;
  serverStarting = startServer({
    port: 0,
    mock: process.env.CLAW_MOCK === '1',
    mockMode: process.env.CLAW_MOCK_MODE,
    dataDir,
    log: false,
    onSettingsChanged: () => syncPetFeatureAvailability(),
  });
  server = await serverStarting;
  serverStarting = null;
  if (isQuitting) return;
  localOrigin = new URL(server.url).origin;
  appDataDir = dataDir;
  registerPetIpc();
  initUpdater();
  registerUpdateIpc();
  const refreshPetTracking = () => {
    if (!gazeTimer) return;
    stopPetCursorTracking();
    startPetCursorTracking();
  };
  screen.on('display-added', refreshPetTracking);
  screen.on('display-removed', refreshPetTracking);
  screen.on('display-metrics-changed', refreshPetTracking);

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
      hidePetInput();
      hidePet();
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
      syncPetFeatureAvailability();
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
    await shutdown.requestQuit();
  }
}

app.whenReady().then(boot).catch(async (error) => {
  console.error('[dsh-desktop-bot] failed to start:', error);
  await shutdown.requestQuit();
});

app.on('window-all-closed', () => {
  void shutdown.requestQuit();
});

app.on('before-quit', shutdown.beforeQuit);

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
