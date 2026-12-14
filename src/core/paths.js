/**
 * 应用级路径约定。
 *
 * 系统数据（设置、会话、记忆、上传文件）统一放在系统应用数据目录；
 * 工作区是用户可见的读写目录，默认也放在用户主目录下。
 */
import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'DSH Desktop Bot';
export const DATA_SUBDIR = 'data';
export const DEFAULT_WORKSPACE_DIRNAME = '.dsh-desktop-bot-worker';

/** 各平台存放应用配置的根目录，不含应用名。 */
export function platformAppDataRoot({
  env = process.env,
  homedir = os.homedir(),
  platform = process.platform,
} = {}) {
  if (platform === 'win32') {
    return env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support');
  }
  return env.XDG_CONFIG_HOME || path.join(homedir, '.config');
}

/** 默认数据目录：<应用数据目录>/DSH Desktop Bot/data。 */
export function defaultDataDir(options = {}) {
  return path.join(platformAppDataRoot(options), APP_NAME, DATA_SUBDIR);
}

/** 默认工作区：<用户主目录>/.dsh-desktop-bot-worker。 */
export function defaultWorkspace({ homedir = os.homedir() } = {}) {
  return path.join(homedir, DEFAULT_WORKSPACE_DIRNAME);
}
