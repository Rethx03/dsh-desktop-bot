/**
 * DSH 启动信息：可执行文件、CLI 入口、profile 名。
 *
 * 安装目录优先取显式参数 / CLAW_DSH_ROOT，其次自动探测常见安装位置；
 * profile 优先取显式参数 / CLAW_PROFILE / CLAW_DSH_PROFILE。
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  DEFAULT_PROFILE_NAME,
  detectDshInstallations,
  inspectDshInstall,
} from './dsh-discovery.js';

export const DEFAULT_INSTALL_ROOT = process.env.CLAW_DSH_ROOT ?? null;

export const DEFAULT_PROFILE = process.env.CLAW_PROFILE ?? process.env.CLAW_DSH_PROFILE ?? DEFAULT_PROFILE_NAME;

function resolveRoot(installRoot) {
  if (installRoot) {
    const info = inspectDshInstall(installRoot);
    if (!info.valid) {
      throw new Error(`DSH 安装目录无效（${info.root || installRoot}）：${info.errors.join('；')}`);
    }
    return info.root;
  }
  if (DEFAULT_INSTALL_ROOT) {
    const info = inspectDshInstall(DEFAULT_INSTALL_ROOT);
    if (!info.valid) {
      throw new Error(`CLAW_DSH_ROOT 指向的 DSH 安装目录无效（${info.root}）：${info.errors.join('；')}`);
    }
    return info.root;
  }
  const detected = detectDshInstallations()[0];
  if (!detected) {
    throw new Error('未找到 DeepSeek Harness 安装目录；请设置 CLAW_DSH_ROOT，或在初始化向导中手动指定');
  }
  return detected.root;
}

export function resolveLaunch({ installRoot = null, profile = DEFAULT_PROFILE } = {}) {
  const root = resolveRoot(installRoot);
  const cli = path.join(
    root,
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js',
  );
  return {
    command: path.join(root, 'DeepSeek Harness.exe'),
    args: ['--expose-internals', cli, '--profile', profile],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    cwd: process.cwd(),
  };
}

/** dsh 启动器的 .cmd 路径（用于 profile 管理命令）。 */
export function resolveDshCmd({ installRoot = null } = {}) {
  const root = resolveRoot(installRoot);
  const cmd = path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  if (!existsSync(cmd)) {
    throw new Error(`未找到 dsh.cmd（${cmd}）`);
  }
  return cmd;
}
