import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_CLI_PARTS,
  DSH_CMD_PARTS,
  DSH_EXE_NAME,
  DSH_PNPM_ENTRY_PARTS,
  RUNTIME_PACKAGE,
  chooseProfileName,
  detectDshInstallations,
  dshCandidatePaths,
  inspectDshInstall,
  inspectDshProfile,
  isInstallableProfileName,
  isReservedProfileName,
  isShippedProfileName,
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
  await mkdir(path.dirname(path.join(dir, ...DSH_PNPM_ENTRY_PARTS)), { recursive: true });
  await writeFile(path.join(dir, ...DSH_PNPM_ENTRY_PARTS), '');
  return dir;
}

async function makeProfile(t, dshHome, name, { runtime = true, linked = true, linkSpec = 'link:runtime', bundles = null } = {}) {
  const profileDir = path.join(dshHome, 'profiles', name);
  await mkdir(profileDir, { recursive: true });
  const pkg = {
    name: `dsh-profile-${name}`,
    private: true,
    dependencies: runtime && linkSpec ? { [RUNTIME_PACKAGE]: linkSpec } : {},
    dsh: {
      profile: {
        bundles: bundles ?? (runtime ? ['@deepseek-ai/dsh-base', RUNTIME_PACKAGE] : ['@deepseek-ai/dsh-base']),
      },
    },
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

test('inspectDshInstall 校验 exe、CLI 入口与 profile 安装依赖', async (t) => {
  const root = await makeInstall(t);
  const valid = inspectDshInstall(root);
  assert.equal(valid.valid, true);
  assert.equal(valid.root, path.resolve(root));
  assert.equal(valid.warnings.length, 0);

  const noPnpm = await mkdtemp(path.join(os.tmpdir(), 'dsh-no-pnpm-'));
  t.after(() => rm(noPnpm, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(noPnpm, ...DSH_CLI_PARTS)), { recursive: true });
  await writeFile(path.join(noPnpm, DSH_EXE_NAME), '');
  await writeFile(path.join(noPnpm, ...DSH_CLI_PARTS), '');
  const noPnpmInfo = inspectDshInstall(noPnpm);
  assert.equal(noPnpmInfo.valid, false);
  assert.match(noPnpmInfo.errors.join('\n'), /pnpm/);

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
  await mkdir(path.dirname(path.join(root, ...DSH_PNPM_ENTRY_PARTS)), { recursive: true });
  await writeFile(path.join(root, ...DSH_PNPM_ENTRY_PARTS), '');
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

test('profile 就绪校验 runtime bundle、依赖声明与当前 runtime 目标', async (t) => {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-home-target-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const currentRuntime = await mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-current-'));
  t.after(() => rm(currentRuntime, { recursive: true, force: true }));
  const otherRuntime = await mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-other-'));
  t.after(() => rm(otherRuntime, { recursive: true, force: true }));
  await makeProfile(t, dshHome, 'target-ok', { linkSpec: `link:${currentRuntime}` });
  await makeProfile(t, dshHome, 'target-old', { linkSpec: `link:${otherRuntime}` });
  await makeProfile(t, dshHome, 'no-bundle', {
    linkSpec: `link:${currentRuntime}`,
    bundles: ['@deepseek-ai/dsh-base'],
  });
  await makeProfile(t, dshHome, 'no-dep', {
    runtime: false,
    bundles: ['@deepseek-ai/dsh-base', RUNTIME_PACKAGE],
  });
  const env = { DSH_HOME: dshHome };

  const ok = inspectDshProfile('target-ok', { env, runtimeDir: currentRuntime });
  assert.equal(ok.ready, true);
  assert.equal(ok.runtimeTargetMatches, true);

  const old = inspectDshProfile('target-old', { env, runtimeDir: currentRuntime });
  assert.equal(old.ready, false);
  assert.equal(old.runtimeTargetMatches, false);
  assert.match(old.error, /其他安装副本/);
  assert.equal(inspectDshProfile('target-old', { env }).ready, true, '未指定 runtimeDir 时不校验目标');

  const noBundle = inspectDshProfile('no-bundle', { env, runtimeDir: currentRuntime });
  assert.equal(noBundle.ready, false);
  assert.match(noBundle.error, /runtime bundle/);

  const noDep = inspectDshProfile('no-dep', { env, runtimeDir: currentRuntime });
  assert.equal(noDep.ready, false);
  assert.match(noDep.error, /依赖声明/);

  const listed = readDshProfiles({ env, runtimeDir: currentRuntime });
  assert.equal(listed.find((item) => item.name === 'target-old')?.ready, false);
  assert.equal(listed.find((item) => item.name === 'target-ok')?.ready, true);
});

test('profile 名称校验排除保留名、DSH 内置模板与不可安装名称', () => {
  assert.equal(isReservedProfileName('Desktop'), true);
  assert.equal(isShippedProfileName('web'), true);
  assert.equal(isShippedProfileName('headless'), true);
  assert.equal(isShippedProfileName('clawdev'), false);
  assert.equal(isInstallableProfileName('clawdev'), true);
  assert.equal(isInstallableProfileName('web'), true, '内置模板由单独规则处理');
  assert.equal(isInstallableProfileName('node_modules'), false);
  assert.equal(isInstallableProfileName('-starts-with-dash'), false);
  assert.equal(isInstallableProfileName('.hidden'), false);
  assert.equal(isInstallableProfileName('trailing.'), false);
  assert.equal(isInstallableProfileName('CON'), false);
  assert.equal(isInstallableProfileName('com1'), false);

  assert.equal(chooseProfileName(
    [{ name: 'desktop', ready: true }, { name: 'clawdev', ready: false }],
    { env: {}, saved: 'desktop' },
  ), 'clawdev');
  assert.equal(chooseProfileName([], { env: { CLAW_PROFILE: 'desktop' }, saved: '' }), 'clawdev');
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
