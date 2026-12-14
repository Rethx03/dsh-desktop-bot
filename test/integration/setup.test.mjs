import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DSH_CLI_PARTS, DSH_CMD_PARTS, DSH_EXE_NAME, RUNTIME_PACKAGE } from '../../src/core/dsh-discovery.js';
import { APP_NAME, DEFAULT_WORKSPACE_DIRNAME, defaultWorkspace } from '../../src/core/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const serverPath = path.join(repoRoot, 'app', 'server.mjs');

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function fakeDshInstall(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, ...DSH_CLI_PARTS)), { recursive: true });
  await writeFile(path.join(root, DSH_EXE_NAME), '');
  await writeFile(path.join(root, ...DSH_CLI_PARTS), '');
  await mkdir(path.dirname(path.join(root, ...DSH_CMD_PARTS)), { recursive: true });
  await writeFile(path.join(root, ...DSH_CMD_PARTS), '');
  return root;
}

async function fakeDshProfile(t, name = 'clawdev') {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const profileDir = path.join(dshHome, 'profiles', name);
  await mkdir(path.join(profileDir, 'node_modules', ...RUNTIME_PACKAGE.split('/')), { recursive: true });
  await writeFile(
    path.join(profileDir, 'package.json'),
    JSON.stringify({
      name: `dsh-profile-${name}`,
      private: true,
      dependencies: { [RUNTIME_PACKAGE]: 'link:runtime' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', RUNTIME_PACKAGE] } },
    }),
  );
  return dshHome;
}

async function waitForServer(base, child, logs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/state`);
      if (response.ok) return response.json();
    } catch {
      // 服务还没起来
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server did not start:\n${logs.join('')}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
  });
}

async function startSetupServer(t, { root, dshHome, dataDir }) {
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLAW_MOCK: '1',
      CLAW_REQUIRE_SETUP: '1',
      CLAW_UI_PORT: String(port),
      CLAW_UI_DATA: dataDir,
      CLAW_DSH_ROOT: root,
      DSH_HOME: dshHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()));
  t.after(() => stopChild(child));
  const base = `http://127.0.0.1:${port}`;
  const state = await waitForServer(base, child, logs);
  return { base, child, logs, dataDir, state };
}

async function getJson(base, pathname, options) {
  const response = await fetch(`${base}${pathname}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const body = await response.json();
  assert.ok(response.ok, `${pathname} -> ${response.status} ${JSON.stringify(body)}`);
  return body;
}

test('首次启动引导：探测 DSH、校验 profile、完成初始化并进入工作台', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await fakeDshProfile(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-workspace-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const { base, state: initial } = await startSetupServer(t, { root, dshHome, dataDir });
  assert.equal(initial.appName, APP_NAME);
  assert.equal(initial.setup.required, true);
  assert.equal(initial.setup.dataDir, dataDir);
  assert.deepEqual(initial.conversations, []);
  assert.ok(path.isAbsolute(initial.workspace));
  assert.ok(!initial.workspace.startsWith(repoRoot));
  assert.equal(initial.workspace, defaultWorkspace());
  assert.equal(path.basename(initial.workspace), DEFAULT_WORKSPACE_DIRNAME);

  const blocked = await fetch(`${base}/api/models`);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'CLAW_SETUP_REQUIRED');

  const detection = await getJson(base, '/api/setup/detect');
  assert.ok(detection.detected.some((item) => item.root === path.resolve(root)));
  assert.ok(detection.profiles.some((item) => item.name === 'clawdev' && item.ready));
  assert.equal(detection.defaults.installRoot, path.resolve(root));
  assert.equal(detection.defaults.profile, 'clawdev');
  assert.equal(detection.defaults.dataDir, dataDir);
  assert.equal(detection.defaults.workspace, initial.workspace);

  const badRoot = await fetch(`${base}/api/setup/probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: path.join(root, 'missing'), profile: 'clawdev' }),
  });
  assert.equal(badRoot.status, 400);
  assert.match((await badRoot.json()).error, /DSH 安装目录|DeepSeek Harness/);
  assert.equal((await getJson(base, '/api/state')).setup.required, true);

  const probe = await getJson(base, '/api/setup/probe', {
    method: 'POST',
    body: JSON.stringify({ installRoot: path.join(root, DSH_EXE_NAME), profile: 'clawdev' }),
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.installRoot, path.resolve(root));
  assert.equal(probe.providers[0].provider, 'mock');
  const model = { provider: probe.providers[0].provider, id: probe.providers[0].models[0].id };

  const insideRepo = await fetch(`${base}/api/setup/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: root, profile: 'clawdev', workspace: repoRoot }),
  });
  assert.equal(insideRepo.status, 400);
  assert.match((await insideRepo.json()).error, /源码仓库/);

  const insideRepoDotChild = await fetch(`${base}/api/setup/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      installRoot: root,
      profile: 'clawdev',
      workspace: path.join(repoRoot, '..cache'),
    }),
  });
  assert.equal(insideRepoDotChild.status, 400);
  assert.match((await insideRepoDotChild.json()).error, /源码仓库/);

  const completed = await getJson(base, '/api/setup/complete', {
    method: 'POST',
    body: JSON.stringify({
      installRoot: root,
      profile: 'clawdev',
      workspace,
      model,
      theme: 'light',
      permission: 'never',
      selfFeedback: { enabled: false },
    }),
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.state.setup.required, false);
  assert.equal(completed.state.settings.theme, 'light');
  assert.equal(completed.state.settings.permission, 'never');
  assert.equal(completed.state.settings.workspace, path.resolve(workspace));
  assert.equal(completed.state.settings.dsh.installRoot, path.resolve(root));
  assert.equal(completed.state.settings.dsh.profile, 'clawdev');
  assert.deepEqual(completed.state.settings.model, model);
  assert.equal(completed.state.runtime.installRoot, path.resolve(root));
  assert.equal(completed.state.runtime.profile, 'clawdev');

  const saved = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(saved.setup.completedAt.length > 0, true);
  assert.equal(saved.dsh.installRoot, path.resolve(root));
  assert.equal(saved.workspace, path.resolve(workspace));

  const { conversation } = await getJson(base, '/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'setup-ready' }),
  });
  assert.equal(conversation.cwd, path.resolve(workspace));
  const models = await getJson(base, '/api/models');
  assert.equal(models.providers[0].provider, 'mock');

  const reset = await getJson(base, '/api/setup/reset', { method: 'POST' });
  assert.equal(reset.state.setup.required, true);
  assert.equal((await getJson(base, '/api/state')).setup.required, true);
  assert.equal((await fetch(`${base}/api/models`)).status, 409);
});

