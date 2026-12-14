import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_CLI_PARTS,
  DSH_CMD_PARTS,
  DSH_EXE_NAME,
  RUNTIME_PACKAGE,
  chooseProfileName,
  detectDshInstallations,
  dshCandidatePaths,
  inspectDshInstall,
  inspectDshProfile,
  normalizeDshRoot,
  readDshProfiles,
} from '../../src/core/dsh-discovery.js';
import { resolveDshCmd, resolveLaunch } from '../../src/core/launch.js';

async function makeInstall(t, root = null) {
  const dir = root ?? (await mkdtemp(path.join(os.tmpdir(), 'dsh-install-')));
  if (!root) t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(dir, ...DSH_CLI_PARTS)), { recursive: true });
  await writeFile(path.join(dir, DSH_EXE_NAME), '');
  await writeFile(path.join(dir, ...DSH_CLI_PARTS), '');
  await mkdir(path.dirname(path.join(dir, ...DSH_CMD_PARTS)), { recursive: true });
  await writeFile(path.join(dir, ...DSH_CMD_PARTS), '');
  return dir;
}

async function makeProfile(t, dshHome, name, { runtime = true, linked = true } = {}) {
  const profileDir = path.join(dshHome, 'profiles', name);
  await mkdir(profileDir, { recursive: true });
  const pkg = {
    name: `dsh-profile-${name}`,
    private: true,
    dependencies: runtime ? { [RUNTIME_PACKAGE]: 'link:runtime' } : {},
    dsh: { profile: { bundles: runtime ? ['@deepseek-ai/dsh-base', RUNTIME_PACKAGE] : ['@deepseek-ai/dsh-base'] } },
  };
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify(pkg));
  if (runtime && linked) await mkdir(path.join(profileDir, 'node_modules', ...RUNTIME_PACKAGE.split('/')), { recursive: true });
  return profileDir;
}

test('normalizeDshRoot 支持目录、exe 路径和引号', () => {
  const root = path.join(os.tmpdir(), 'DeepSeek Harness');
  assert.equal(normalizeDshRoot(root), path.resolve(root));
  assert.equal(normalizeDshRoot(`"${path.join(root, DSH_EXE_NAME)}"`), path.resolve(root));
  assert.equal(normalizeDshRoot('  '), '');
});

test('inspectDshInstall 校验 exe 与 CLI 入口，并给出 dsh.cmd 警告', async (t) => {
  const root = await makeInstall(t);
  const valid = inspectDshInstall(root);
  assert.equal(valid.valid, true);
  assert.equal(valid.root, path.resolve(root));
  assert.equal(valid.warnings.length, 0);

  const missing = await mkdtemp(path.join(os.tmpdir(), 'dsh-missing-'));
  t.after(() => rm(missing, { recursive: true, force: true }));
  const invalid = inspectDshInstall(missing);
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /DeepSeek Harness\.exe/);
});

test('纯 Node 下识别 app.asar 为文件（CLI 出口在 asar 内）的 DSH 安装', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-asar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'resources'), { recursive: true });
  await writeFile(path.join(root, DSH_EXE_NAME), '');
  await writeFile(path.join(root, 'resources', 'app.asar'), '');
  const info = inspectDshInstall(root);
  assert.equal(info.valid, true);
  assert.deepEqual(info.errors, []);
  const launch = resolveLaunch({ installRoot: root, profile: 'desktop' });
  assert.equal(launch.command, path.join(root, DSH_EXE_NAME));
});

test('detectDshInstallations 按环境变量和常见安装位置探测', async (t) => {
  const root = await makeInstall(t);
  const detected = detectDshInstallations({ env: { CLAW_DSH_ROOT: root }, platform: process.platform, homedir: os.homedir() });
  assert.ok(detected.some((item) => item.root === path.resolve(root)));

  if (process.platform === 'win32') {
    const local = await mkdtemp(path.join(os.tmpdir(), 'dsh-local-'));
    t.after(() => rm(local, { recursive: true, force: true }));
    await makeInstall(t, path.join(local, 'Programs', 'DeepSeek Harness'));
    const candidates = dshCandidatePaths({ env: { LOCALAPPDATA: local }, platform: 'win32', homedir: os.homedir() });
    assert.ok(candidates.includes(path.resolve(path.join(local, 'Programs', 'DeepSeek Harness'))));
  }
});

test('profile 发现：识别 runtime 与链接状态，并选择默认 profile', async (t) => {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-home-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  await makeProfile(t, dshHome, 'ready');
  await makeProfile(t, dshHome, 'stale', { runtime: true, linked: false });
  await makeProfile(t, dshHome, 'plain', { runtime: false });

  const env = { DSH_HOME: dshHome };
  const ready = inspectDshProfile('ready', { env });
  assert.equal(ready.ready, true);
  assert.equal(ready.hasRuntime, true);
  assert.equal(inspectDshProfile('stale', { env }).ready, false);
  assert.equal(inspectDshProfile('missing', { env }).exists, false);
  assert.match(inspectDshProfile('../escape', { env }).error, /Profile 名称/);

  const profiles = readDshProfiles({ env });
  assert.deepEqual(profiles.map((item) => item.name), ['plain', 'ready', 'stale']);
  assert.equal(chooseProfileName(profiles, { env }), 'ready');
  assert.equal(chooseProfileName(profiles, { env, saved: 'plain' }), 'ready', '保存的 profile 不可用时改用就绪项');
  assert.equal(chooseProfileName(profiles, { env: { ...env, CLAW_PROFILE: 'plain' }, saved: 'ready' }), 'plain');
  assert.equal(chooseProfileName([], { env, saved: 'custom' }), 'custom');
});

test('resolveLaunch / resolveDshCmd 使用已校验的安装目录', async (t) => {
  const root = await makeInstall(t);
  const launch = resolveLaunch({ installRoot: root, profile: 'my-profile' });
  assert.equal(launch.command, path.join(root, DSH_EXE_NAME));
  assert.ok(launch.args.includes('--expose-internals'));
  assert.deepEqual(launch.args.slice(-2), ['--profile', 'my-profile']);
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(resolveDshCmd({ installRoot: root }), path.join(root, ...DSH_CMD_PARTS));
  assert.throws(() => resolveLaunch({ installRoot: path.join(root, 'nope') }), /DSH 安装目录无效/);
});
