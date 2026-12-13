/**
 * 最小记忆存储：一条记忆 = 一句短文本 + 来源。
 *
 * 只做三件事：追加、列出、删除。没有向量、没有检索——先把「写得进、撤得掉」
 * 这条链路跑通，记忆页以后再接。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export class MemoryStore {
  #file;
  #items = [];

  constructor(file) {
    this.#file = file;
  }

  async init() {
    await mkdir(path.dirname(this.#file), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'));
      if (Array.isArray(parsed?.items)) this.#items = parsed.items;
    } catch {
      // 首次运行或文件损坏：从空开始。
    }
    return this;
  }

  list() {
    return this.#items.map((item) => ({ ...item }));
  }

  get(id) {
    const found = this.#items.find((item) => item.id === id);
    return found ? { ...found } : null;
  }

  async add({ text, conversationId = null, turnId = null }) {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '') return null;
    const memory = {
      id: `mem-${randomUUID()}`,
      text: trimmed,
      conversationId,
      turnId,
      createdAt: new Date().toISOString(),
    };
    this.#items.push(memory);
    await this.#flush();
    return { ...memory };
  }

  async remove(id) {
    const before = this.#items.length;
    this.#items = this.#items.filter((item) => item.id !== id);
    if (this.#items.length === before) return false;
    await this.#flush();
    return true;
  }

  async #flush() {
    await writeFile(this.#file, `${JSON.stringify({ version: 1, items: this.#items }, null, 2)}\n`, 'utf8');
  }
}
