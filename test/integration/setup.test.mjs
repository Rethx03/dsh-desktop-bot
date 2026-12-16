import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DSH_CLI_PARTS, DSH_CMD_PARTS, DSH_EXE_NAME, DSH_PNPM_ENTRY_PARTS, RUNTIME_PACKAGE } from '../../src/core/dsh-discovery.js';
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
  await mkdir(path.dirname(path.join(root, ...DSH_PNPM_ENTRY_PARTS)), { recursive: true });
  await writeFile(path.join(root, ...DSH_PNPM_ENTRY_PARTS), '');
  return root;
}

async function fakeRunnableDshInstall(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-root-runnable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostDir = path.join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host');
  await mkdir(path.join(hostDir, 'lib'), { recursive: true });
  await writeFile(path.join(hostDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop-host', type: 'commonjs' }));
  await copyFile(path.join(repoRoot, 'test', 'fixtures', 'fake-dsh-cli.cjs'), path.join(hostDir, 'lib', 'cli.js'));
  const cmdPath = path.join(root, ...DSH_CMD_PARTS);
  await mkdir(path.dirname(cmdPath), { recursive: true });
  await writeFile(cmdPath, '');
  const pnpmEntry = path.join(root, ...DSH_PNPM_ENTRY_PARTS);
  await mkdir(path.dirname(pnpmEntry), { recursive: true });
  await writeFile(pnpmEntry, '');
  const exe = path.join(root, DSH_EXE_NAME);
  try {
    await link(process.execPath, exe);
  } catch {
    await copyFile(process.execPath, exe);
    await chmod(exe, 0o755).catch(() => {});
  }
  return root;
}

async function writeFakeProfile(dshHome, name, {
  linkSpec = `link:${path.join(repoRoot, 'runtime')}`,
  bundles = ['@deepseek-ai/dsh-base', RUNTIME_PACKAGE],
  linked = true,
} = {}) {
  const profileDir = path.join(dshHome, 'profiles', name);
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: `dsh-profile-${name}`,
      private: true,
      dependencies: linkSpec ? { [RUNTIME_PACKAGE]: linkSpec } : {},
      dsh: { profile: { bundles } },
    }, null, 2)}\n`,
  );
  if (linked) await mkdir(path.join(profileDir, 'node_modules', ...RUNTIME_PACKAGE.split('/')), { recursive: true });
  return profileDir;
}

async function fakeDshProfile(t, name = 'clawdev', options) {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  await writeFakeProfile(dshHome, name, options);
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
  assert.equal(completed.state.settings.selfFeedback.enabled, true, '初始化请求也不能关闭自发反馈');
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

test('引导页一键安装 profile：创建专用 profile 后可直接探测并完成初始化', async (t) => {
  const root = await fakeRunnableDshInstall(t);
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-install-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-install-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-install-ws-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });

  const before = await getJson(base, '/api/setup/detect');
  assert.equal(before.profiles.some((item) => item.ready), false);

  const installed = await getJson(base, '/api/setup/install-profile', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'clawdev' }),
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.alreadyReady, false);
  assert.equal(installed.profile, 'clawdev');
  assert.equal(installed.profileInfo.ready, true);
  assert.equal(installed.detection.profiles.find((item) => item.name === 'clawdev')?.ready, true);

  const profilePkg = JSON.parse(await readFile(path.join(dshHome, 'profiles', 'clawdev', 'package.json'), 'utf8'));
  assert.ok(profilePkg.dependencies['@claw/dsh-runtime']);
  assert.ok(profilePkg.dsh.profile.bundles.includes('@claw/dsh-runtime'));

  const probe = await getJson(base, '/api/setup/probe', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'clawdev' }),
  });
  assert.equal(probe.providers[0].provider, 'mock');

  const completed = await getJson(base, '/api/setup/complete', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'clawdev', workspace }),
  });
  assert.equal(completed.state.setup.required, false);
  assert.equal(completed.state.runtime.profile, 'clawdev');

  const afterSetup = await fetch(`${base}/api/setup/install-profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: root, profile: 'another' }),
  });
  assert.equal(afterSetup.status, 409);
  assert.equal((await afterSetup.json()).code, 'CLAW_SETUP_NOT_REQUIRED');
});

