/**
 * Claw 记忆存储 —— 与会话/episode 解耦的长期状态。
 *
 * 四件事：
 *   1. 每个会话的工作状态（当前目标、未闭环、最近决定）；
 *   2. 带作用域的记忆条目（user 全局 / conversation 会话内）；
 *   3. 关键词召回、核心记忆读取、过期/重复整理；
 *   4. 所有记忆变更的日志与撤销（核心记忆管理 + 审计）。
 *
 * 这是 Claw 自己的产品态，不复制 DSH 的 transcript。
 * 不带文件的实例只存在内存里，方便测试。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { extractAutoMemories, extractExplicitMemory } from './memory-extract.js';
import { backupCorruptFile, writeFileAtomic } from './fs-utils.js';

export const MEMORY_VERSION = 2;
export const MEMORY_ITEM_KINDS = Object.freeze(['fact', 'preference', 'rule', 'decision', 'episode', 'note']);
export const MAX_MEMORY_ITEM_CHARS = 2000;
export const MAX_JOURNAL_ENTRIES = 200;

const DEFAULT_STATE = Object.freeze({
  activeGoal: null,
  focus: null,
  openLoops: [],
  recentDecisions: [],
  lastTurnAt: null,
  updatedAt: null,
});

function nowIso(now) {
  return now ?? new Date().toISOString();
}

function clone(value) {
  return structuredClone(value);
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function clampImportance(value, fallback = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(3, Math.max(1, Math.trunc(n)));
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((tag) => String(tag).trim()).filter(Boolean))];
}

function normalizeState(raw) {
  return {
    ...clone(DEFAULT_STATE),
    ...(raw && typeof raw === 'object' ? clone(raw) : {}),
    openLoops: Array.isArray(raw?.openLoops) ? [...raw.openLoops] : [],
    recentDecisions: Array.isArray(raw?.recentDecisions) ? [...raw.recentDecisions] : [],
  };
}

function normalizeItem(raw, fallbackNow) {
  if (!raw || typeof raw !== 'object') return null;
  const text = truncate(String(raw.text ?? '').trim(), MAX_MEMORY_ITEM_CHARS);
  if (!text) return null;
  const scope = raw.scope === 'conversation' ? 'conversation' : 'user';
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `mem-${randomUUID()}`,
    text,
    kind: MEMORY_ITEM_KINDS.includes(raw.kind) ? raw.kind : 'fact',
    scope,
    ...(scope === 'conversation' ? { conversationId: raw.conversationId ?? null } : {}),
    pinned: raw.pinned === true,
    importance: clampImportance(raw.importance, 2),
    tags: normalizeTags(raw.tags),
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'manual',
    ...(raw.evidence ? { evidence: truncate(String(raw.evidence), 1000) } : {}),
    createdAt: raw.createdAt ?? fallbackNow,
    updatedAt: raw.updatedAt ?? raw.createdAt ?? fallbackNow,
    archivedAt: raw.archivedAt ?? null,
    ...(raw.expiresAt ? { expiresAt: raw.expiresAt } : {}),
    ...(raw.mergedInto ? { mergedInto: raw.mergedInto } : {}),
    ...(raw.supersededBy ? { supersededBy: raw.supersededBy } : {}),
  };
}

function normalizeJournalEntry(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.changes)) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `mj-${randomUUID()}`,
    at: raw.at ?? null,
    actor: raw.actor ?? 'system',
    reason: raw.reason ?? 'update',
    changes: raw.changes.map((change) => ({
      itemId: change?.itemId ?? change?.after?.id ?? change?.before?.id ?? null,
      before: change?.before ? clone(change.before) : null,
      after: change?.after ? clone(change.after) : null,
    })).filter((change) => change.itemId),
    undoneAt: raw.undoneAt ?? null,
  };
}

function itemSearchText(item) {
  return `${item.text ?? ''} ${Array.isArray(item.tags) ? item.tags.join(' ') : ''}`;
}

function isExpired(item, nowMs) {
  if (!item.expiresAt) return false;
  const at = Date.parse(item.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}

function isActive(item, nowMs) {
  return !item.archivedAt && !isExpired(item, nowMs);
}

/** 用于“精确重复”判断：压空白、去掉末尾标点，但不改变大小写与内部含义。 */
export function memoryIdentity(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。.!！]+$/, '');
}

