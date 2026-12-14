/**
 * 安全的本地文件写入。
 *
 * JSON 状态文件必须先写到同目录临时文件、fsync，再原子重命名覆盖目标；
 * 这样进程崩溃或断电时不会留下半截 JSON 覆盖旧数据。
 */
import { copyFile, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export async function writeFileAtomic(filePath, content, encoding = 'utf8') {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(tempPath, 'wx');
    await handle.writeFile(content, { encoding });
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * 解析失败时把损坏文件挪到旁路备份，返回备份路径（不存在时返回 null）。
 * 备份失败不掩盖原始错误：调用方通常用 `.catch(() => {})` 继续启动。
 */
export async function backupCorruptFile(filePath) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile()) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`;
  try {
    await rename(filePath, backupPath);
    return backupPath;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    await copyFile(filePath, backupPath);
    return backupPath;
  }
}
