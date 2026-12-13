/**
 * Electron 壳：无边框窗口 + 本地服务。
 *
 * 环境变量：
 *   CLAW_MOCK=1                 使用 mock runtime
 *   CLAW_CAPTURE=<png 路径>      加载完成后截图并退出（用于验收，无需人工截屏）
 *   CLAW_CAPTURE_DELAY=ms       截图前等待（默认 2500）
 *   CLAW_UI_DATA=<目录>          设置与事件目录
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
const iconPath = path.join(repoRoot, 'build', 'icon.ico');
const capturePath = process.env.CLAW_CAPTURE;
const captureDelay = Number(process.env.CLAW_CAPTURE_DELAY ?? 2500);

let server = null;
let window = null;

async function shutdown() {
  try {
    await server?.close();
  } finally {
    app.quit();
  }
}

async function boot() {
  const { startServer } = await import(pathToFileURL(path.join(repoRoot, 'app', 'server.mjs')).href);

  // 任务栏图标按 appId 归组；图标文件在 build/icon.ico（由 source-icon.png 生成）。
  app.setAppUserModelId('com.claw.desktop');

  server = await startServer({
    port: 0,
    mock: process.env.CLAW_MOCK === '1',
    mockMode: process.env.CLAW_MOCK_MODE,
    dataDir: process.env.CLAW_UI_DATA,
    log: false,
  });

  window = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#08080a',
    icon: iconPath,
    frame: false,
    show: false,
    title: 'Claw',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  ipcMain.on('win:minimize', () => window?.minimize());
  ipcMain.on('win:maximize', () => {
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.on('win:close', () => window?.close());
  ipcMain.handle('dialog:choose-directory', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '选择工作区目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  // 消息里的链接交给系统浏览器；只放行网页与邮件协议，其余一律拒绝。
  ipcMain.handle('shell:open-external', async (_event, url) => {
    if (typeof url !== 'string' || !/^(https?:|mailto:)/i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { window = null; });
  await window.loadURL(server.url + (process.env.CLAW_URL_SUFFIX ?? ''));

  if (process.env.CLAW_CAPTURE_JS) {
    // 等页面完成启动（绑定事件、加载状态）再执行，否则点击会打在未绑定的按钮上。
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.CLAW_CAPTURE_JS_DELAY ?? 1200)));
    try {
      const result = await window.webContents.executeJavaScript(process.env.CLAW_CAPTURE_JS);
      if (process.env.CLAW_CAPTURE_JS_DEBUG) console.log('[capture-js]', JSON.stringify(result));
    } catch (error) {
      console.error('[capture-js] failed:', error?.message ?? error);
      throw error;
    }
  }

  if (capturePath) {
    const icon = nativeImage.createFromPath(iconPath);
    console.log(`[claw] icon empty=${icon.isEmpty()} size=${JSON.stringify(icon.getSize())}`);
    await new Promise((resolve) => setTimeout(resolve, captureDelay));
    const image = await window.webContents.capturePage();
    await writeFile(capturePath, image.toPNG());
    console.log(`[claw] captured ${capturePath}`);
    await shutdown();
  }
}

app.whenReady().then(boot).catch(async (error) => {
  console.error('[claw] failed to start:', error);
  await shutdown();
});

app.on('window-all-closed', () => {
  void shutdown();
});

app.on('before-quit', () => {
  if (server) void server.close().catch(() => {});
  server = null;
});