/** 有唯一值的用户画像字段：同一作用域里只保留最新的一条。 */
export function memoryConflictKey(text) {
  const value = String(text ?? '').trim();
  if (/^(?:用户的名字是|我叫|我的名字是|名字是)\s*.+$/.test(value)) return 'name';
  if (/^(?:用户住在|我(?:现在)?住在)\s*.+$/.test(value)) return 'residence';
  if (/^(?:用户的生日是|我的生日是)\s*.+$/.test(value)) return 'birthday';
  if (/^(?:用户在.+?工作|我在.+?工作)$/.test(value)) return 'work';
  return null;
}

function normalizeExpiresAt(value) {
  if (value === null || value === undefined || value === '') return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error('invalid memory expiresAt');
  return new Date(at).toISOString();
}

function meaningfulObservation(output) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  if (/^[（(]?无[）)]?[。.!！\s]*$/.test(text)) return null;
  return truncate(text, 400);
}

/** 中英文混合的轻量分词：ASCII 词 + CJK 二元组。 */
export function tokenize(text) {
  const source = String(text ?? '').toLowerCase();
  const tokens = new Set();
  for (const match of source.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) tokens.add(match[0]);
  for (const match of source.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) tokens.add(run);
    for (let index = 0; index < run.length - 1; index += 1) tokens.add(run.slice(index, index + 2));
  }
  return tokens;
}

export class ClawMemoryStore {
  #file;
  #data;
  #now;
  #random;

  constructor(file = null, { now = () => new Date().toISOString(), random = () => randomUUID() } = {}) {
    this.#file = file || null;
    this.#now = now;
    this.#random = random;
    this.#data = { version: MEMORY_VERSION, revision: 0, items: [], states: {}, journal: [] };
  }

  get file() {
    return this.#file;
  }

  get revision() {
    return this.#data.revision;
  }

