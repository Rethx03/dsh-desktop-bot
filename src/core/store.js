/**
 * ConversationStore —— Claw 的「产品态」持久化。
 *
 * 只存 Claw 自己的东西：会话列表、每个会话的 session_id 与状态、事件投影。
 * 执行记录（transcript）归 DSH，不在这里复制。
 *
 * 布局：
 *   <dataDir>/index.json
 *   <dataDir>/events/<conversationId>.jsonl
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const INDEX_VERSION = 1;

export class ConversationStore {
  #indexPath;
  #eventsDir;
  #index;

  constructor(dataDir) {
    this.dataDir = dataDir;
    this.#indexPath = path.join(dataDir, 'index.json');
    this.#eventsDir = path.join(dataDir, 'events');
    this.#index = { version: INDEX_VERSION, conversations: [] };
  }

  async init() {
    await mkdir(this.#eventsDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.#indexPath, 'utf8'));
      if (parsed?.version === INDEX_VERSION && Array.isArray(parsed.conversations)) {
        this.#index = parsed;
      }
    } catch {
      // 首次启动或索引损坏：从空索引开始，事件文件仍可读。
    }
    return this;
  }

  async createConversation({ title, cwd }) {
    const now = new Date().toISOString();
    const conversation = {
      id: `conv-${randomUUID()}`,
      title: title ?? '新对话',
      cwd,
      sessionId: null,
      state: 'idle',
      sessionLost: false,
      turnCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.#index.conversations.push(conversation);
    await this.flush();
    return { ...conversation };
  }

  listConversations() {
    return this.#index.conversations.map((entry) => ({ ...entry }));
  }

  getConversation(id) {
    const found = this.#index.conversations.find((entry) => entry.id === id);
    return found ? { ...found } : null;
  }

  async patchConversation(id, patch) {
    const conversation = this.#index.conversations.find((entry) => entry.id === id);
    if (!conversation) throw new Error(`unknown conversation: ${id}`);
    Object.assign(conversation, patch, { updatedAt: new Date().toISOString() });
    await this.flush();
    return { ...conversation };
  }

  async appendEvent(conversationId, event) {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
    await appendFile(path.join(this.#eventsDir, `${conversationId}.jsonl`), line, 'utf8');
  }

  async readEvents(conversationId) {
    try {
      const raw = await readFile(path.join(this.#eventsDir, `${conversationId}.jsonl`), 'utf8');
      return raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  async flush() {
    await writeFile(this.#indexPath, `${JSON.stringify(this.#index, null, 2)}\n`, 'utf8');
  }
}
