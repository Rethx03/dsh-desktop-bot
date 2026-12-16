/**
 * 构建 Windows x64 便携版发布包。
 *
 * 用法：npm run package:portable（先 npm install，含 devDependencies；标准安装版见 npm run package:win）
 * 产物：
 *   release/DSH Desktop Bot-win32-x64/
 *   release/DSH-Desktop-Bot-<version>-win32-x64.zip
 *   release/DSH-Desktop-Bot-<version>-win32-x64.zip.sha256
 *
 * 说明：
 * - 关闭 asar：DSH profile 的 runtime 需要以普通文件路径加载包内 runtime/。
 * - 打包前会执行 app/build.mjs 生成 UI bundle。
 * - Windows 环境使用 powershell.exe 的 Compress-Archive 压缩目录。
 *
 * 可选环境变量：
 *   ELECTRON_ZIP_DIR    本地 Electron zip 目录（文件名 electron-v<ver>-win32-x64.zip）
 *   ELECTRON_CACHE_DIR  @electron/get 下载缓存目录
 *   PACKAGER_TMPDIR     packager 临时目录
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const version = pkg.version;
const productName = pkg.productName ?? pkg.name;
const releaseDir = path.join(repoRoot, 'release');
const defaultTmpDir = path.join(repoRoot, '.tmp', 'packager-tmp');

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('package:portable 需要在 Windows 上运行');
  }
  console.log(`[package] ${productName} v${version} (win32-x64)`);

  console.log('[package] 构建 UI…');
  execFileSync(process.execPath, [path.join(repoRoot, 'app', 'build.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  const electronPkgPath = path.join(repoRoot, 'node_modules', 'electron', 'package.json');
  if (!existsSync(electronPkgPath)) {
    throw new Error('未安装 electron；请先运行 npm install');
  }
  const electronVersion = JSON.parse(readFileSync(electronPkgPath, 'utf8')).version;
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(defaultTmpDir, { recursive: true });

  const ignore = [
    /\/\.git($|\/)/,
    /\/\.tmp($|\/)/,
    /\/\.github($|\/)/,
    /\/\.app-data($|\/)/,
    /\/\.e2e-data($|\/)/,
    /\/\.e2e-workspace($|\/)/,
    /\/\.dsh($|\/)/,
    /\/release($|\/)/,
    /\/vendor($|\/)/,
    /\/docs\/test-rounds($|\/)/,
    /^\/test\/(?!fixtures($|\/))/,
    /\/electron-builder\.ya?ml$/,
    /\/package-lock\.json$/,
    /\/\.gitignore$/,
    /\/.*\.log$/,
    /\/\.env($|\.)/,
    /\/.*\.(pem|key|p12|pfx)$/,
    /\/\.DS_Store$/,
    /\/Thumbs\.db$/,
  ];
  // 没有运行时依赖时省略 node_modules；有依赖（如 electron-updater / yaml）时由 packager prune 保留生产依赖。
  if (Object.keys(pkg.dependencies ?? {}).length === 0) {
    ignore.push(/\/node_modules($|\/)/);
  }

  const options = {
    dir: repoRoot,
    out: releaseDir,
    name: productName,
    executableName: productName,
    platform: 'win32',
    arch: 'x64',
    icon: path.join(repoRoot, 'build', 'icon.ico'),
    appVersion: version,
    overwrite: true,
    asar: false,
    prune: true,
    electronVersion,
    tmpdir: defaultTmpDir,
    ignore,
    win32metadata: {
      CompanyName: productName,
      FileDescription: productName,
      ProductName: productName,
      InternalName: productName,
      OriginalFilename: `${productName}.exe`,
    },
  };

  if (process.env.ELECTRON_ZIP_DIR) {
    options.electronZipDir = path.resolve(process.env.ELECTRON_ZIP_DIR);
  }
  if (process.env.ELECTRON_CACHE_DIR) {
    options.download = { cacheRoot: path.resolve(process.env.ELECTRON_CACHE_DIR) };
  }
  if (process.env.PACKAGER_TMPDIR) {
    options.tmpdir = path.resolve(process.env.PACKAGER_TMPDIR);
  }

  console.log(`[package] 打包 Electron ${electronVersion}…`);
  const appPaths = await packager(options);
  if (!Array.isArray(appPaths) || appPaths.length !== 1) {
    throw new Error(`packager 返回了意外的输出数量: ${appPaths?.length ?? 'unknown'}`);
  }
  const appDir = appPaths[0];

  // 把说明放到可执行文件旁，方便解压后第一时间看到。
  copyFileSync(path.join(repoRoot, 'README.md'), path.join(appDir, 'README.md'));
  const releaseReadme = path.join(repoRoot, 'docs', 'RELEASE.md');
  if (existsSync(releaseReadme)) {
    copyFileSync(releaseReadme, path.join(appDir, 'README-RELEASE.md'));
  }

  const zipName = `DSH-Desktop-Bot-${version}-win32-x64.zip`;
  const zipPath = path.join(releaseDir, zipName);
  const checksumPath = `${zipPath}.sha256`;
  if (existsSync(zipPath)) rmSync(zipPath, { force: true });
  if (existsSync(checksumPath)) rmSync(checksumPath, { force: true });

  console.log(`[package] 压缩 ${path.basename(appDir)} → ${zipName}…`);
  const command = [
    `Compress-Archive -LiteralPath ${quotePowerShell(appDir)}`,
    `-DestinationPath ${quotePowerShell(zipPath)}`,
    '-CompressionLevel Optimal -Force',
  ].join(' ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'inherit' });

  const hash = await sha256File(zipPath);
  writeFileSync(checksumPath, `${hash}  ${zipName}\n`, 'utf8');
  const sizeMb = (statSync(zipPath).size / 1024 / 1024).toFixed(1);
  console.log('[package] 完成');
  console.log(`  app dir : ${appDir}`);
  console.log(`  zip     : ${zipPath} (${sizeMb} MB)`);
  console.log(`  sha256  : ${hash}`);
  console.log(`  sha file: ${checksumPath}`);
}

await main().catch((error) => {
  console.error(`[package] 失败: ${error?.message ?? error}`);
  process.exitCode = 1;
});
