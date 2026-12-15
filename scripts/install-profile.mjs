/**
 * 把本应用的 runtime/ 安装成一个 DSH profile 的 bundle。
 *
 * 直接调用 DSH CLI 的 `plugin --profile <name> add <runtimeDir>`：
 * - profile 不存在时会由 DSH 自动初始化（base + 我们的 runtime）；
 * - profile 已存在时保留已有 bundles，只添加/修复本应用的 runtime；
 * - `desktop` 是 DSH Desktop 保留 profile，脚本会拒绝修改。
 *
 * 用法：node scripts/install-profile.mjs [profileName]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDshBotProfile } from '../src/core/profile-installer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const runtimeDir = path.join(repoRoot, 'runtime');
const profileName = process.argv[2] ?? process.env.CLAW_DSH_PROFILE ?? 'clawdev';

try {
  const result = await installDshBotProfile({
    installRoot: process.env.CLAW_DSH_ROOT || null,
    profile: profileName,
    runtimeDir,
    allowExisting: true,
  });
  console.log(`[install] profile : ${result.profile}`);
  console.log(`[install] DSH     : ${result.installRoot}`);
  console.log(`[install] dir     : ${result.profileInfo.profileDir}`);
  if (result.alreadyReady) {
    console.log('[install] profile 已就绪，无需重复安装');
  } else {
    console.log('[install] 已安装 DSH Desktop Bot runtime');
    if (result.stdout) console.log(result.stdout.trim().split('\n').slice(-8).join('\n'));
  }
  console.log(`[install] bundles : ${result.profileInfo.bundles.join(', ') || '(none)'}`);
} catch (error) {
  console.error(`[install] 失败：${error?.message ?? error}`);
  if (error?.details?.stderr) console.error(`[install] stderr：${error.details.stderr}`);
  process.exitCode = 1;
}
