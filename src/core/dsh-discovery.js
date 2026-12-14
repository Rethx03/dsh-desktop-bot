/**
 * DSH 安装目录与 profile 的发现/校验。
 *
 * 首次启动时使用：优先看显式配置，再看常见安装位置；找不到时由用户在
 * 初始化向导中手动填写。这里只做文件系统检查，不启动 DSH。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DSH_EXE_NAME = 'DeepSeek Harness.exe';
export const DSH_CLI_PARTS = Object.freeze([
  'resources',
  'app.asar',
  'dsh',
  'node_modules',
  '@deepseek-ai',
  'dsh-desktop-host',
  'lib',
  'cli.js',
]);
export const DSH_CMD_PARTS = Object.freeze(['resources', 'runtime', 'cli', 'bin', 'dsh.cmd']);
export const RUNTIME_PACKAGE = '@claw/dsh-runtime';
export const DEFAULT_PROFILE_NAME = 'clawdev';

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 接受安装目录、exe 文件路径或带引号的粘贴内容，统一成安装根目录。 */
export function normalizeDshRoot(input) {
  let raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return '';
  raw = raw.replace(/^["']|["']$/g, '').trim();
  if (/\.exe$/i.test(raw)) raw = path.dirname(raw);
  return path.resolve(raw);
}

export function inspectDshInstall(input) {
  const root = normalizeDshRoot(input);
  if (!root) {
    return { input: typeof input === 'string' ? input : '', root: '', valid: false, errors: ['请填写 DSH 安装目录'], warnings: [] };
  }
  const exe = path.join(root, DSH_EXE_NAME);
  const cli = path.join(root, ...DSH_CLI_PARTS);
  const asar = path.join(root, 'resources', 'app.asar');
  const dshCmd = path.join(root, ...DSH_CMD_PARTS);
  const errors = [];
  const warnings = [];
  if (!existsSync(exe)) errors.push(`未找到 ${DSH_EXE_NAME}`);
  // 纯 Node 不能穿透 app.asar 目录；Electron 运行时/vendor 的 fs 可以。
  // 浏览器/CLI/测试模式只校验 app.asar 文件与 exe 存在，Electron 启动时仍会走
  // asar 内的真实 CLI 路径。
  let asarFile = false;
  try {
    asarFile = statSync(asar).isFile();
  } catch {
    asarFile = false;
  }
  const cliVisible = existsSync(cli) || (!process.versions.electron && asarFile);
  if (!cliVisible) errors.push('未找到 DSH CLI 入口（resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js）');
  if (!existsSync(dshCmd)) warnings.push('未找到 dsh.cmd（不影响启动，但无法在应用内准备 profile）');
  return { input: typeof input === 'string' ? input : '', root, exe, cli, dshCmd, valid: errors.length === 0, errors, warnings };
}

/** 常见 DSH 安装位置的候选列表（按优先级）。 */
export function dshCandidatePaths({ env = process.env, homedir = os.homedir(), platform = process.platform } = {}) {
  const candidates = [];
  const add = (value) => {
    const root = normalizeDshRoot(value);
    if (root) candidates.push(root);
  };
  add(env.CLAW_DSH_ROOT);
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || path.join(path.parse(homedir).root, 'Program Files');
    const programFilesX86 = env['ProgramFiles(x86)'] || env.PROGRAMFILES_X86 || path.join(path.parse(homedir).root, 'Program Files (x86)');
    add(path.join(local, 'Programs', 'DeepSeek Harness'));
    add(path.join(programFiles, 'DeepSeek Harness'));
    add(path.join(programFilesX86, 'DeepSeek Harness'));
    add(path.join(local, 'DeepSeek Harness'));
    add(path.join(roaming, 'DeepSeek Harness'));
  } else {
    add(path.join(homedir, 'Applications', 'DeepSeek Harness'));
    add('/Applications/DeepSeek Harness');
    add('/opt/DeepSeek Harness');
    add('/usr/local/share/DeepSeek Harness');
  }
  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = pathKey(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 自动检测可用的 DSH 安装（只返回通过校验的目录）。 */
export function detectDshInstallations({ extraCandidates = [], ...options } = {}) {
  const paths = [...dshCandidatePaths(options), ...extraCandidates];
  const seen = new Set();
  const detected = [];
  for (const candidate of paths) {
    const info = inspectDshInstall(candidate);
    const key = pathKey(info.root || String(candidate));
    if (seen.has(key)) continue;
    seen.add(key);
    if (info.valid) detected.push(info);
  }
  return detected;
}

export function dshHomePath({ env = process.env, homedir = os.homedir() } = {}) {
  return env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(homedir, '.dsh');
}

export function profileDirPath(profile, options = {}) {
  return path.join(dshHomePath(options), 'profiles', String(profile ?? '').trim());
}

/** 检查 profile 是否存在，以及是否声明并链接了 Claw runtime。 */
export function inspectDshProfile(profile, { env = process.env, homedir = os.homedir() } = {}) {
  const name = String(profile ?? '').trim();
  const dshHome = dshHomePath({ env, homedir });
  if (!name) {
    return { name, exists: false, hasRuntime: false, runtimeLinked: false, ready: false, profileDir: '', packagePath: '', bundles: [], error: 'Profile 名称不能为空' };
  }
  if (!PROFILE_NAME_PATTERN.test(name) || name === '.' || name === '..') {
    return { name, exists: false, hasRuntime: false, runtimeLinked: false, ready: false, profileDir: '', packagePath: '', bundles: [], error: 'Profile 名称只能包含字母、数字、点、下划线和连字符' };
  }
  const profileDir = path.join(dshHome, 'profiles', name);
  const packagePath = path.join(profileDir, 'package.json');
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  } catch {
    pkg = null;
  }
  if (!pkg) {
    return { name, exists: false, hasRuntime: false, runtimeLinked: false, ready: false, profileDir, packagePath, bundles: [], error: `Profile "${name}" 不存在（${profileDir}）` };
  }
  const dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
  const declared = Object.hasOwn(dependencies, RUNTIME_PACKAGE) || bundles.includes(RUNTIME_PACKAGE);
  const runtimeLinked = existsSync(path.join(profileDir, 'node_modules', RUNTIME_PACKAGE));
  const ready = declared && runtimeLinked;
  let error = null;
  if (!declared) error = `Profile "${name}" 未安装 DSH Desktop Bot runtime（${RUNTIME_PACKAGE}）`;
  else if (!runtimeLinked) error = `Profile "${name}" 的 runtime 链接不存在，请重新安装 profile`;
  return { name, exists: true, hasRuntime: declared, runtimeLinked, ready, profileDir, packagePath, bundles, error };
}

/** 列出 DSH_HOME 下已有的 profile，并标注 runtime 是否就绪。 */
export function readDshProfiles({ env = process.env, homedir = os.homedir() } = {}) {
  const base = path.join(dshHomePath({ env, homedir }), 'profiles');
  let entries = [];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => inspectDshProfile(entry.name, { env, homedir }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** 选择默认 profile：显式环境变量 > 已保存且就绪 > 任意就绪 profile > 已保存 > 默认。 */
export function chooseProfileName(profiles, { env = process.env, saved = '' } = {}) {
  const envProfile = env.CLAW_PROFILE || env.CLAW_DSH_PROFILE || '';
  if (envProfile) return envProfile;
  const savedName = String(saved ?? '').trim();
  if (savedName && (profiles.length === 0 || profiles.some((item) => item.name === savedName && item.ready))) return savedName;
  const ready = profiles.find((item) => item.ready)
    ?? profiles.find((item) => item.name === DEFAULT_PROFILE_NAME && item.hasRuntime);
  if (ready) return ready.name;
  if (savedName) return savedName;
  return DEFAULT_PROFILE_NAME;
}