test('引导页一键安装 profile：失败会清理半成品并可重试，错误信息指向真实原因', async (t) => {
  const root = await fakeRunnableDshInstall(t);
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-fail-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-fail-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });
  const post = (profile) => fetch(`${base}/api/setup/install-profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot: root, profile }),
  });

  const failed = await post('fail-claw');
  assert.equal(failed.status, 502);
  const failedBody = await failed.json();
  assert.match(failedBody.error, /simulated install failure/);
  assert.doesNotMatch(failedBody.error, /Done in/);
  assert.equal(failedBody.details?.rolledBack, false);
  assert.equal(existsSync(path.join(dshHome, 'profiles', 'fail-claw')), false);

  const partial = await post('flaky-claw');
  assert.equal(partial.status, 502);
  const partialBody = await partial.json();
  assert.match(partialBody.error, /simulated partial initialization failure/);
  assert.equal(partialBody.details?.rolledBack, true);
  assert.equal(existsSync(path.join(dshHome, 'profiles', 'flaky-claw')), false, '失败后应清理新建的半成品 profile');

  const retried = await getJson(base, '/api/setup/install-profile', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'flaky-claw' }),
  });
  assert.equal(retried.alreadyReady, false);
  assert.equal(retried.profileInfo.ready, true);
  assert.equal(existsSync(path.join(dshHome, 'profiles', 'flaky-claw', 'package.json')), true);
});

test('引导页一键安装 profile：可修复 runtime 指向其他副本、链接缺失或 bundle 缺失的 profile', async (t) => {
  const root = await fakeRunnableDshInstall(t);
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-repair-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const oldRuntime = await mkdtemp(path.join(os.tmpdir(), 'dsh-old-runtime-'));
  t.after(() => rm(oldRuntime, { recursive: true, force: true }));
  await writeFakeProfile(dshHome, 'oldtarget', { linkSpec: `link:${oldRuntime}` });
  await writeFakeProfile(dshHome, 'repairbot', { linked: false });
  await writeFakeProfile(dshHome, 'nobundle', { bundles: ['@deepseek-ai/dsh-base'] });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-repair-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });

  const before = await getJson(base, '/api/setup/detect');
  for (const name of ['oldtarget', 'repairbot', 'nobundle']) {
    const info = before.profiles.find((item) => item.name === name);
    assert.ok(info, `${name} 应出现在 profile 列表`);
    assert.equal(info.ready, false);
  }
  assert.match(before.profiles.find((item) => item.name === 'oldtarget').error, /其他安装副本/);
  assert.match(before.profiles.find((item) => item.name === 'nobundle').error, /runtime bundle/);

  const install = (profile) => getJson(base, '/api/setup/install-profile', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile }),
  });
  const oldTarget = await install('oldtarget');
  assert.equal(oldTarget.alreadyReady, false);
  assert.equal(oldTarget.profileInfo.ready, true);
  const oldPackage = JSON.parse(await readFile(path.join(dshHome, 'profiles', 'oldtarget', 'package.json'), 'utf8'));
  assert.ok(!oldPackage.dependencies['@claw/dsh-runtime'].includes(oldRuntime), '依赖应指向当前 runtime');

  const repaired = await install('repairbot');
  assert.equal(repaired.alreadyReady, false);
  assert.equal(repaired.profileInfo.ready, true);
  assert.ok(repaired.profileInfo.runtimeLinked);

  const noBundle = await install('nobundle');
  assert.equal(noBundle.alreadyReady, false);
  assert.equal(noBundle.profileInfo.ready, true);
  const noBundlePackage = JSON.parse(await readFile(path.join(dshHome, 'profiles', 'nobundle', 'package.json'), 'utf8'));
  assert.ok(noBundlePackage.dsh.profile.bundles.includes('@claw/dsh-runtime'), '安装后应补上 runtime bundle');
});

test('引导页一键安装 profile：保护已有 profile，拒绝保留名称与非法输入', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-protect-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const existingDir = path.join(dshHome, 'profiles', 'existing');
  await mkdir(existingDir, { recursive: true });
  const existingPackage = JSON.stringify({
    name: 'dsh-profile-existing',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app'] } },
  });
  await writeFile(path.join(existingDir, 'package.json'), existingPackage);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-protect-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });
  const post = (profile, installRoot = root) => fetch(`${base}/api/setup/install-profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installRoot, profile }),
  });

  const existing = await post('existing');
  assert.equal(existing.status, 409);
  assert.match((await existing.json()).error, /已存在|未安装/);
  assert.equal(await readFile(path.join(existingDir, 'package.json'), 'utf8'), existingPackage);

  const reserved = await post('desktop');
  assert.equal(reserved.status, 409);
  assert.match((await reserved.json()).error, /保留|desktop/);
  assert.equal(existsSync(path.join(dshHome, 'profiles', 'desktop')), false);

  for (const name of ['web', 'headless', 'acp', 'sdk', 'sdk-preset', 'sdk-minimal', 'cua-mcp']) {
    const template = await post(name);
    assert.equal(template.status, 409, `${name} 是 DSH 内置模板名`);
    assert.equal((await template.json()).code, 'PROFILE_TEMPLATE_NAME');
    assert.equal(existsSync(path.join(dshHome, 'profiles', name)), false);
  }

  const invalidName = await post('../escape');
  assert.equal(invalidName.status, 400);
  for (const name of ['node_modules', '-dash', '.hidden', 'desktop.', 'CON']) {
    const invalid = await post(name);
    assert.equal(invalid.status, 400, `${name} 不可用于新建`);
    assert.equal((await invalid.json()).code, 'INVALID_PROFILE_NAME');
    assert.equal(existsSync(path.join(dshHome, 'profiles', name)), false);
  }
  const invalidRoot = await post('newbot', path.join(root, 'missing'));
  assert.equal(invalidRoot.status, 400);
  const emptyRoot = await post('newbot', '');
  assert.equal(emptyRoot.status, 400);
  const incompleteRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-incomplete-root-'));
  t.after(() => rm(incompleteRoot, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(incompleteRoot, ...DSH_CLI_PARTS)), { recursive: true });
  await writeFile(path.join(incompleteRoot, DSH_EXE_NAME), '');
  await writeFile(path.join(incompleteRoot, ...DSH_CLI_PARTS), '');
  const incomplete = await post('newbot', incompleteRoot);
  assert.equal(incomplete.status, 400);
  assert.match((await incomplete.json()).error, /pnpm|profile 安装工具/);
  assert.equal(existsSync(path.join(dshHome, 'profiles', 'newbot')), false);
  assert.equal((await getJson(base, '/api/state')).setup.required, true);
});

