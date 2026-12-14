import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APP_NAME,
  DEFAULT_WORKSPACE_DIRNAME,
  defaultDataDir,
  defaultWorkspace,
  platformAppDataRoot,
} from '../../src/core/paths.js';

test('默认工作区和数据目录都落在用户目录下', () => {
  const homedir = path.join(os.tmpdir(), 'fake-home');
  assert.equal(APP_NAME, 'DSH Desktop Bot');
  assert.equal(DEFAULT_WORKSPACE_DIRNAME, '.dsh-desktop-bot-worker');
  assert.equal(defaultWorkspace({ homedir }), path.join(homedir, DEFAULT_WORKSPACE_DIRNAME));
  assert.equal(defaultWorkspace({ homedir }), path.join(homedir, '.dsh-desktop-bot-worker'));

  if (process.platform === 'win32') {
    const env = { APPDATA: path.join(homedir, 'AppData', 'Roaming') };
    assert.equal(platformAppDataRoot({ env, homedir, platform: 'win32' }), env.APPDATA);
    assert.equal(defaultDataDir({ env, homedir, platform: 'win32' }), path.join(env.APPDATA, APP_NAME, 'data'));
  } else if (process.platform === 'darwin') {
    assert.equal(platformAppDataRoot({ homedir, platform: 'darwin' }), path.join(homedir, 'Library', 'Application Support'));
    assert.equal(defaultDataDir({ homedir, platform: 'darwin' }), path.join(homedir, 'Library', 'Application Support', APP_NAME, 'data'));
  } else {
    const env = { XDG_CONFIG_HOME: path.join(homedir, '.config-custom') };
    assert.equal(platformAppDataRoot({ env, homedir, platform: 'linux' }), env.XDG_CONFIG_HOME);
    assert.equal(defaultDataDir({ env, homedir, platform: 'linux' }), path.join(env.XDG_CONFIG_HOME, APP_NAME, 'data'));
  }
});
