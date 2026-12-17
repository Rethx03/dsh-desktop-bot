import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanupOrphanUploads } from '../../src/core/upload-cleanup.js';

test('附件检查只回收过期未引用上传，保留主／子记录、新文件和任意命名文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claw-orphan-uploads-'));
  const uploads = path.join(root, 'uploads');
  const main = path.join(root, 'conversations', 'events');
  const child = path.join(root, 'sub-bots', `bot-${randomUUID()}`, 'events');
  await Promise.all([uploads, main, child].map((dir) => mkdir(dir, { recursive: true })));
  const [orphan, referenced, childReference, recent] = Array.from({ length: 4 }, () => `${randomUUID()}.txt`);
  const now = Date.now();
  const old = new Date(now - 2 * 24 * 60 * 60 * 1000);
  for (const name of [orphan, referenced, childReference, recent, '手动.txt']) {
    const file = path.join(uploads, name);
    await writeFile(file, 'file');
    if (name !== recent) await utimes(file, old, old);
  }
  await writeFile(path.join(main, 'conv-main.jsonl'), `{"url":"/api/uploads/${referenced}"`);
  await writeFile(path.join(child, 'conv-child.jsonl'), JSON.stringify({ url: `/api/uploads/${childReference}` }));
  assert.deepEqual(await cleanupOrphanUploads(root, { now }), { count: 1, bytes: 4 });
  assert.equal((await readdir(uploads)).length, 5);
  assert.deepEqual(await cleanupOrphanUploads(root, { now, remove: true }), { count: 1, bytes: 4 });
  assert.deepEqual(new Set(await readdir(uploads)), new Set([referenced, childReference, recent, '手动.txt']));
});
