/**
 * 自动更新控制器：把 electron-updater 的事件整理成 UI 可直接渲染的状态。
 *
 * 设计约定：
 * - 应用层自动检查、自动下载；下载完成后默认在退出时自动安装，也可由用户点击「重启安装」。
 * - 未打包的开发环境 / CLAW_DISABLE_UPDATE=1 时不发网络请求，状态显示为 disabled。
 * - CLAW_UPDATE_URL 可覆盖 app-update.yml 里的更新源，主要给测试和内部镜像使用；
 *   默认走 electron-builder 写入的 GitHub provider（private 仓库需要 GH_TOKEN）。
 */
'use strict';

const UPDATE_STATUS = Object.freeze({
  DISABLED: 'disabled',
  IDLE: 'idle',
  CHECKING: 'checking',
  AVAILABLE: 'available',
  DOWNLOADING: 'downloading',
  DOWNLOADED: 'downloaded',
  NOT_AVAILABLE: 'not-available',
  ERROR: 'error',
  INSTALLING: 'installing',
});

function formatUpdateError(error) {
  const raw = typeof error === 'string' ? error : error?.message ?? String(error ?? '');
  const text = raw.replace(/\s+/g, ' ').trim();
  return (text || '未知错误').slice(0, 500);
}

function normalizePercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(100, Math.round(number)));
}

/**
 * @param {object} options
 * @param {import('electron-updater').AppUpdater} options.autoUpdater electron-updater 的 autoUpdater（测试可注入 fake）
 * @param {{ isPackaged?: boolean, getVersion?: () => string }} options.app Electron app 对象
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(state: object) => void} [options.onState]
 * @param {(state: object, info?: object) => void} [options.onDownloaded]
 * @param {{ info: Function, warn: Function, error: Function, debug?: Function } | null} [options.logger]
 */