test('引导页一键安装 profile：已就绪 profile 幂等返回', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await fakeDshProfile(t, 'readybot');
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-ready-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });

  const installed = await getJson(base, '/api/setup/install-profile', {
    method: 'POST',
    body: JSON.stringify({ installRoot: root, profile: 'readybot' }),
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.alreadyReady, true);
  assert.equal(installed.profileInfo.ready, true);
});

test('引导页一键安装 profile：保留的 desktop 不会被选择、安装或用于探测', async (t) => {
  const root = await fakeDshInstall(t);
  const dshHome = await fakeDshProfile(t, 'desktop');
  const desktopPackagePath = path.join(dshHome, 'profiles', 'desktop', 'package.json');
  const desktopPackage = await readFile(desktopPackagePath, 'utf8');
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-setup-desktop-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const { base } = await startSetupServer(t, { root, dshHome, dataDir });
  const post = (pathname, body) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const detection = await getJson(base, '/api/setup/detect');
  assert.equal(detection.profiles.some((item) => item.name === 'desktop'), false);
  assert.equal(detection.defaults.profile, 'clawdev');

  const install = await post('/api/setup/install-profile', { installRoot: root, profile: 'desktop' });
  assert.equal(install.status, 409);
  assert.equal((await install.json()).code, 'PROFILE_RESERVED');
  const probe = await post('/api/setup/probe', { installRoot: root, profile: 'desktop' });
  assert.equal(probe.status, 400);
  assert.equal((await probe.json()).code, 'PROFILE_RESERVED');
  const complete = await post('/api/setup/complete', { installRoot: root, profile: 'desktop', workspace: os.tmpdir() });
  assert.equal(complete.status, 400);
  assert.equal((await complete.json()).code, 'PROFILE_RESERVED');
  assert.equal(await readFile(desktopPackagePath, 'utf8'), desktopPackage, 'desktop profile 不应被修改');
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
