/**
 * 把 runtime/ 安装成一个 DSH profile 的 bundle。
 *
 * 做三件事（幂等）：
 *   1. profile 不存在时，从 headless 模板复制一份；
 *   2. 把 bundles 列表改成「base + 我们的 runtime」，去掉 headless runner
 *      （它的 apply 会立刻执行一次任务然后退出，和热进程冲突）；
 *   3. dsh plugin add，把 runtime/ 链接进 profile。
 *
 * 用法：node scripts/install-profile.mjs [profileName]
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDshCmd } from '../src/core/launch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const runtimeDir = path.join(repoRoot, 'runtime');
const profileName = process.argv[2] ?? process.env.CLAW_DSH_PROFILE ?? 'clawdev';
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const profileDir = path.join(dshHome, 'profiles', profileName);
const dshCmd = resolveDshCmd();

function runDsh(extraArgs) {
  const quoted = [`"${dshCmd}"`, ...extraArgs.map((a) => (a.includes(' ') ? `"${a}"` : a))].join(' ');
  return execSync(quoted, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

console.log(`[install] profile : ${profileName}`);
console.log(`[install] dir     : ${profileDir}`);
console.log(`[install] dsh     : ${dshCmd}`);

if (!existsSync(path.join(profileDir, 'package.json'))) {
  console.log('[install] profile 不存在，从 headless 模板创建…');
  runDsh([profileName, '--from-default-profile', 'headless', '--dump-config']);
}

const pkgPath = path.join(profileDir, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
pkg.dsh ??= { profile: {} };
pkg.dsh.profile ??= {};
pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base'];
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
console.log('[install] bundles 重置为 dsh-base');

mkdirSync(profileDir, { recursive: true });
const out = runDsh(['plugin', '--profile', profileName, 'add', runtimeDir]);
console.log(out.trim().split('\n').slice(-6).join('\n'));

const finalPkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
console.log('[install] 最终 bundles:', finalPkg.dsh.profile.bundles.join(', '));