test('初始化配置跨重启保留，不重复进入引导', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await fakeDshProfile(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-persist-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-persist-ws-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const first = await startSetupServer(t, { root, dshHome, dataDir });
  await getJson(first.base, '/api/setup/complete', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'clawdev', workspace }),
  });
  await stopChild(first.child);

  const second = await startSetupServer(t, { root, dshHome, dataDir });
  assert.equal(second.state.appName, APP_NAME);
  assert.equal(second.state.setup.required, false);
  assert.equal(second.state.settings.workspace, path.resolve(workspace));
  assert.equal(second.state.settings.dsh.installRoot, path.resolve(root));
  assert.ok(second.state.settings.setup.completedAt);
  const models = await getJson(second.base, '/api/models');
  assert.equal(models.providers[0].provider, 'mock');
});

test('profile 缺失时给出明确错误，不完成初始化', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-empty-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-missing-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-missing-ws-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const { base } = await startSetupServer(t, { root, dshHome, dataDir });
  const detection = await getJson(base, '/api/setup/detect');
  assert.equal(detection.profiles.some((item) => item.ready), false);
  const probe = await fetch(`${base}/api/setup/probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: root, profile: 'clawdev' }),
  });
  assert.equal(probe.status, 400);
  assert.match((await probe.json()).error, /Profile|profile/);
  const complete = await fetch(`${base}/api/setup/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: root, profile: 'clawdev', workspace }),
  });
  assert.equal(complete.status, 400);
  assert.equal((await getJson(base, '/api/state')).setup.required, true);
});
