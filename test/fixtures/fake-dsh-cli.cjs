/**
 * 测试用 DSH CLI 替身：只实现 `plugin --profile <name> add <runtimeDir>`。
 * 由测试复制到假安装目录的 cli.js 路径，并通过链接到 node.exe 的假 exe 启动。
 */
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
if (args[0] !== 'plugin') {
  console.error(`fake-dsh-cli: unsupported command: ${args.join(' ')}`);
  process.exit(1);
}
const profileIndex = args.indexOf('--profile');
const addIndex = args.indexOf('add');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : '';
const runtimeDir = addIndex >= 0 ? args[addIndex + 1] : '';
if (!profile || !runtimeDir) {
  console.error('fake-dsh-cli: expected plugin --profile <name> add <runtimeDir>');
  process.exit(1);
}
if (profile.startsWith('fail')) {
  console.error('fake-dsh-cli: simulated install failure');
  process.exit(1);
}
const dshHome = process.env.DSH_HOME;
if (!dshHome) {
  console.error('fake-dsh-cli: DSH_HOME is required');
  process.exit(1);
}

const profileDir = path.join(dshHome, 'profiles', profile);
const packagePath = path.join(profileDir, 'package.json');

if (profile.startsWith('flaky')) {
  const marker = path.join(dshHome, `.fake-flaky-${profile}`);
  if (!fs.existsSync(marker)) {
    // 模拟 DSH 先初始化了 profile、随后 pnpm/preflight 失败留下半成品。
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n', 'utf8');
    fs.writeFileSync(packagePath, `${JSON.stringify({
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }, null, 2)}\n`, 'utf8');
    fs.writeFileSync(marker, 'failed once\n', 'utf8');
    console.error('fake-dsh-cli: simulated partial initialization failure');
    process.exit(1);
  }
}

const existed = fs.existsSync(packagePath);
let pkg = {
  name: `dsh-profile-${profile}`,
  private: true,
  dependencies: {},
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
};
try {
  pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
} catch {
  /* create new */
}
const hadRuntimeDependency = Boolean(pkg.dependencies && Object.hasOwn(pkg.dependencies, '@claw/dsh-runtime'));
pkg.dependencies = { ...(pkg.dependencies ?? {}), '@claw/dsh-runtime': `link:${runtimeDir}` };
pkg.dsh ??= { profile: {} };
pkg.dsh.profile ??= {};
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : ['@deepseek-ai/dsh-base'];
if (bundles.length === 0) bundles.push('@deepseek-ai/dsh-base');
// 模拟 DSH reconcile：新建 profile 或新增 runtime 依赖时补 runtime bundle；
// 已有依赖但缺失 bundle 的情况留给调用方校验/修复。
if ((!existed || !hadRuntimeDependency) && !bundles.includes('@claw/dsh-runtime')) bundles.push('@claw/dsh-runtime');
pkg.dsh.profile.bundles = bundles;

fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
if (!fs.existsSync(path.join(profileDir, 'cordis.patch.yml'))) {
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n', 'utf8');
}
const runtimeLink = path.join(profileDir, 'node_modules', '@claw', 'dsh-runtime');
// 仅写入一个真实目录，避免测试替身在清理时触碰链接目标（真实 DSH 会创建链接/目录）。
fs.mkdirSync(runtimeLink, { recursive: true });
fs.writeFileSync(path.join(runtimeLink, 'package.json'), '{"name":"@claw/dsh-runtime"}\n', 'utf8');
console.log(`fake-dsh-cli: installed @claw/dsh-runtime into ${profileDir}`);
