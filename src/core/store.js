/**
 * ConversationStore —— Claw 的「产品态」持久化。
 *
 * 只存 Claw 自己的东西：会话列表、每个会话的 session_id 与状态、事件投影。
 * 执行记录（transcript）归 DSH，不在这里复制。
 *
 * 布局：
 *   <dataDir>/index.json
 *   <dataDir>/events/<conversationId>.jsonl 及编号分段
 */
import { appendFile, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { backupCorruptFile, writeFileAtomic } from './fs-utils.js';

const INDEX_VERSION = 1;
const SAFE_CONVERSATION_ID = /^conv-[A-Za-z0-9-]+$/;
const DEFAULT_SEGMENT_BYTES = 8 * 1024 * 1024;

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
  #tails = new Map();
  #eventWrites = new Map();
  #segmentBytes;

  constructor(dataDir, { segmentBytes = DEFAULT_SEGMENT_BYTES } = {}) {
    this.dataDir = dataDir;
    this.#indexPath = path.join(dataDir, 'index.json');
    this.#eventsDir = path.join(dataDir, 'events');
    this.#segmentBytes = segmentBytes;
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

  async appendEvent(conversationId, event, { recovering = false } = {}) {
    if (typeof conversationId !== 'string' || !SAFE_CONVERSATION_ID.test(conversationId)) {
      throw new Error('invalid conversation id');
    }
    const previous = this.#eventWrites.get(conversationId);
    const pending = (previous?.catch(() => {}) ?? Promise.resolve())
      .then(() => this.#writeEvent(conversationId, event, recovering));
    this.#eventWrites.set(conversationId, pending);
    try {
      await pending;
    } finally {
      if (this.#eventWrites.get(conversationId) === pending) this.#eventWrites.delete(conversationId);
    }
  }

  async #writeEvent(conversationId, event, recovering) {
    const json = JSON.stringify({ at: new Date().toISOString(), ...event });
    let separator = '';
    let tail = this.#tails.get(conversationId);
    if (!tail) {
      const name = (await this.#eventSegments(conversationId)).at(-1);
      const number = Number(name?.split('.')[1]) || 0;
      let bytes = 0;
      if (name) {
        const file = await open(path.join(this.#eventsDir, name), 'r');
        try {
          bytes = (await file.stat()).size;
          // 进程可能停在半行。只有继续写同一分段时才需要补分隔符。
          if (bytes > 0 && bytes < this.#segmentBytes) {
            const last = Buffer.alloc(1);
            const { bytesRead } = await file.read(last, 0, 1, bytes - 1);
            if (bytesRead && last[0] !== 0x0a) separator = '\n';
          }
        } finally {
          await file.close();
        }
      }
      tail = { number, bytes };
    }
    if (tail.bytes >= this.#segmentBytes) tail = { number: tail.number + 1, bytes: 0 };
    const suffix = tail.number ? `.${String(tail.number).padStart(8, '0')}` : '';
    const line = `${separator}${json}\n`;
    try {
      await appendFile(path.join(this.#eventsDir, `${conversationId}${suffix}.jsonl`), line, {
        encoding: 'utf8', flush: recovering,
      });
    } catch (error) {
      // 写入失败也可能留下半行，下一次追加时重新检查尾部。
      this.#tails.delete(conversationId);
      throw error;
    }
    this.#tails.set(conversationId, { number: tail.number, bytes: tail.bytes + Buffer.byteLength(line) });
  }

  async #eventSegments(conversationId) {
    const files = await readdir(this.#eventsDir);
    const original = `${conversationId}.jsonl`;
    const numbered = new RegExp(`^${conversationId}\\.\\d{8}\\.jsonl$`);
    return [
      ...files.filter((name) => name === original),
      ...files.filter((name) => numbered.test(name)).sort(),
    ];
  }

  async readEvents(conversationId, { strict = false } = {}) {
    if (typeof conversationId !== 'string' || !SAFE_CONVERSATION_ID.test(conversationId)) return [];
    try {
      const events = [];
      for (const name of await this.#eventSegments(conversationId)) {
        const raw = await readFile(path.join(this.#eventsDir, name), 'utf8');
        for (const line of raw.split('\n')) {
          if (line.trim() === '') continue;
          try {
            events.push(JSON.parse(line));
          } catch {
            // 崩溃可能留下半行；跳过损坏行，保留可读前缀。
          }
        }
      }
      return events;
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      return [];
    }
  }

  async recoverInterrupted() {
    for (const { id, state, episodes, turnCount, sessionLost } of this.#index.conversations) {
      if (state !== 'running') continue;
      const events = await this.readEvents(id, { strict: true });
      const started = events.findLast((event) => event.kind === 'turn.started');
      if (!started) {
        await this.patchConversation(id, { state: 'failed' });
        continue;
      }
      const scoped = events.filter((event) => event.turnId === started.turnId);
      let ended = scoped.findLast((event) => event.kind === 'turn.ended');
      if (!ended) {
        ended = {
          kind: 'turn.ended', conversationId: id, turnId: started.turnId, episodeId: started.episodeId,
          sessionId: started.sessionId, sourceTaskId: started.sourceTaskId, childNotice: started.childNotice,
          eventId: randomUUID(), at: new Date().toISOString(), status: 'failed', ok: false,
          text: scoped.filter((event) => event.kind === 'assistant.delta' && !event.afterTurn).map((event) => event.text).join(''),
          error: { code: 'CLAW_HOST_INTERRUPTED', message: '应用在这轮完成前退出，已保留收到的内容。' },
        };
        await this.appendEvent(id, ended, { recovering: true });
        events.push(ended);
      }
      const sessionEstablished = scoped.some((event) => event.kind === 'session.bound');
      const ends = events.filter((event) => event.kind === 'turn.ended');
      await this.patchConversation(id, {
        state: ended.resumeRejected || sessionLost ? 'broken' : ended.ok || ended.status === 'cancelled' ? 'idle' : 'failed',
        sessionLost: Boolean(ended.resumeRejected || sessionLost),
        turnCount: Math.max(turnCount, new Set(ends.map((event) => event.turnId)).size),
        episodes: episodes.map((episode) => episode.id === started.episodeId ? {
          ...episode,
          status: ended.resumeRejected ? 'lost' : episode.status,
          lastTurnEndedAt: ended.at,
          sessionEstablished: episode.sessionEstablished || sessionEstablished,
          turnCount: Math.max(episode.turnCount, new Set(ends.filter((event) => event.episodeId === episode.id).map((event) => event.turnId)).size),
          boundaryReadyAt: null,
          boundaryReason: null,
        } : episode),
      });
    }
  }

  async flush() {
    await writeFileAtomic(this.#indexPath, `${JSON.stringify(this.#index, null, 2)}\n`);
  }
}
