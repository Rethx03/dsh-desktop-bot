/**
 * DSH 启动信息：可执行文件、CLI 入口、profile 名。
 * 生产环境里这些来自安装器；测试里可以用环境变量覆盖。
 */
import path from 'node:path';

export const DEFAULT_INSTALL_ROOT =
  process.env.CLAW_DSH_ROOT ??
  'C:\\Users\\REDACTED_USER\\AppData\\Local\\Programs\\DeepSeek Harness';

export const DEFAULT_PROFILE = process.env.CLAW_DSH_PROFILE ?? 'clawdev';

export function resolveLaunch({ installRoot = DEFAULT_INSTALL_ROOT, profile = DEFAULT_PROFILE } = {}) {
  const root = path.resolve(installRoot);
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
export function resolveDshCmd({ installRoot = DEFAULT_INSTALL_ROOT } = {}) {
  return path.join(path.resolve(installRoot), 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
}
