/**
 * 启动 Electron 壳。
 *
 * 为什么要这个启动器：本项目的终端常常继承 ELECTRON_RUN_AS_NODE=1（DSH 自己设置），
 * 带着它会退化成纯 Node，导致 require('electron') 拿不到 app/BrowserWindow。
 * 这里复制一份 env、删掉该变量再 spawn。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronBinary = require('electron'); // 包导出的是 electron.exe 的绝对路径
const here = path.dirname(fileURLToPath(import.meta.url));

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// 测试/隔离运行时，让 Chromium 从进程启动之初就使用隔离的 userData，
// 而不是等主进程 app.setPath 之后才切走。
const args = [];
if (env.CLAW_UI_DATA) {
  args.push(`--user-data-dir=${path.join(path.resolve(env.CLAW_UI_DATA), '.electron-user-data')}`);
}
args.push(path.join(here, 'main.cjs'));

const child = spawn(electronBinary, args, {
  env,
  stdio: 'inherit',
  windowsHide: false,
});

child.on('close', (code) => {
  process.exit(code ?? 0);
});
