import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\\.[a-z0-9]+';
const UPLOAD_NAME = new RegExp(`^${UPLOAD_ID}$`, 'i');

async function directories(root) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function cleanupOrphanUploads(dataDir, { remove = false, now = Date.now() } = {}) {
  const uploads = path.join(dataDir, 'uploads');
  const candidates = [];
  for (const file of await directories(uploads)) {
    if (!file.isFile() || !UPLOAD_NAME.test(file.name)) continue;
    const filename = path.join(uploads, file.name);
    const stat = await lstat(filename).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat?.isFile() && stat.mtimeMs <= now - DAY_MS) candidates.push({ filename, name: file.name.toLowerCase(), size: stat.size });
  }

  if (candidates.length === 0) return { count: 0, bytes: 0 };
  const children = path.join(dataDir, 'sub-bots');
  const eventDirs = [
    path.join(dataDir, 'conversations', 'events'),
    ...(await directories(children)).filter((entry) => entry.isDirectory() && /^bot-[a-f0-9-]+$/i.test(entry.name))
      .map((entry) => path.join(children, entry.name, 'events')),
  ];
  const references = new Set();
  const url = new RegExp(`/api/uploads/(${UPLOAD_ID})\\b`, 'gi');
  // 文本扫描也保留写入中断后 JSONL 半行里已经出现的链接。
  for (const dir of eventDirs) {
    for (const file of await directories(dir)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const raw = await readFile(path.join(dir, file.name), 'utf8');
      for (const match of raw.matchAll(url)) references.add(match[1].toLowerCase());
    }
  }
  const report = { count: 0, bytes: 0 };
  for (const file of candidates) {
    if (references.has(file.name)) continue;
    if (remove) {
      try {
        await unlink(file.filename);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
    }
    report.count += 1;
    report.bytes += file.size;
  }
  return report;
}
