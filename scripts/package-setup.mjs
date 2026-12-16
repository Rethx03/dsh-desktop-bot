/**
 * 构建 Windows x64 安装版（electron-builder + NSIS），并收集发布资产到 release/。
 *
 * 用法：npm run package:win
 * 产物：
 *   release/DSH-Desktop-Bot-Setup-<version>-x64.exe
 *   release/DSH-Desktop-Bot-Setup-<version>-x64.exe.blockmap
 *   release/DSH-Desktop-Bot-Setup-<version>-x64.exe.sha256
 *   release/latest.yml
 *
 * 中间产物先写到 .tmp/win-setup，再复制到 release/：部分沙箱会把仓库根目录设为
 * 低完整性级别，子目录继承后 NSIS 生成的 uninstaller 无法写临时文件；把生成
 * 安装器的目录放在 .tmp 下可避免这个问题。CI 与普通 Windows 机器同样适用。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const version = pkg.version;
const productName = pkg.productName ?? pkg.name;
const buildDir = path.join(repoRoot, '.tmp', 'win-setup');
const releaseDir = path.join(repoRoot, 'release');
const setupName = `DSH-Desktop-Bot-Setup-${version}-x64.exe`;

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function fail(message) {
  throw new Error(message);
}

async function main() {
  if (process.platform !== 'win32') {
    fail('package:win 需要在 Windows 上运行');
  }
  console.log(`[package:win] ${productName} v${version} (NSIS x64)`);

  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });

  console.log('[package:win] 构建 UI 与安装包…');
  execFileSync(process.execPath, [path.join(repoRoot, 'app', 'build.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  const electronBuilderCli = path.join(repoRoot, 'node_modules', 'electron-builder', 'cli.js');
  if (!existsSync(electronBuilderCli)) fail('未安装 electron-builder；请先执行 npm ci');
  const outputOverride = path.relative(repoRoot, buildDir).replace(/\\/g, '/');
  // electron-builder 的 --publish never 仍会生成 latest.yml / blockmap，只是不自动上传。
  execFileSync(process.execPath, [
    electronBuilderCli,
    '--config',
    'electron-builder.yml',
    `--config.directories.output=${outputOverride}`,
    '--win',
    'nsis',
    '--x64',
    '--publish',
    'never',
  ], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  const artifacts = [setupName, `${setupName}.blockmap`, 'latest.yml'];
  for (const name of artifacts) {
    if (!existsSync(path.join(buildDir, name))) fail(`缺少安装包产物：${name}`);
  }

  const latest = parseYaml(readFileSync(path.join(buildDir, 'latest.yml'), 'utf8'));
  if (latest?.version !== version) fail(`latest.yml 版本 ${latest?.version ?? '(空)'} 与 package.json 的 ${version} 不一致`);
  if (latest?.path !== setupName) fail(`latest.yml 指向的安装包 ${latest?.path ?? '(空)'} 与产物 ${setupName} 不一致`);

  const setupPath = path.join(buildDir, setupName);
  const sha = await sha256File(setupPath);
  writeFileSync(path.join(buildDir, `${setupName}.sha256`), `${sha}  ${setupName}\n`, 'utf8');
  artifacts.push(`${setupName}.sha256`);

  mkdirSync(releaseDir, { recursive: true });
  for (const name of artifacts) {
    copyFileSync(path.join(buildDir, name), path.join(releaseDir, name));
  }

  const sizeMb = (statSync(setupPath).size / 1024 / 1024).toFixed(1);
  console.log('[package:win] 完成');
  console.log(`  installer : release/${setupName} (${sizeMb} MB)`);
  console.log(`  sha256    : ${sha}`);
  console.log('  publish   : release/latest.yml + .blockmap（供 electron-updater 使用）');
}

await main().catch((error) => {
  console.error(`[package:win] 失败: ${error?.message ?? error}`);
  process.exitCode = 1;
});