function createUpdateController(options = {}) {
  const {
    autoUpdater,
    app,
    env = process.env,
    onState = () => {},
    onDownloaded = null,
    beforeInstall = null,
    logger = null,
  } = options;

  if (!autoUpdater || typeof autoUpdater.on !== 'function') {
    throw new TypeError('createUpdateController requires an autoUpdater event emitter');
  }

  const packaged = Boolean(app?.isPackaged);
  const disabledByEnv = env.CLAW_DISABLE_UPDATE === '1';
  const feedUrl = typeof env.CLAW_UPDATE_URL === 'string' && env.CLAW_UPDATE_URL.trim()
    ? env.CLAW_UPDATE_URL.trim()
    : null;
  const canCheck = packaged && !disabledByEnv;
  const currentVersion = typeof app?.getVersion === 'function' ? String(app.getVersion() ?? '') : '';
  let bound = false;
  let checkPromise = null;
  let installRequested = false;
  let state = {
    status: canCheck ? UPDATE_STATUS.IDLE : UPDATE_STATUS.DISABLED,
    currentVersion,
    version: null,
    percent: null,
    transferred: null,
    total: null,
    error: null,
    packaged,
    canCheck,
    feed: feedUrl ? 'custom' : 'github',
    checkedAt: null,
  };

  function getState() {
    return { ...state };
  }

  function setState(patch) {
    state = { ...state, ...patch };
    try {
      onState(getState());
    } catch (error) {
      logger?.warn?.('[updater] state listener failed:', error?.message ?? error);
    }
    return getState();
  }

  function configure() {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    if (logger) autoUpdater.logger = logger;
    if (feedUrl && typeof autoUpdater.setFeedURL === 'function') {
      autoUpdater.setFeedURL(feedUrl);
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    configure();

    autoUpdater.on('checking-for-update', () => {
      setState({
        status: UPDATE_STATUS.CHECKING,
        version: null,
        percent: null,
        transferred: null,
        total: null,
        error: null,
      });
    });

    autoUpdater.on('update-available', (info) => {
      const version = typeof info?.version === 'string' ? info.version : state.version;
      const autoDownload = autoUpdater.autoDownload !== false;
      setState({
        status: autoDownload ? UPDATE_STATUS.DOWNLOADING : UPDATE_STATUS.AVAILABLE,
        version,
        percent: autoDownload ? 0 : null,
        transferred: autoDownload ? 0 : null,
        total: null,
        error: null,
      });
    });

    autoUpdater.on('download-progress', (progress = {}) => {
      setState({
        status: UPDATE_STATUS.DOWNLOADING,
        percent: normalizePercent(progress.percent),
        transferred: Number.isFinite(progress.transferred) ? progress.transferred : state.transferred,
        total: Number.isFinite(progress.total) ? progress.total : state.total,
        error: null,
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      const version = typeof info?.version === 'string' ? info.version : state.version;
      const next = setState({
        status: UPDATE_STATUS.DOWNLOADED,
        version,
        percent: 100,
        error: null,
        checkedAt: new Date().toISOString(),
      });
      if (typeof onDownloaded === 'function') {
        try {
          onDownloaded(next, info);
        } catch (error) {
          logger?.warn?.('[updater] downloaded listener failed:', error?.message ?? error);
        }
      }
    });

    autoUpdater.on('update-not-available', () => {
      setState({
        status: UPDATE_STATUS.NOT_AVAILABLE,
        version: null,
        percent: null,
        transferred: null,
        total: null,
        error: null,
        checkedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('error', (error) => {
      setState({
        status: UPDATE_STATUS.ERROR,
        error: formatUpdateError(error),
        percent: null,
        transferred: null,
        total: null,
        checkedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('update-cancelled', () => {
      if (state.status === UPDATE_STATUS.DOWNLOADING) {
        setState({ status: UPDATE_STATUS.IDLE, percent: null, transferred: null, total: null });
      }
    });
  }

  /**
   * 手动/自动检查更新。自动下载打开时，update-available 后由 electron-updater 继续下载。
   */
  function checkForUpdates() {
    bind();
    if (!state.canCheck) return Promise.resolve(getState());
    if (state.status === UPDATE_STATUS.DOWNLOADED || state.status === UPDATE_STATUS.INSTALLING) {
      return Promise.resolve(getState());
    }
    if (checkPromise) return checkPromise;

    checkPromise = (async () => {
      setState({
        status: UPDATE_STATUS.CHECKING,
        version: null,
        percent: null,
        transferred: null,
        total: null,
        error: null,
      });
      try {
        await autoUpdater.checkForUpdates();
      } catch (error) {
        if (state.status !== UPDATE_STATUS.ERROR) {
          setState({
            status: UPDATE_STATUS.ERROR,
            error: formatUpdateError(error),
            percent: null,
            transferred: null,
            total: null,
            checkedAt: new Date().toISOString(),
          });
        }
      } finally {
        checkPromise = null;
        // 正常情况下 electron-updater 会先派发 update-available / update-not-available / error。
        // 如果什么事件都没来，不要把状态永远停在 checking。
        if (state.status === UPDATE_STATUS.CHECKING) {
          setState({
            status: UPDATE_STATUS.ERROR,
            error: '未获取到更新检查结果',
            checkedAt: new Date().toISOString(),
          });
        }
      }
      return getState();
    })();
    return checkPromise;
  }

  /**
   * 启动时自动检查；只从 idle 状态触发，避免打开工作台等操作反复请求。
   */
  function autoCheck() {
    bind();
    if (!state.canCheck || state.status !== UPDATE_STATUS.IDLE) return Promise.resolve(getState());
    return checkForUpdates();
  }

  /**
   * 静默安装已下载的更新并重启应用。只应在 update-downloaded 之后调用。
   */
  async function installUpdate() {
    bind();
    if (state.status !== UPDATE_STATUS.DOWNLOADED) {
      return { ok: false, error: '更新尚未下载完成' };
    }
    if (installRequested) return { ok: true };
    installRequested = true;
    setState({ status: UPDATE_STATUS.INSTALLING, error: null });
    try {
      await beforeInstall?.();
      // NSIS: 静默安装，安装完成后强制重新启动应用。
      autoUpdater.quitAndInstall(true, true);
    } catch (error) {
      installRequested = false;
      const message = formatUpdateError(error);
      setState({ status: UPDATE_STATUS.ERROR, error: message, checkedAt: new Date().toISOString() });
      return { ok: false, error: message };
    }
    // electron-updater 的同步错误会通过 error 事件派发；此时把安装状态退回去。
    if (state.status === UPDATE_STATUS.ERROR) {
      installRequested = false;
      return { ok: false, error: state.error };
    }
    return { ok: true };
  }

  return {
    bind,
    getState,
    autoCheck,
    checkForUpdates,
    installUpdate,
  };
}

module.exports = {
  UPDATE_STATUS,
  createUpdateController,
  formatUpdateError,
  normalizePercent,
};
