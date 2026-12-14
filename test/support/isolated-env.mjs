/**
 * 测试默认环境隔离。
 *
 * 用 `node --import ./test/support/isolated-env.mjs --test ...` 启动测试时：
 * - HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / DSH_HOME 指向（优先）仓库外
 *   同级的 `.tmp/test-isolated-*`，绝不指向真实用户目录或真实 DSH profile；
 * - 应用和测试即使错误地把“用户目录”当作可清理目录，也只会作用于隔离目录；
 * - 不删除任何目录，测试结束后的隔离目录保留在 `.tmp`（已 gitignore），可人工清理。
 *
 * 每次启动测试进程都创建独立环境；不信任外部传入的 DSH_DESKTOP_BOT_TEST_ENV 标记，
 * 并清掉可能来自开发机的 CLAW_* 配置，避免测试误连真实 DSH 安装或数据目录。
 */
import { accessSync, constants, mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const preferredTmp = path.join(path.dirname(repoRoot), '.tmp');
let baseTmp = preferredTmp;
try {
  mkdirSync(preferredTmp, { recursive: true });
  accessSync(preferredTmp, constants.W_OK);
} catch {
  // 仓库父目录不可写时退回系统临时目录；仍不会使用真实 HOME/APPDATA。
  baseTmp = os.tmpdir();
}
mkdirSync(baseTmp, { recursive: true });
const isolatedRoot = mkdtempSync(path.join(baseTmp, 'test-isolated-'));
const appData = path.join(isolatedRoot, 'AppData', 'Roaming');
const localAppData = path.join(isolatedRoot, 'AppData', 'Local');
const temp = path.join(isolatedRoot, 'temp');
const xdgConfig = path.join(isolatedRoot, 'xdg-config');
const dshHome = path.join(isolatedRoot, '.dsh');
for (const dir of [appData, localAppData, temp, xdgConfig, dshHome]) {
  mkdirSync(dir, { recursive: true });
}
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLAW_')) delete process.env[key];
}
const homeDrive = path.parse(isolatedRoot).root.replace(/[\\/]$/, '');
const homePath = isolatedRoot.slice(path.parse(isolatedRoot).root.length - 1);
Object.assign(process.env, {
  DSH_DESKTOP_BOT_TEST_ENV: isolatedRoot,
  HOME: isolatedRoot,
  USERPROFILE: isolatedRoot,
  APPDATA: appData,
  LOCALAPPDATA: localAppData,
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  XDG_CONFIG_HOME: xdgConfig,
  DSH_HOME: dshHome,
  ...(process.platform === 'win32' ? { HOMEDRIVE: homeDrive, HOMEPATH: homePath } : {}),
});
