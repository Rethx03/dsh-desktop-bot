/**
 * 在 DSH profile 中安装 DSH Desktop Bot runtime。
 *
 * 直接调用 DSH 自带的 CLI（DeepSeek Harness.exe + cli.js，不经过 shell），
 * 使用 `dsh plugin --profile <name> add <runtimeDir>`。DSH 会在 profile 不存在时
 * 以 base 模板自动初始化，并把 runtime 加入 profile 的 bundles。
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_PROFILE_NAME,
  RUNTIME_PACKAGE,
  dshHomePath,
  inspectDshProfile,
  isInstallableProfileName,
  isReservedProfileName,
  isShippedProfileName,
  isValidProfileName,
  profileDirPath,
} from './dsh-discovery.js';
import { resolveDshCli } from './launch.js';

const execFileAsync = promisify(execFile);
const MAX_LOG_BUFFER = 8 * 1024 * 1024;
const MAX_DETAIL_LOG = 4000;
const NOISE_LINE = /^(?:update available!|changelog:|to update,|done in\b|already up to date\b|dependencies:|progress:|\+)/i;

export class ProfileInstallError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ProfileInstallError';
    this.code = code;
    this.details = details;
  }
}

function stripAnsi(value) {
  return String(value ?? '').replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

function logTail(value, max = MAX_DETAIL_LOG) {
  const text = stripAnsi(value).trim();
  return text.length > max ? text.slice(-max) : text;
}

function meaningfulLines(value) {
  return stripAnsi(value)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !NOISE_LINE.test(line));
}

function failureReason(stdout, stderr) {
  const stderrLines = meaningfulLines(stderr);
  const stdoutLines = meaningfulLines(stdout);
  const primary = stderrLines.length > 0 ? stderrLines : stdoutLines;
  const likely = primary.filter((line) => /error|fail|reject|invalid|cannot|can't|not found|missing|ENOENT|ELIFECYCLE|ERR_|denied|permission|timed? ?out/i.test(line));
  const chosen = likely.length > 0 ? likely.slice(-2) : primary.slice(-1);
  return chosen.join('；').slice(0, 500);
}

function resolveRuntime(runtimeDir) {
  const runtimePath = path.resolve(String(runtimeDir ?? ''));
  const pkgPath = path.join(runtimePath, 'package.json');
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    pkg = null;
  }
  if (!pkg || pkg.name !== RUNTIME_PACKAGE || !existsSync(path.join(runtimePath, 'cordis.patch.yml'))) {
    throw new ProfileInstallError('INVALID_RUNTIME', '未找到可用的 DSH Desktop Bot runtime（runtime/package.json 或 cordis.patch.yml 缺失）');
  }
  return runtimePath;
}

/** 只删除本次调用新建的 profile 目录；已有 profile 绝不自动清理。 */
function cleanupNewProfile(profileDir, profilesRoot) {
  try {
    const resolved = path.resolve(profileDir);
    const root = path.resolve(profilesRoot);
    if (path.dirname(resolved) !== root) return false;
    const stats = lstatSync(resolved);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
    rmSync(resolved, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * DSH 的静默失败/中断可能留下“有依赖但缺 runtime bundle”的 profile；
 * CLI 的 reconcile 只给新增依赖补 bundle，因此安装后显式补一次。
 */
function ensureRuntimeBundle(profileDir) {
  const packagePath = path.join(profileDir, 'package.json');
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  } catch {
    return false;
  }
  if (!pkg || typeof pkg !== 'object') return false;
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : [];
  const next = [...bundles];
  if (next.length === 0) next.push('@deepseek-ai/dsh-base');
  let changed = false;
  if (!next.includes(RUNTIME_PACKAGE)) {
    next.push(RUNTIME_PACKAGE);
    changed = true;
  }
  if (!changed) return false;
  pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {};
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {};
  pkg.dsh.profile.bundles = next;
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return true;
}

/**
 * 安装（或在已声明 runtime 的 profile 上修复）DSH Desktop Bot runtime。
 *
 * @param {object} options
 * @param {string|null} [options.installRoot] DSH 安装目录；为空时自动探测
 * @param {string} [options.profile] profile 名称
 * @param {string} options.runtimeDir 本应用的 runtime 目录
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.homedir]
 * @param {boolean} [options.allowExisting] 是否允许向已有但未安装 runtime 的 profile 添加（命令行脚本使用 true）
 * @param {number} [options.timeoutMs]
 * @param {string} [options.cwd]
 */
export async function installDshBotProfile({
  installRoot = null,
  profile = DEFAULT_PROFILE_NAME,
  runtimeDir,
  env = process.env,
  homedir = os.homedir(),
  allowExisting = false,
  timeoutMs = 120_000,
  cwd = process.cwd(),
} = {}) {
  const name = String(profile ?? '').trim();
  if (!isValidProfileName(name)) {
    throw new ProfileInstallError('INVALID_PROFILE_NAME', 'Profile 名称不合法：只能包含字母、数字、点、下划线和连字符，且不能是 . 或 ..');
  }

  const runtimePath = resolveRuntime(runtimeDir);
  let cli;
  try {
    cli = resolveDshCli({ installRoot });
  } catch (error) {
    throw new ProfileInstallError('INVALID_INSTALL_ROOT', error?.message ?? String(error));
  }

  const options = { env, homedir, runtimeDir: runtimePath };
  const dshHome = dshHomePath(options);
  const profileDir = profileDirPath(name, options);
  const profilesRoot = path.join(dshHome, 'profiles');
  const profileDirExisted = existsSync(profileDir);
  const before = inspectDshProfile(name, options);

  if (isReservedProfileName(name)) {
    throw new ProfileInstallError(
      'PROFILE_RESERVED',
      `Profile "${name}" 由 DSH Desktop 保留，不能用于一键配置运行环境；请换一个专用名称（默认 ${DEFAULT_PROFILE_NAME}）。`,
    );
  }

  if (before.ready) {
    return {
      ok: true,
      alreadyReady: true,
      bundleUpdated: false,
      installRoot: cli.root,
      profile: name,
      profileInfo: before,
      dshHome,
      stdout: '',
      stderr: '',
    };
  }

  if (!profileDirExisted) {
    if (!isInstallableProfileName(name)) {
      throw new ProfileInstallError(
        'INVALID_PROFILE_NAME',
        `Profile 名称 "${name}" 不可用于新建：不能是 node_modules、以 - 或点开头/结尾，也不能是 Windows 保留设备名`,
      );
    }
    if (isShippedProfileName(name)) {
      throw new ProfileInstallError(
        'PROFILE_TEMPLATE_NAME',
        `Profile "${name}" 是 DSH 内置模板名称；新建后会额外挂载其他 DSH 应用。请换一个专用名称（例如 ${name}-bot 或 ${DEFAULT_PROFILE_NAME}）。`,
      );
    }
  }

  if (profileDirExisted) {
    if (!before.exists) {
      throw new ProfileInstallError(
        'PROFILE_EXISTS',
        `Profile 目录已存在但缺少有效的 package.json：${profileDir}。为避免覆盖现有文件，请换一个新的 profile 名称。`,
        { profileDir },
      );
    }
    if (!before.hasRuntime && !allowExisting) {
      throw new ProfileInstallError(
        'PROFILE_EXISTS',
        `Profile "${name}" 已存在但未安装本应用 runtime。一键配置只会创建新 profile 或修复已安装 runtime 的 profile；请换一个新名称（例如 ${name}-bot）。`,
        { profileInfo: before },
      );
    }
  }

  const childEnv = { ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: dshHome };
  // 子进程只按显式 --profile 和 DSH_HOME 操作，不带入宿主进程的 profile/安装目录覆盖。
  for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE']) {
    delete childEnv[key];
  }

  const args = [...cli.args, 'plugin', '--profile', name, 'add', runtimePath];
  let stdout = '';
  let stderr = '';
  try {
    const result = await execFileAsync(cli.command, args, {
      cwd,
      env: childEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_LOG_BUFFER,
      windowsHide: true,
    });
    stdout = String(result.stdout ?? '');
    stderr = String(result.stderr ?? '');
  } catch (error) {
    stdout = String(error?.stdout ?? '');
    stderr = String(error?.stderr ?? '');
    const rolledBack = !profileDirExisted && cleanupNewProfile(profileDir, profilesRoot);
    const reason = failureReason(stdout, stderr) || error?.message || String(error);
    throw new ProfileInstallError(
      'PROFILE_INSTALL_FAILED',
      `DSH 安装 profile 失败：${reason}`,
      { stdout: logTail(stdout), stderr: logTail(stderr), exitCode: error?.code ?? null, killed: error?.killed === true, rolledBack },
    );
  }

  let bundleUpdated = false;
  try {
    bundleUpdated = ensureRuntimeBundle(profileDir);
  } catch {
    bundleUpdated = false;
  }

  const after = inspectDshProfile(name, options);
  if (!after.ready) {
    const rolledBack = !profileDirExisted && cleanupNewProfile(profileDir, profilesRoot);
    const reason = failureReason(stdout, stderr);
    const detail = after.error ?? (reason || 'profile 未就绪');
    throw new ProfileInstallError(
      'PROFILE_INSTALL_FAILED',
      `Profile "${name}" 安装后仍未就绪：${detail}`,
      { profileInfo: after, stdout: logTail(stdout), stderr: logTail(stderr), rolledBack },
    );
  }

  return {
    ok: true,
    alreadyReady: false,
    bundleUpdated,
    installRoot: cli.root,
    profile: name,
    profileInfo: after,
    dshHome,
    stdout: logTail(stdout),
    stderr: logTail(stderr),
  };
}
