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
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { backupCorruptFile, writeFileAtomic } from './fs-utils.js';

const INDEX_VERSION = 1;
const SAFE_CONVERSATION_ID = /^conv-[A-Za-z0-9-]+$/;

function clone(value) {
  return structuredClone(value);
}

function currentEpisodeOf(conversation) {
  if (!conversation?.episodeId) return null;
  return conversation.episodes?.find((episode) => episode.id === conversation.episodeId) ?? null;
}

function newEpisode({
  id = `ep-${randomUUID()}`,
  sessionId,
  reason = 'first',
  startedAt,
  handoff = null,
} = {}) {
  return {
    id,
    dshSessionId: sessionId,
    status: 'active',
    reason,
    startedAt,
    endedAt: null,
    turnCount: 0,
    lastTurnEndedAt: null,
    boundaryReadyAt: null,
    boundaryReason: null,
    summary: '',
    closeReason: null,
    handoffFrom: handoff?.fromEpisodeId ?? null,
    handoff: handoff ? clone(handoff) : null,
    // DSH 会话是否真的建立过：只有 runtime 发过 session 帧（宿主落成
    // session.bound 事件）才算，不能从 turnCount 反推（失败轮次也会 +1）。
    sessionEstablished: false,
  };
}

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
        for (const conversation of this.#index.conversations) {
          if (!Array.isArray(conversation.episodes)) conversation.episodes = [];
          if (conversation.episodeId === undefined) conversation.episodeId = null;
          for (const episode of conversation.episodes) {
            // 旧索引没有这个字段：只能按旧语义尽量推断，避免升级后把
            // 已经存在的 DSH 会话误判成“首轮”。新 episode 用真实事件记录。
            if (episode && episode.sessionEstablished === undefined) {
              episode.sessionEstablished = (episode.turnCount ?? 0) > 0;
            }
          }
        }
      } else {
        await backupCorruptFile(this.#indexPath).catch(() => {});
      }
    } catch (error) {
      // 首次启动或索引损坏：从空索引开始，事件文件仍可读。
      if (error instanceof SyntaxError) await backupCorruptFile(this.#indexPath).catch(() => {});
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
      episodeId: null,
      episodes: [],
      createdAt: now,
      updatedAt: now,
    };
    this.#index.conversations.push(conversation);
    await this.flush();
    return clone(conversation);
  }

  listConversations() {
    return this.#index.conversations.map((entry) => clone(entry));
  }

  getConversation(id) {
    const found = this.#index.conversations.find((entry) => entry.id === id);
    return found ? clone(found) : null;
  }

  async patchConversation(id, patch) {
    const conversation = this.#index.conversations.find((entry) => entry.id === id);
    if (!conversation) throw new Error(`unknown conversation: ${id}`);
    Object.assign(conversation, patch, { updatedAt: new Date().toISOString() });
    await this.flush();
    return clone(conversation);
  }

  /* ---------------- episode 生命周期 ---------------- */

  /**
   * 给一个已有 DSH session 补上 episode 记录（迁移旧数据或首次建档）。
   * 旧会话的 sessionId 保持不变。
   */
  async ensureEpisode(conversationId, { sessionId, startedAt = new Date().toISOString() } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    if (!sessionId) throw new Error('ensureEpisode requires sessionId');

    let current = currentEpisodeOf(conversation);
    if (current?.status === 'active' && current.dshSessionId === sessionId) {
      return { conversation: clone(conversation), episode: clone(current) };
    }

    const existing = [...(conversation.episodes ?? [])]
      .reverse()
      .find((episode) => episode.dshSessionId === sessionId && episode.status === 'active');
    if (existing) {
      conversation.episodeId = existing.id;
      conversation.sessionId = sessionId;
      await this.flush();
      return { conversation: clone(conversation), episode: clone(existing) };
    }

    if (current?.status === 'active') {
      current.status = 'closed';
      current.endedAt = startedAt;
      current.closeReason = 'replaced';
    }

    const episode = newEpisode({
      sessionId,
      reason: 'adopted',
      startedAt: startedAt ?? conversation.createdAt,
    });
    episode.turnCount = Number.isFinite(conversation.turnCount) ? conversation.turnCount : 0;
    episode.sessionEstablished = (episode.turnCount ?? 0) > 0;
    conversation.episodes = [...(conversation.episodes ?? []), episode];
    conversation.episodeId = episode.id;
    conversation.sessionId = sessionId;
    await this.flush();
    return { conversation: clone(conversation), episode: clone(episode) };
  }

  /** 开始一个全新的 episode（首次发送或 reset 之后）。 */
  async startEpisode(conversationId, {
    sessionId,
    episodeId = null,
    reason = 'first',
    startedAt = new Date().toISOString(),
    handoff = null,
  } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    if (!sessionId) throw new Error('startEpisode requires sessionId');
    const current = currentEpisodeOf(conversation);
    if (current?.status === 'active') {
      current.status = 'closed';
      current.endedAt = startedAt;
      current.closeReason = 'replaced';
    }
    const episode = newEpisode({
      id: episodeId ?? undefined,
      sessionId,
      reason,
      startedAt,
      handoff,
    });
    conversation.episodes = [...(conversation.episodes ?? []), episode];
    conversation.episodeId = episode.id;
    conversation.sessionId = sessionId;
    await this.flush();
    return { conversation: clone(conversation), episode: clone(episode) };
  }

  /** 封存当前 episode 并切到新的 DSH session。 */
  async rotateEpisode(conversationId, {
    oldSummary = '',
    oldCloseReason = 'rotated',
    newSessionId,
    newEpisodeId = null,
    handoff = null,
    at = new Date().toISOString(),
  } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    if (!newSessionId) throw new Error('rotateEpisode requires newSessionId');
    const previous = currentEpisodeOf(conversation);
    if (previous) {
      previous.status = 'closed';
      previous.endedAt = at;
      previous.summary = oldSummary;
      previous.closeReason = oldCloseReason;
    }
    const episode = newEpisode({
      id: newEpisodeId ?? undefined,
      sessionId: newSessionId,
      reason: 'rotated',
      startedAt: at,
      handoff,
    });
    conversation.episodes = [...(conversation.episodes ?? []), episode];
    conversation.episodeId = episode.id;
    conversation.sessionId = newSessionId;
    await this.flush();
    return {
      conversation: clone(conversation),
      episode: clone(episode),
      previousEpisode: previous ? clone(previous) : null,
    };
  }

  /** 记录一轮结束时的 episode 统计与边界状态。 */
  async recordEpisodeTurn(conversationId, {
    episodeId = null,
    endedAt = new Date().toISOString(),
    boundaryReady = false,
    boundaryReason = null,
    sessionEstablished = false,
  } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    const episode = episodeId
      ? conversation.episodes?.find((entry) => entry.id === episodeId)
      : currentEpisodeOf(conversation);
    if (!episode) throw new Error(`unknown episode: ${episodeId ?? conversation.episodeId}`);
    episode.turnCount = (episode.turnCount ?? 0) + 1;
    episode.lastTurnEndedAt = endedAt;
    if (sessionEstablished) episode.sessionEstablished = true;
    if (boundaryReady) {
      episode.boundaryReadyAt = endedAt;
      episode.boundaryReason = boundaryReason ?? 'boundary';
    } else {
      episode.boundaryReadyAt = null;
      episode.boundaryReason = null;
    }
    await this.flush();
    return clone(episode);
  }

  async markEpisodeLost(conversationId, { at = new Date().toISOString() } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    const episode = currentEpisodeOf(conversation);
    if (episode) {
      episode.status = 'lost';
      episode.endedAt = at;
      episode.closeReason = 'session-lost';
      episode.boundaryReadyAt = null;
      episode.boundaryReason = null;
    }
    await this.flush();
    return conversation.episodes ? conversation.episodes.map((entry) => clone(entry)) : [];
  }

  /** 显式重置：关闭当前 episode，清空当前 session；历史 episode 保留。 */
  async resetSession(conversationId, { at = new Date().toISOString() } = {}) {
    const conversation = this.#index.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new Error(`unknown conversation: ${conversationId}`);
    const episode = currentEpisodeOf(conversation);
    if (episode?.status === 'active') {
      episode.status = 'closed';
      episode.endedAt = at;
      episode.closeReason = 'reset';
      episode.boundaryReadyAt = null;
      episode.boundaryReason = null;
    }
    conversation.sessionId = null;
    conversation.episodeId = null;
    conversation.sessionLost = false;
    conversation.state = 'idle';
    await this.flush();
    return clone(conversation);
  }

  listEpisodes(conversationId) {
    const conversation = this.getConversation(conversationId);
    return conversation?.episodes ?? [];
  }

  currentEpisode(conversationId) {
    const conversation = this.getConversation(conversationId);
    return currentEpisodeOf(conversation);
  }

  async appendEvent(conversationId, event) {
    if (typeof conversationId !== 'string' || !SAFE_CONVERSATION_ID.test(conversationId)) {
      throw new Error('invalid conversation id');
    }
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
    await appendFile(path.join(this.#eventsDir, `${conversationId}.jsonl`), line, 'utf8');
  }

  async readEvents(conversationId) {
    if (typeof conversationId !== 'string' || !SAFE_CONVERSATION_ID.test(conversationId)) return [];
    try {
      const raw = await readFile(path.join(this.#eventsDir, `${conversationId}.jsonl`), 'utf8');
      const events = [];
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          // 崩溃可能留下半行；跳过损坏行，保留可读前缀。
        }
      }
      return events;
    } catch {
      return [];
    }
  }

  async flush() {
    await writeFileAtomic(this.#indexPath, `${JSON.stringify(this.#index, null, 2)}\n`);
  }
}
