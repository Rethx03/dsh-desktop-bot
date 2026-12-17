import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createUpdateController, UPDATE_STATUS } = require('../../electron/update-controller.cjs');

class FakeUpdater extends EventEmitter {
  constructor() {
    super();
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.allowPrerelease = true;
    this.allowDowngrade = true;
    this.calls = 0;
    this.feedUrl = null;
    this.quitArgs = null;
    this.available = null;
    this.checkError = null;
    this.installError = null;
    this.emitEvents = true;
  }

  setFeedURL(url) {
    this.feedUrl = url;
  }

  async checkForUpdates() {
    this.calls += 1;
    if (!this.emitEvents) return null;
    this.emit('checking-for-update');
    if (this.checkError) {
      this.emit('error', this.checkError);
      throw this.checkError;
    }
    if (this.available) {
      this.emit('update-available', { version: this.available });
      this.emit('download-progress', { percent: 42.4, transferred: 42, total: 100 });
      this.emit('update-downloaded', { version: this.available });
    } else {
      this.emit('update-not-available', { version: '0.1.5' });
    }
    return null;
  }

  quitAndInstall(...args) {
    this.quitArgs = args;
    if (this.installError) throw this.installError;
  }
}

function setup({ packaged = true, version = '0.1.5', env = {}, beforeInstall } = {}) {
  const updater = new FakeUpdater();
  const states = [];
  const downloaded = [];
  const app = { isPackaged: packaged, getVersion: () => version };
  const controller = createUpdateController({
    autoUpdater: updater,
    app,
    env,
    beforeInstall,
    onState: (state) => states.push(state),
    onDownloaded: (state) => downloaded.push(state),
  });
  return { updater, states, downloaded, controller };
}

test('自动更新：发现新版本后自动下载并记录进度，安装时静默重启', async () => {
  const { updater, states, downloaded, controller } = setup();
  updater.available = '0.2.0';
  assert.deepEqual(
    { status: controller.getState().status, canCheck: controller.getState().canCheck, version: controller.getState().currentVersion },
    { status: UPDATE_STATUS.IDLE, canCheck: true, version: '0.1.5' },
  );

  const state = await controller.autoCheck();
  assert.equal(updater.calls, 1);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(state.status, UPDATE_STATUS.DOWNLOADED);
  assert.equal(state.version, '0.2.0');
  assert.equal(state.percent, 100);
  assert.equal(downloaded.length, 1);
  const statuses = states.map((item) => item.status);
  assert.ok(statuses.includes(UPDATE_STATUS.CHECKING));
  assert.ok(statuses.includes(UPDATE_STATUS.DOWNLOADING));
  assert.ok(statuses.includes(UPDATE_STATUS.DOWNLOADED));
  assert.ok(states.some((item) => item.status === UPDATE_STATUS.DOWNLOADING && item.percent === 42));

  const result = await controller.installUpdate();
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(updater.quitArgs, [true, true], 'NSIS 静默安装并重启');
  assert.equal(controller.getState().status, UPDATE_STATUS.INSTALLING);
});

test('自动更新：没有新版本时显示已是最新，安装请求被拒绝', async () => {
  const { updater, controller } = setup();
  const state = await controller.autoCheck();
  assert.equal(state.status, UPDATE_STATUS.NOT_AVAILABLE);
  assert.equal(state.version, null);
  assert.equal(state.error, null);
  assert.equal((await controller.installUpdate()).ok, false);
  assert.equal(updater.quitArgs, null);
});

test('自动更新：检查失败保留错误信息，不把异常抛给调用方', async () => {
  const { updater, controller } = setup();
  updater.checkError = new Error('network unavailable');
  const state = await controller.autoCheck();
  assert.equal(state.status, UPDATE_STATUS.ERROR);
  assert.match(state.error, /network unavailable/);
  assert.equal((await controller.installUpdate()).ok, false);
});

test('自动更新：electron-updater 没有派发任何结果时不会卡在 checking', async () => {
  const { updater, controller } = setup();
  updater.emitEvents = false;
  const state = await controller.autoCheck();
  assert.equal(state.status, UPDATE_STATUS.ERROR);
  assert.match(state.error, /未获取到更新检查结果/);
});

test('自动更新：未打包的开发环境不检查更新', async () => {
  const { updater, controller } = setup({ packaged: false });
  const state = controller.getState();
  assert.equal(state.status, UPDATE_STATUS.DISABLED);
  assert.equal(state.canCheck, false);
  await controller.autoCheck();
  await controller.checkForUpdates();
  assert.equal(updater.calls, 0);
  assert.equal((await controller.installUpdate()).ok, false);
});

test('自动更新：CLAW_UPDATE_URL 覆盖更新源，CLAW_DISABLE_UPDATE 可关闭检查', async () => {
  const custom = setup({ env: { CLAW_UPDATE_URL: 'https://updates.example.test/win' } });
  await custom.controller.autoCheck();
  assert.equal(custom.updater.feedUrl, 'https://updates.example.test/win');
  assert.equal(custom.controller.getState().feed, 'custom');
  assert.equal(custom.updater.calls, 1);

  const disabled = setup({ env: { CLAW_DISABLE_UPDATE: '1' } });
  assert.equal(disabled.controller.getState().status, UPDATE_STATUS.DISABLED);
  await disabled.controller.autoCheck();
  assert.equal(disabled.updater.calls, 0);
});

test('自动更新：安装器启动失败时回到错误状态', async () => {
  const { updater, controller } = setup();
  updater.available = '0.2.0';
  await controller.autoCheck();
  updater.installError = new Error('installer launch failed');
  const result = await controller.installUpdate();
  assert.equal(result.ok, false);
  assert.match(result.error, /installer launch failed/);
  assert.equal(controller.getState().status, UPDATE_STATUS.ERROR);
});

test('更新安装器等待服务关闭后才启动', async () => {
  const close = Promise.withResolvers();
  const { updater, controller } = setup({ beforeInstall: () => close.promise });
  updater.available = '0.2.0';
  await controller.autoCheck();
  const result = controller.installUpdate();
  assert.equal(updater.quitArgs, null);
  close.resolve();
  assert.deepEqual(await result, { ok: true });
  assert.deepEqual(updater.quitArgs, [true, true]);
});
