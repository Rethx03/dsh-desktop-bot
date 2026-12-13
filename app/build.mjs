/**
 * 把 UI 入口打成单文件 ESM + 单文件 CSS。
 * 用法：node app/build.mjs
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

await build({
  entryPoints: [path.join(here, 'public', 'app.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: path.join(here, 'public', 'bundle.js'),
  loader: { '.css': 'css' },
  logLevel: 'info',
  absWorkingDir: root,
});

console.log('built app/public/bundle.js + bundle.css');