  get data() {
    return clone(this.#data);
  }

  async init() {
    if (this.#file) {
      await mkdir(path.dirname(this.#file), { recursive: true });
      try {
        const parsed = JSON.parse(await readFile(this.#file, 'utf8'));
        if (parsed && (parsed.version === 1 || parsed.version === MEMORY_VERSION)) {
          const fallbackNow = parsed.updatedAt ?? this.#now();
          this.#data = {
            version: MEMORY_VERSION,
            revision: Number.isFinite(parsed.revision) ? parsed.revision : 0,
            items: Array.isArray(parsed.items)
              ? parsed.items.map((item) => normalizeItem(item, fallbackNow)).filter(Boolean)
              : [],
            states: parsed.states && typeof parsed.states === 'object' ? parsed.states : {},
            journal: Array.isArray(parsed.journal)
              ? parsed.journal.map(normalizeJournalEntry).filter(Boolean).slice(-MAX_JOURNAL_ENTRIES)
              : [],
          };
        } else if (parsed?.version === MEMORY_VERSION) {
          // 保留分支，避免以后只改版本号时忘记迁移。
          this.#data = { version: MEMORY_VERSION, revision: 0, items: [], states: {}, journal: [] };
        } else {
          await backupCorruptFile(this.#file).catch(() => {});
        }
      } catch (error) {
        // 首次运行或文件损坏：从空记忆开始。
        if (error instanceof SyntaxError) await backupCorruptFile(this.#file).catch(() => {});
      }
    }
    return this;
  }

  async flush() {
    if (!this.#file) return;
    await writeFileAtomic(this.#file, `${JSON.stringify(this.#data, null, 2)}\n`);
  }

  #touch() {
    this.#data.revision += 1;
  }

  #commit(changes, { actor = 'system', reason = 'update', now = null } = {}) {
    const applied = [];
    for (const change of changes) {
      const before = change.before ? clone(change.before) : null;
      const after = change.after ? clone(change.after) : null;
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      const index = this.#data.items.findIndex((item) => item.id === change.itemId);
      if (after === null) {
        if (index >= 0) this.#data.items.splice(index, 1);
      } else if (index >= 0) {
        this.#data.items[index] = after;
      } else {
        this.#data.items.push(after);
      }
      applied.push({ itemId: change.itemId, before, after });
    }
    if (applied.length === 0) return null;
    const entry = {
      id: `mj-${this.#random()}`,
      at: nowIso(now),
      actor,
      reason,
      changes: applied,
      undoneAt: null,
    };
    this.#data.journal.push(entry);
    if (this.#data.journal.length > MAX_JOURNAL_ENTRIES) {
      this.#data.journal.splice(0, this.#data.journal.length - MAX_JOURNAL_ENTRIES);
    }
    this.#touch();
    return entry;
  }

  async #commitAndFlush(changes, meta) {
    const entry = this.#commit(changes, meta);
    if (!entry) return null;
    await this.flush();
    return entry;
  }

  /* ---------------- 记忆条目 ---------------- */

  listItems({ scope = null, conversationId = null, includeArchived = false, archivedOnly = false } = {}) {
    const nowMs = Date.now();
    return this.#data.items
      .filter((item) => {
        if (archivedOnly) return Boolean(item.archivedAt);
        if (includeArchived) return true;
        return isActive(item, nowMs);
      })
      .filter((item) => {
        if (scope && item.scope !== scope) return false;
        if (conversationId == null) return scope ? true : item.scope === 'user';
        if (item.scope === 'user') return true;
        return item.scope === 'conversation' && item.conversationId === conversationId;
      })
      .sort((left, right) => Number(right.pinned) - Number(left.pinned)
        || (right.importance ?? 2) - (left.importance ?? 2)
        || String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
      .map((item) => clone(item));
  }

  getItem(id) {
    const item = this.#data.items.find((entry) => entry.id === id);
    return item ? clone(item) : null;
  }

  async remember({
    text,
    kind = 'fact',
    scope = 'user',
    conversationId = null,
    pinned = false,
    importance = null,
    tags = [],
    source = 'manual',
    evidence = null,
    expiresAt = null,
    now = null,
  } = {}) {
    const rawText = String(text ?? '').trim();
    if (rawText === '') throw new Error('memory text must be non-empty');
    if (!['user', 'conversation'].includes(scope)) throw new Error(`unknown memory scope: ${scope}`);
    if (scope === 'conversation' && !conversationId) throw new Error('conversation-scoped memory requires conversationId');
    if (!MEMORY_ITEM_KINDS.includes(kind)) throw new Error(`unknown memory kind: ${kind}`);
    const normalized = truncate(rawText, MAX_MEMORY_ITEM_CHARS);
    const timestamp = nowIso(now ?? this.#now());
    const normalizedTags = normalizeTags(tags);
    const normalizedExpiresAt = normalizeExpiresAt(expiresAt);
    const nowMs = Date.now();
    const key = memoryIdentity(normalized);
    const existing = this.#data.items.find((item) =>
      !item.archivedAt &&
      !isExpired(item, nowMs) &&
      item.scope === scope &&
      (scope === 'user' || item.conversationId === conversationId) &&
      memoryIdentity(item.text) === key);
    const actor = source === 'auto-capture' || source === 'after-turn' ? 'system' : 'user';

    if (existing) {
      const before = clone(existing);
      const after = {
        ...clone(existing),
        updatedAt: timestamp,
        pinned: existing.pinned || pinned === true,
        importance: importance == null ? existing.importance : Math.max(existing.importance ?? 2, clampImportance(importance)),
        tags: normalizeTags([...(existing.tags ?? []), ...normalizedTags]),
        ...(evidence ? { evidence: truncate(String(evidence), 1000) } : {}),
        ...(normalizedExpiresAt ? { expiresAt: normalizedExpiresAt } : {}),
      };
      if (source === 'user-request' || source === 'api' || source === 'manual') after.source = source;
      await this.#commitAndFlush([{ itemId: existing.id, before, after }], { actor, reason: 'remember-merge', now: timestamp });
      return clone(after);
    }

    const item = {
      id: `mem-${this.#random()}`,
      text: normalized,
      kind,
      scope,
      ...(scope === 'conversation' ? { conversationId } : {}),
      pinned: pinned === true,
      importance: clampImportance(importance ?? 2),
      tags: normalizedTags,
      source,
      ...(evidence ? { evidence: truncate(String(evidence), 1000) } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      ...(normalizedExpiresAt ? { expiresAt: normalizedExpiresAt } : {}),
    };
    await this.#commitAndFlush([{ itemId: item.id, before: null, after: item }], { actor, reason: 'remember', now: timestamp });
    return clone(item);
  }

  async update(id, patch = {}, { actor = 'user', reason = 'update', expectedUpdatedAt = null, now = null } = {}) {
    const item = this.#data.items.find((entry) => entry.id === id);
    if (!item) return null;
    if (expectedUpdatedAt !== null && item.updatedAt !== expectedUpdatedAt) {
      throw Object.assign(new Error('memory item changed since it was read'), { code: 'CLAW_MEMORY_CONFLICT' });
    }
    const before = clone(item);
    const after = clone(item);
    if (Object.hasOwn(patch, 'text')) {
      const text = String(patch.text ?? '').trim();
      if (!text) throw new Error('memory text must be non-empty');
      after.text = truncate(text, MAX_MEMORY_ITEM_CHARS);
    }
    if (Object.hasOwn(patch, 'kind')) {
      if (!MEMORY_ITEM_KINDS.includes(patch.kind)) throw new Error(`unknown memory kind: ${patch.kind}`);
      after.kind = patch.kind;
    }
    if (Object.hasOwn(patch, 'pinned')) after.pinned = patch.pinned === true;
    if (Object.hasOwn(patch, 'importance')) {
      const value = Number(patch.importance);
      if (!Number.isFinite(value)) throw new Error('memory importance must be a number');
      after.importance = clampImportance(value);
    }
    if (Object.hasOwn(patch, 'tags')) after.tags = normalizeTags(patch.tags);
    if (Object.hasOwn(patch, 'evidence')) {
      if (patch.evidence) after.evidence = truncate(String(patch.evidence), 1000);
      else delete after.evidence;
    }
    if (Object.hasOwn(patch, 'expiresAt')) {
      if (patch.expiresAt) after.expiresAt = normalizeExpiresAt(patch.expiresAt);
      else delete after.expiresAt;
    }
    after.updatedAt = nowIso(now ?? this.#now());
    await this.#commitAndFlush([{ itemId: id, before, after }], { actor, reason, now: after.updatedAt });
    return clone(after);
  }

  async archive(id, { actor = 'user', now = null } = {}) {
    const item = this.#data.items.find((entry) => entry.id === id);
    if (!item) return null;
    if (item.archivedAt) return clone(item);
    const before = clone(item);
    const timestamp = nowIso(now ?? this.#now());
    const after = { ...clone(item), archivedAt: timestamp, updatedAt: timestamp };
    await this.#commitAndFlush([{ itemId: id, before, after }], { actor, reason: 'archive', now: timestamp });
    return clone(after);
  }

  async restore(id, { actor = 'user', now = null } = {}) {
    const item = this.#data.items.find((entry) => entry.id === id);
    if (!item) return null;
    if (!item.archivedAt) return clone(item);
    const before = clone(item);
    const timestamp = nowIso(now ?? this.#now());
    const after = { ...clone(item), archivedAt: null, updatedAt: timestamp };
    delete after.mergedInto;
    delete after.supersededBy;
    if (after.expiresAt && Date.parse(after.expiresAt) <= Date.parse(timestamp)) delete after.expiresAt;
    await this.#commitAndFlush([{ itemId: id, before, after }], { actor, reason: 'restore', now: timestamp });
    return clone(after);
  }

  async forget(id, { actor = 'user', now = null } = {}) {
    const index = this.#data.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const before = clone(this.#data.items[index]);
    await this.#commitAndFlush([{ itemId: id, before, after: null }], { actor, reason: 'forget', now: nowIso(now ?? this.#now()) });
    return true;
  }

  async supersede(oldId, newId, { actor = 'user', now = null } = {}) {
    if (!oldId || oldId === newId) return null;
    const oldItem = this.#data.items.find((item) => item.id === oldId);
    const newItem = this.#data.items.find((item) => item.id === newId);
    if (!oldItem || !newItem) return null;
    if (oldItem.archivedAt) return clone(oldItem);
    const before = clone(oldItem);
    const timestamp = nowIso(now ?? this.#now());
    const after = { ...clone(oldItem), archivedAt: timestamp, supersededBy: newId, updatedAt: timestamp };
    await this.#commitAndFlush([{ itemId: oldId, before, after }], { actor, reason: 'supersede', now: timestamp });
    return clone(after);
  }

  /**
   * 记忆整理：过期条目入档、同作用域同文本重复合并（旧条目入档，不删除）。
   * 返回本次整理报告；没有变化时不写文件、不产生日志。
   */
  async consolidate({ now = null, actor = 'system' } = {}) {
    const timestamp = nowIso(now ?? this.#now());
    const nowMs = Date.parse(timestamp);
    const changes = [];
    let expired = 0;
    let merged = 0;
    let superseded = 0;

    for (const item of this.#data.items) {
      if (item.archivedAt) continue;
      if (!isExpired(item, Number.isFinite(nowMs) ? nowMs : Date.now())) continue;
      const before = clone(item);
      const after = { ...clone(item), archivedAt: timestamp, updatedAt: timestamp };
      changes.push({ itemId: item.id, before, after });
      expired += 1;
    }

    const expiredIds = new Set(changes.map((change) => change.itemId));
    const groups = new Map();
    for (const item of this.#data.items) {
      if (item.archivedAt || expiredIds.has(item.id)) continue;
      const key = `${item.scope}|${item.scope === 'conversation' ? item.conversationId ?? '' : ''}|${memoryIdentity(item.text)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort((left, right) =>
        Number(right.pinned) - Number(left.pinned)
        || (right.importance ?? 2) - (left.importance ?? 2)
        || String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')));
      const keeper = sorted[0];
      const keeperBefore = clone(keeper);
      const keeperAfter = {
        ...clone(keeper),
        pinned: group.some((item) => item.pinned),
        importance: Math.max(...group.map((item) => item.importance ?? 2)),
        tags: normalizeTags(group.flatMap((item) => item.tags ?? [])),
        updatedAt: timestamp,
      };
      changes.push({ itemId: keeper.id, before: keeperBefore, after: keeperAfter });
      for (const duplicate of sorted.slice(1)) {
        const before = clone(duplicate);
        const after = { ...clone(duplicate), archivedAt: timestamp, mergedInto: keeper.id, updatedAt: timestamp };
        changes.push({ itemId: duplicate.id, before, after });
        merged += 1;
      }
    }

    const handled = new Set(changes.map((change) => change.itemId));
    const conflictGroups = new Map();
    for (const item of this.#data.items) {
      if (item.archivedAt || expiredIds.has(item.id) || handled.has(item.id)) continue;
      const key = memoryConflictKey(item.text);
      if (!key) continue;
      const groupKey = `${item.scope}|${item.scope === 'conversation' ? item.conversationId ?? '' : ''}|${key}`;
      if (!conflictGroups.has(groupKey)) conflictGroups.set(groupKey, []);
      conflictGroups.get(groupKey).push(item);
    }
    for (const group of conflictGroups.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort((left, right) =>
        String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
        || String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
        || Number(right.pinned) - Number(left.pinned));
      const keeper = sorted[0];
      const keeperBefore = clone(keeper);
      const keeperAfter = {
        ...clone(keeper),
        pinned: group.some((item) => item.pinned),
        importance: Math.max(...group.map((item) => item.importance ?? 2)),
        tags: normalizeTags(group.flatMap((item) => item.tags ?? [])),
        updatedAt: timestamp,
      };
      changes.push({ itemId: keeper.id, before: keeperBefore, after: keeperAfter });
      for (const obsolete of sorted.slice(1)) {
        const before = clone(obsolete);
        const after = {
          ...clone(obsolete),
          archivedAt: timestamp,
          supersededBy: keeper.id,
          updatedAt: timestamp,
        };
        changes.push({ itemId: obsolete.id, before, after });
        superseded += 1;
      }
    }

    if (changes.length === 0) {
      return { expired: 0, merged: 0, superseded: 0, total: 0, journalId: null };
    }
    const entry = await this.#commitAndFlush(changes, { actor, reason: 'consolidate', now: timestamp });
    return { expired, merged, superseded, total: changes.length, journalId: entry?.id ?? null };
  }

  /* ---------------- 变更日志与撤销 ---------------- */

  listJournal({ limit = 100, conversationId = null } = {}) {
    let entries = [...this.#data.journal].reverse();
    if (conversationId) {
      entries = entries.filter((entry) => entry.changes.some((change) => {
        const item = change.after ?? change.before;
        return item && (item.scope === 'user' || item.conversationId === conversationId);
      }));
    }
    return entries.slice(0, Math.max(0, limit)).map((entry) => clone(entry));
  }

  async undoJournal(entryId, { now = null } = {}) {
    const entry = this.#data.journal.find((candidate) => candidate.id === entryId);
    if (!entry || entry.undoneAt) return false;
    for (const change of entry.changes) {
      const index = this.#data.items.findIndex((item) => item.id === change.itemId);
      if (change.before === null) {
        if (index >= 0) this.#data.items.splice(index, 1);
      } else if (index >= 0) {
        this.#data.items[index] = clone(change.before);
      } else {
        this.#data.items.push(clone(change.before));
      }
    }
    entry.undoneAt = nowIso(now ?? this.#now());
    this.#touch();
    await this.flush();
    return true;
  }

  /* ---------------- 召回与核心记忆 ---------------- */

  /** 一直随上下文加载的核心记忆（user 级或当前会话级、pinned 且未过期）。 */
  coreMemories(conversationId = null, { limit = 40 } = {}) {
    const nowMs = Date.now();
    return this.#data.items
      .filter((item) => isActive(item, nowMs) && item.pinned === true)
      .filter((item) => item.scope === 'user' || (conversationId && item.scope === 'conversation' && item.conversationId === conversationId))
      .sort((left, right) => (right.importance ?? 2) - (left.importance ?? 2)
        || String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
      .slice(0, limit)
      .map((item) => clone(item));
  }

  /**
   * 根据本轮用户输入检索相关记忆。pinned 条目由 coreMemories() 注入，默认不重复召回。
   */
  recall(query, { conversationId = null, limit = 4, maxChars = 4000, excludeIds = [], includePinned = false } = {}) {
    const queryTokens = tokenize(query);
    if (queryTokens.size === 0) return [];
    const nowMs = Date.now();
    const excluded = new Set(excludeIds);
    const minHits = queryTokens.size >= 5 ? 2 : 1;
    const ranked = [];

    for (const item of this.#data.items) {
      if (!isActive(item, nowMs)) continue;
      if (excluded.has(item.id)) continue;
      if (!includePinned && item.pinned) continue;
      if (!(item.scope === 'user' || (conversationId && item.scope === 'conversation' && item.conversationId === conversationId))) continue;
      const itemTokens = tokenize(itemSearchText(item));
      let hits = 0;
      for (const token of queryTokens) if (itemTokens.has(token)) hits += 1;
      if (hits < minHits) continue;
      ranked.push({ item, hits, score: hits / queryTokens.size });
    }

    ranked.sort((left, right) => right.score - left.score
      || right.hits - left.hits
      || (right.item.importance ?? 2) - (left.item.importance ?? 2)
      || String(right.item.updatedAt ?? '').localeCompare(String(left.item.updatedAt ?? '')));

    const selected = [];
    let chars = 0;
    for (const { item } of ranked) {
      if (selected.length >= limit) break;
      const length = String(item.text ?? '').length;
      if (selected.length > 0 && chars + length > maxChars) continue;
      selected.push(clone(item));
      chars += length;
      if (chars >= maxChars) break;
    }
    return selected;
  }

  /* ---------------- 会话工作状态 ---------------- */

  getState(conversationId) {
    if (!conversationId) return normalizeState(null);
    return normalizeState(this.#data.states[conversationId]);
  }

  async setState(conversationId, patch = {}) {
    const next = normalizeState({ ...this.getState(conversationId), ...patch });
    this.#data.states[conversationId] = next;
    this.#touch();
    await this.flush();
    return clone(next);
  }

  /**
   * 一轮结束后的确定性更新：
   *   - 从 plan/progress 更新当前目标与未闭环步骤；
   *   - 捕获用户明确说「记住……」的内容（核心记忆）；
   *   - 捕获用户的自我介绍/偏好等明确陈述（普通记忆）；
   *   - 保存自发反馈产生的小观察（会话级 note）；
   *   - 记录最后更新时间。
   */
  async updateAfterTurn(conversationId, { prompt = '', events = [], outcome = null, now = null } = {}) {
    const timestamp = nowIso(now ?? this.#now());
    const state = this.getState(conversationId);
    state.lastTurnAt = timestamp;
    state.updatedAt = timestamp;

    const planEvent = [...(Array.isArray(events) ? events : [])]
      .reverse()
      .find((event) => event?.kind === 'plan.updated' || event?.kind === 'progress.updated');
    if (planEvent) {
      const steps = (Array.isArray(planEvent.steps) ? planEvent.steps : []).map((step) => ({
        text: typeof step === 'string' ? step : String(step?.text ?? ''),
        state: typeof step === 'string' ? 'todo' : String(step?.state ?? 'todo'),
      }));
      const open = steps.filter((step) => step.text.trim() !== '' && step.state !== 'done');
      if (open.length > 0) {
        state.activeGoal = planEvent.title ?? '当前任务';
        state.openLoops = open.map((step) => step.text);
        state.focus = open[0].text;
      } else {
        state.activeGoal = null;
        state.openLoops = [];
        state.focus = null;
      }
    }

    const captured = [];
    let remembered = null;
    const explicit = extractExplicitMemory(prompt);
    if (explicit) {
      // 显式“记住”：进核心记忆，保证下一次会话轮转也能自然带上。
      remembered = await this.remember({
        text: explicit.text,
        kind: 'fact',
        scope: 'user',
        pinned: true,
        importance: 3,
        source: 'user-request',
        evidence: explicit.evidence,
        tags: ['explicit'],
        now: timestamp,
      });
      captured.push(remembered);
    } else {
      for (const candidate of extractAutoMemories(prompt)) {
        const item = await this.remember({
          text: candidate.text,
          kind: candidate.kind,
          scope: 'user',
          pinned: false,
          importance: 2,
          source: 'auto-capture',
          evidence: candidate.evidence,
          tags: candidate.tags,
          now: timestamp,
        });
        captured.push(item);
      }
    }

    const observation = meaningfulObservation(outcome?.afterTurn?.status === 'completed' ? outcome.afterTurn.output : null);
    if (observation) {
      const item = await this.remember({
        text: observation,
        kind: 'note',
        scope: conversationId ? 'conversation' : 'user',
        ...(conversationId ? { conversationId } : {}),
        pinned: false,
        importance: 2,
        source: 'after-turn',
        tags: ['auto', 'observation'],
        now: timestamp,
      });
      captured.push(item);
    }

    this.#data.states[conversationId] = state;
    this.#touch();
    await this.flush();
    return { state: clone(state), remembered, captured };
  }
}
