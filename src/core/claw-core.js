/**
 * ClawCore —— 面向工作区 UI 的门面。
 *
 * 它负责四件事，且只负责这四件事：
 *   1. 会话所有权：session_id 由 Claw 生成并持有；
 *   2. 调度：同一时刻只有一轮在跑，其余排队（runtime 单并发）；
 *   3. 产品态：状态机 + 事件投影落盘；
 *   4. 失败显形：resume 被拒/进程崩溃/超时都变成明确错误，绝不静默新开会话。
 *
 * UI 只需要：create / send / cancel / onEvent / list。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ClawMemoryStore } from './memory-store.js';
import {
  DEFAULT_BOT_IDENTITY,
  DEFAULT_CONTEXT_LIMITS,
  DEFAULT_ROTATION_POLICY,
  buildContextPack,
  buildEpisodeSummary,
  buildHandoffSnapshot,
  shouldRotateEpisode,
} from './context.js';
import { buildTranscript, recentTurns } from './history.js';
import { shouldRetryRuntimeExit } from './recovery.js';
import { buildTurnSummary } from './summary.js';

export const CORE_ERRORS = Object.freeze({
  CLOSED: 'CLAW_CORE_CLOSED',
  CONVERSATION_BUSY: 'CLAW_CONVERSATION_BUSY',
  UNKNOWN_CONVERSATION: 'CLAW_UNKNOWN_CONVERSATION',
  SESSION_LOST: 'CLAW_SESSION_LOST',
  RUNTIME_DOWN: 'CLAW_RUNTIME_DOWN',
  MAINTENANCE: 'CLAW_CORE_MAINTENANCE',
});

/** 自发反馈的默认动作：只产出短观察，不调工具。 */
export const DEFAULT_SELF_FEEDBACK_PROMPT =
  '回顾刚才这一轮，用一句不超过 40 字的话写下一个值得记住的观察或后续提醒；' +
  '如果没有值得记的，只回复「无」。不要调用任何工具。';

function coreError(code, message) {
  return Object.assign(new Error(message), { code });
}

const cardKey = (sessionId, card) => JSON.stringify([sessionId, card.kind, card.id]);

function offlineCard(card) {
  if (card.status !== 'run') return { ...card, controls: [] };
  return card.kind === 'goal'
    ? { ...card, status: 'paused', controls: [], meta: ['会话重新连接后可继续目标'] }
    : { ...card, status: 'fail', controls: [], notice: { title: 'DSH 运行时已退出', tone: 'warn' } };
}

export class ClawCore {
  #store;
  #clientFactory;
  #client = null;
  #startPromise = null;
  #onApproval;
  #onQuestion;
  #onHostTool;
  #approvalTimeoutMs;
  #turnTimeoutMs;
  #selfFeedback;
  #memory;
  #rotationPolicy;
  #identity;
  #queue = [];
  #active = null;
  #listeners = new Map();
  #persistChain = Promise.resolve();
  #pendingApprovals = new Map();
  #pendingQuestions = new Map();
  #closed = false;
  #closePromise = null;
  #maintenance = false;
  #dshSessions = new Map();
  #dshCards = new Map();

  constructor({
    store,
    memory,
    clientFactory,
    onApproval = null,
    onQuestion = null,
    onHostTool = null,
    approvalTimeoutMs = 300_000,
    turnTimeoutMs = 600_000,
    selfFeedback = null,
    rotationPolicy = null,
    identity = DEFAULT_BOT_IDENTITY,
  }) {
    if (!store) throw new Error('ClawCore requires a store');
    if (!memory) throw new Error('ClawCore requires a memory store');
    if (typeof clientFactory !== 'function') throw new Error('ClawCore requires a clientFactory');
    this.#store = store;
    this.#memory = memory;
    this.#clientFactory = clientFactory;
    this.#onApproval = onApproval;
    this.#onQuestion = onQuestion;
    this.#onHostTool = onHostTool;
    this.#approvalTimeoutMs = approvalTimeoutMs;
    this.#turnTimeoutMs = turnTimeoutMs;
    this.#selfFeedback = {
      enabled: selfFeedback?.enabled === true,
      prompt: selfFeedback?.prompt ?? DEFAULT_SELF_FEEDBACK_PROMPT,
    };
    this.#rotationPolicy = { ...DEFAULT_ROTATION_POLICY, ...(rotationPolicy ?? {}) };
    this.#identity = identity ?? DEFAULT_BOT_IDENTITY;
  }

  /** 便捷构造：store + 默认 RuntimeClient 工厂。 */
  static async create({ dataDir, store, memory, launch, makeClient, ...options }) {
    const { ConversationStore } = await import('./store.js');
    if (!store) {
      store = new ConversationStore(dataDir);
    }
    await store.init();
    let memoryStore = memory;
    if (!memoryStore) {
      const baseDir = dataDir ?? store.dataDir ?? null;
      memoryStore = new ClawMemoryStore(baseDir ? path.join(baseDir, 'memory.json') : null);
    }
    await memoryStore.init();

    let factory = makeClient;
    if (!factory) {
      const { RuntimeClient } = await import('./client.js');
      factory = (handlers) =>
        new RuntimeClient({
          ...launch,
          onApproval: handlers.onApproval,
          onQuestion: handlers.onQuestion,
          onHostTool: handlers.onHostTool,
          onStderr: process.env.CLAW_DEBUG_RUNTIME
            ? (line) => process.stderr.write(`[runtime] ${String(line).trimEnd()}\n`)
            : null,
        });
    }
    const core = new ClawCore({ store, memory: memoryStore, clientFactory: factory, ...options });
    return core;
  }

  /** 是否有正在运行或排队的轮次。重启 DSH runtime 前必须为空闲。 */
  get isBusy() {
    return Boolean(this.#active) || this.#queue.length > 0;
  }

  /**
   * 临时停止接收新轮次。模型配置同步在检查空闲与重启 runtime 之间打开
   * 这个闸门，避免刚通过路由检查的请求在新 core 起来前后夹进来。
   */
  beginMaintenance() {
    this.#maintenance = true;
  }

  endMaintenance() {
    this.#maintenance = false;
  }

  /* ---------------- 生命周期 ---------------- */

  async start() {
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    if (this.#client?.isAlive) return this.#client;
    const pending = this.#startPromise ??= this.#startRuntime();
    try {
      return await pending;
    } finally {
      if (this.#startPromise === pending) this.#startPromise = null;
    }
  }

  async #startRuntime() {
    if (this.#client) await this.#client.close();
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    const client = this.#clientFactory({
      onApproval: (frame) => this.#handleApproval(frame),
      onQuestion: (frame) => this.#handleQuestion(frame),
      onHostTool: (frame) => {
        const job = this.#active;
        if (!job || job.requestId !== frame.request_id || job.cancelRequested || job.ended || !this.#onHostTool) {
          throw new Error('当前轮次无法调用宿主工具');
        }
        return this.#onHostTool(frame, this.#store.getConversation(job.conversationId));
      },
    });
    client.onEvent((event) => this.#onClientEvent(event));
    this.#client = client;
    const ready = await client.start();
    await this.#emit({ kind: 'runtime.ready', capabilities: ready.capabilities ?? {} });
    return client;
  }

  async restart() {
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    const previous = this.#client;
    this.#client = null;
    if (previous) await previous.close().catch(() => {});
    return this.start();
  }

  close() {
    this.#closePromise ??= this.#shutdown();
    return this.#closePromise;
  }

  async #shutdown() {
    this.#closed = true;
    const active = this.#active;
    if (active && !active.ended) {
      active.shutdownRequested = true;
      this.cancel(active.conversationId);
    }
    for (const entry of this.#pendingApprovals.values()) entry.settle('deny');
    this.#pendingApprovals.clear();
    for (const entry of this.#pendingQuestions.values()) entry.settle(null);
    this.#pendingQuestions.clear();
    const pending = this.#queue.splice(0);
    for (const job of pending) {
      // result 是调用方可选订阅的结果；排队轮次在关闭时按「已取消」收敛，
      // 不能用 reject 留下无人处理的 Promise rejection。
      job.resolve(failedOutcome('cancelled', null, coreError(CORE_ERRORS.CLOSED, 'core closed before the turn started')));
    }
    try {
      await this.#client?.close();
    } finally {
      await active?.done;
      await this.#persistChain;
    }
  }

  /** 模型目录：UI 的模型选择器用。 */
  async listModels(options = {}) {
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    if (!this.#client?.isAlive) await this.start();
    return this.#client.listModels(options);
  }

  /** 自发反馈：开关与提示词。返回当前配置。 */
  setSelfFeedback({ enabled, prompt } = {}) {
    if (typeof enabled === 'boolean') this.#selfFeedback.enabled = enabled;
    if (typeof prompt === 'string' && prompt.trim() !== '') this.#selfFeedback.prompt = prompt;
    return { ...this.#selfFeedback };
  }

  getSelfFeedback() {
    return { ...this.#selfFeedback };
  }

  /* ---------------- 会话 ---------------- */

  async createConversation({ title, cwd } = {}) {
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    return this.#store.createConversation({ title, cwd: cwd ?? process.cwd() });
  }

  listConversations() {
    return this.#store.listConversations();
  }

  getConversation(id) {
    return this.#store.getConversation(id);
  }

  /** 该会话的完整轮次视图（UI 重开时用）。 */
  async transcript(conversationId) {
    const events = await this.events(conversationId);
    return buildTranscript(events);
  }

  /** 最近 N 轮，首屏用。 */
  async history(conversationId, limit = 20) {
    return recentTurns(await this.transcript(conversationId), limit);
  }

  /** 原始事件流（UI 重放与调试用）。 */
  async events(conversationId) {
    await this.#persistChain;
    const events = await this.#store.readEvents(conversationId);
    const lastStatus = new Map();
    for (const [index, event] of events.entries()) {
      if (event.kind === 'dsh.card' && event.card.status) lastStatus.set(cardKey(event.sessionId, event.card), index);
    }
    for (const [key, index] of lastStatus) {
      if (this.#dshCards.has(key)) continue;
      const event = events[index];
      events[index] = { ...event, card: offlineCard(event.card) };
    }
    return events;
  }

  async controlDsh(conversationId, { sessionId, kind, id, action, revision }) {
    const current = this.#dshCards.get(cardKey(sessionId, { kind, id }))?.card;
    if (this.#closed || this.#maintenance || this.#dshSessions.get(sessionId) !== conversationId
      || !current?.controls?.includes(action) || (kind === 'goal' && revision !== current.revision)) {
      throw new Error('这张卡片的状态已变化，或当前无法执行此操作');
    }
    if (!this.#client?.isAlive) throw new Error('DSH 运行时当前离线');
    await this.#client.controlDsh({ sessionId, kind, id, action, revision });
  }

  /* ---------------- 记忆与 episode ---------------- */

  getMemoryState(conversationId) {
    return this.#memory.getState(conversationId);
  }

  listMemories(options = {}) {
    return this.#memory.listItems(options);
  }

  remember(options = {}) {
    return this.#memory.remember(options);
  }

  getMemoryItem(id) {
    return this.#memory.getItem(id);
  }

  updateMemory(id, patch, options = {}) {
    return this.#memory.update(id, patch, options);
  }

  archiveMemory(id, options = {}) {
    return this.#memory.archive(id, options);
  }

  restoreMemory(id, options = {}) {
    return this.#memory.restore(id, options);
  }

  supersedeMemory(oldId, newId, options = {}) {
    return this.#memory.supersede(oldId, newId, options);
  }

  forgetMemory(id) {
    return this.#memory.forget(id);
  }

  listMemoryJournal(options = {}) {
    return this.#memory.listJournal(options);
  }

  undoMemoryChange(entryId, options = {}) {
    return this.#memory.undoJournal(entryId, options);
  }

  consolidateMemory(options = {}) {
    return this.#memory.consolidate(options);
  }

  listEpisodes(conversationId) {
    return this.#store.listEpisodes(conversationId);
  }

  currentEpisode(conversationId) {
    return this.#store.currentEpisode(conversationId);
  }

  /** 会话丢失后，由用户显式选择「重新开始」：换一个新的 session_id。 */
  async resetSession(conversationId) {
    const conversation = this.#store.getConversation(conversationId);
    if (!conversation) throw coreError(CORE_ERRORS.UNKNOWN_CONVERSATION, `unknown conversation: ${conversationId}`);
    return this.#store.resetSession(conversationId);
  }

  /* ---------------- 一轮对话 ---------------- */

  /**
   * 发起一轮。返回 {turnId, result}：
   *   - result 在该轮真正结束后 resolve 为 outcome；
   *   - 事件通过 onEvent(conversationId) 实时推送。
   */
  send(conversationId, prompt, {
    model = null,
    reasoningEffort = null,
    approvalPolicy = null,
    attachments = null,
    newEpisode = false,
    sourceTaskId = null,
    childNotice = false,
    childNoticeDetails = null,
  } = {}) {
    if (this.#closed) throw coreError(CORE_ERRORS.CLOSED, 'core is closed');
    if (this.#maintenance) {
      throw coreError(CORE_ERRORS.MAINTENANCE, '正在同步 DSH 模型配置，请稍后再发送');
    }
    const conversation = this.#store.getConversation(conversationId);
    if (!conversation) throw coreError(CORE_ERRORS.UNKNOWN_CONVERSATION, `unknown conversation: ${conversationId}`);
    if (conversation.sessionLost) {
      throw coreError(CORE_ERRORS.SESSION_LOST, 'this conversation lost its DSH session; call resetSession() to start a new one');
    }
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (typeof prompt !== 'string') throw new Error('prompt must be a string');
    if (prompt.trim() === '' && !hasAttachments) throw new Error('prompt must be a non-empty string');
    const queued = this.#queue.some((job) => job.conversationId === conversationId) ||
      (this.#active?.conversationId === conversationId && !this.#active.ended);
    if (queued) throw coreError(CORE_ERRORS.CONVERSATION_BUSY, 'this conversation already has a running or queued turn');

    const turnId = `turn-${randomUUID()}`;
    let resolve;
    const result = new Promise((res) => {
      resolve = res;
    });
    this.#queue.push({
      turnId,
      conversationId,
      prompt,
      model,
      reasoningEffort,
      approvalPolicy,
      attachments: hasAttachments ? attachments : null,
      newEpisode: newEpisode === true,
      sourceTaskId,
      childNotice,
      childNoticeDetails,
      resolve,
    });
    this.#pump();
    return { turnId, result };
  }

  /** 取消某会话当前进行中的一轮（排队中的会直接被丢弃）。 */
  cancel(conversationId) {
    const queuedIndex = this.#queue.findIndex((job) => job.conversationId === conversationId);
    if (queuedIndex >= 0) {
      const [job] = this.#queue.splice(queuedIndex, 1);
      job.resolve(failedOutcome('cancelled', null, null));
      // 排队中的轮次还没有 turn.started；UI 的「停止」仍在等这一轮收尾，
      // 补一条权威 turn.ended，避免发送键一直停在「正在停止」。
      const ended = {
        kind: 'turn.ended',
        turnId: job.turnId,
        conversationId,
        status: 'cancelled',
        ok: false,
        text: '',
        stopReason: null,
        error: null,
        resumeRejected: false,
        afterTurn: null,
        ...(job.childNotice ? { childNotice: true } : {}),
      };
      void this.#persist(conversationId, ended);
      this.#emit(ended);
      return true;
    }
    if (this.#active?.conversationId === conversationId && !this.#active.ended) {
      // 轮次可能还在建会话/落库，requestId 尚未产生：
      // 先打标记，等 execute 真正发出去后补发 cancel。
      this.#active.cancelRequested = true;
      if (this.#active.requestId) this.#client?.cancel(this.#active.requestId);
      return true;
    }
    return false;
  }

  /* ---------------- 事件 ---------------- */

  onEvent(conversationId, listener) {
    const key = conversationId ?? '*';
    if (!this.#listeners.has(key)) this.#listeners.set(key, new Set());
    this.#listeners.get(key).add(listener);
    return () => this.#listeners.get(key)?.delete(listener);
  }

  #emit(event) {
    const conversationId = event.conversationId ?? this.#active?.conversationId ?? null;
    const payload = { at: new Date().toISOString(), ...event };
    for (const listener of this.#listeners.get(conversationId) ?? []) {
      try {
        listener(payload);
      } catch {
        /* UI 异常不能影响核心 */
      }
    }
    for (const listener of this.#listeners.get('*') ?? []) {
      try {
        listener(payload);
      } catch {
        /* ignore */
      }
    }
  }

  #onClientEvent(event) {
    if (event.kind === 'runtime.ready') return;
    if (event.kind === 'dsh.card') {
      this.#publishDshCard(event);
      return;
    }
    if (event.kind === 'runtime.exited') {
      for (const current of this.#dshCards.values()) {
        this.#publishDshCard({ ...current, card: offlineCard(current.card) });
      }
      this.#dshCards.clear();
      this.#dshSessions.clear();
      return;
    }
    // 传输层的 turn.ended 只是「这一轮结束了」，核心会带着持久化结果
    // 重新发一次权威的 turn.ended（含 turnId / 会话状态）。这里丢弃，
    // 否则 UI 会收到两份 turn.ended。
    if (event.kind === 'turn.ended') return;
    if (event.kind === 'run.failed' && !this.#active) {
      this.#emit({ ...event, conversationId: null });
      return;
    }
    const active = this.#active;
    if (!active || (event.requestId && event.requestId !== active.requestId)) return;
    const enriched = {
      ...event,
      conversationId: active.conversationId,
      turnId: active.turnId,
      ...(active.episodeId ? { episodeId: active.episodeId } : {}),
    };
    void this.#persist(active.conversationId, enriched);
    this.#emit(enriched);
  }

  #publishDshCard({ sessionId, card }) {
    const conversationId = this.#dshSessions.get(sessionId);
    if (!conversationId) return;
    const event = { kind: 'dsh.card', sessionId, conversationId, card };
    if (this.#active?.sessionId === sessionId && !this.#active.ended) event.turnId = this.#active.turnId;
    if (card.kind !== 'delivery') {
      const key = cardKey(sessionId, card);
      const current = this.#dshCards.get(key);
      if (!current && !card.status) return;
      const { outputDelta, ...patch } = card;
      const latest = { ...current?.card, ...patch };
      if (latest.status === 'run' || latest.controls?.length) this.#dshCards.set(key, { sessionId, card: latest });
      else this.#dshCards.delete(key);
    }
    void this.#persist(conversationId, event);
    this.#emit(event);
  }

  /**
   * 事件必须按到达顺序落盘：appendFile 之间没有顺序保证，
   * 一旦 turn.ended 先落、tool.finished 后落，回放时就会丢事件。
   */
  #persist(conversationId, event) {
    event.eventId ??= randomUUID();
    this.#persistChain = this.#persistChain
      .then(() => this.#store.appendEvent(conversationId, event))
      .catch((error) => console.error('会话事件写入失败', conversationId, event.kind, error));
    return this.#persistChain;
  }

  async #handleApproval(frame) {
    const active = this.#active;
    const policy = active?.approvalPolicy ?? 'never';
    if (policy === 'never') {
      this.#emit({ kind: 'approval.decided', conversationId: active?.conversationId, approvalId: frame.approval_id, decision: 'deny', reason: 'policy-never' });
      return 'deny';
    }
    const decision = this.#onApproval
      ? await this.#decideByHandler(frame)
      : await this.#waitForManualAnswer(frame.approval_id);
    const decided = {
      kind: 'approval.decided',
      conversationId: active?.conversationId,
      approvalId: frame.approval_id,
      decision: decision.decision,
      reason: decision.reason,
    };
    // 核心自产的事件也要落盘，否则 UI 重开/轮询会看不到审批结论。
    if (active?.conversationId) await this.#persist(active.conversationId, decided);
    this.#emit(decided);
    return decision.decision;
  }

  #decideByHandler(frame) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ decision: 'deny', reason: 'timeout' }), this.#approvalTimeoutMs);
      Promise.resolve()
        .then(() => this.#onApproval(frame))
        .then((value) => resolve({ decision: value, reason: 'user' }))
        .catch(() => resolve({ decision: 'deny', reason: 'handler-error' }))
        .finally(() => clearTimeout(timer));
    });
  }

  /**
   * 没有审批回调时，把决定权交给 UI：等 answerApproval()，超时按拒绝。
   * claw-messages 的 ask 卡就是走这条路径。
   */
  #waitForManualAnswer(approvalId) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pendingApprovals.delete(approvalId);
        resolve({ decision: 'deny', reason: 'timeout' });
      }, this.#approvalTimeoutMs);
      this.#pendingApprovals.set(approvalId, {
        settle: (decision, reason = 'user') => {
          clearTimeout(timer);
          this.#pendingApprovals.delete(approvalId);
          resolve({ decision, reason });
        },
      });
    });
  }

  /** 当前等待用户决定的审批 id 列表。 */
  pendingApprovals() {
    return [...this.#pendingApprovals.keys()];
  }

  /** UI 点了允许/拒绝之后调用；返回是否命中了等待中的审批。 */
  answerApproval(approvalId, decision) {
    const entry = this.#pendingApprovals.get(approvalId);
    if (!entry) return false;
    if (!['allow', 'allow_session', 'deny'].includes(decision)) return false;
    entry.settle(decision, 'user');
    return true;
  }

  /** 当前等待用户回答的问题 id 列表。 */
  pendingQuestions() {
    return [...this.#pendingQuestions.keys()];
  }

  /** UI 提交答案：answers = [{id, selected:[...], custom?}]；返回是否命中。 */
  answerQuestion(askId, answers) {
    const entry = this.#pendingQuestions.get(askId);
    if (!entry) return false;
    if (!Array.isArray(answers) || answers.length === 0) return false;
    entry.settle(answers);
    return true;
  }

  async #handleQuestion(frame) {
    const active = this.#active;
    let answers = null;
    if (this.#onQuestion) {
      try {
        answers = await this.#onQuestion(frame);
      } catch {
        answers = null;
      }
    } else {
      answers = await this.#waitForQuestionAnswer(frame.ask_id);
    }
    // 整批都是跳过（每题 selected: [] 且没有 custom）时，允许继续但审计上
    // 不能记成“已回答”；显式跳过与真正作答要能分开。
    const answered = Array.isArray(answers) && answers.some((answer) =>
      (Array.isArray(answer?.selected) && answer.selected.length > 0) ||
      (typeof answer?.custom === 'string' && answer.custom.trim() !== ''));
    const decided = {
      kind: 'question.decided',
      conversationId: active?.conversationId,
      askId: frame.ask_id,
      answered,
      answers: Array.isArray(answers) ? answers : null,
    };
    if (active?.conversationId) await this.#persist(active.conversationId, decided);
    this.#emit(decided);
    return Array.isArray(answers) && answers.length > 0 ? answers : null;
  }

  #waitForQuestionAnswer(askId) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pendingQuestions.delete(askId);
        resolve(null);
      }, this.#approvalTimeoutMs);
      this.#pendingQuestions.set(askId, {
        settle: (answers) => {
          clearTimeout(timer);
          this.#pendingQuestions.delete(askId);
          resolve(answers);
        },
      });
    });
  }

  /* ---------------- 调度 ---------------- */

  #pump() {
    if (this.#closed || this.#active) return;
    const job = this.#queue.shift();
    if (!job) return;
    this.#active = job;
    job.done = this.#run(job)
      .then((outcome) => {
        // 先释放 active，再结算：否则调用方在 result 上恢复时
        // 仍会看到「本会话有一个正在跑的轮次」。
        this.#active = null;
        job.resolve(outcome);
      })
      .catch((error) => {
        this.#active = null;
        job.resolve({ ...failedOutcome('failed', null, { code: error.code ?? 'CLAW_CORE_ERROR', message: error.message }) });
      })
      .finally(() => {
        this.#pump();
        if (!this.isBusy && !this.#closed) this.#emit({ kind: 'core.idle' });
      });
  }

  async #run(job) {
    const { conversationId, turnId, prompt } = job;
    const startedAt = Date.now();
    let episode = null;
    try {
      if (!this.#client?.isAlive) {
        await this.start();
      }
      let conversation = this.#store.getConversation(conversationId);
      if (!conversation) throw coreError(CORE_ERRORS.UNKNOWN_CONVERSATION, `unknown conversation: ${conversationId}`);

      let sessionId = conversation.sessionId;
      let handoff = null;
      let rotatedFrom = null;
      let episodeMemory = null;
      let freshSession = false;

      if (sessionId) {
        const ensured = await this.#store.ensureEpisode(conversationId, { sessionId });
        conversation = ensured.conversation;
        episode = ensured.episode;

        const decision = shouldRotateEpisode({
          episode,
          state: this.#memory.getState(conversationId),
          policy: this.#rotationPolicy,
          now: Date.now(),
          force: job.newEpisode === true,
        });
        if (decision.rotate) {
          const previous = episode;
          const events = await this.#store.readEvents(conversationId);
          const summary = buildEpisodeSummary(events, {
            episodeId: previous.id,
            maxChars: DEFAULT_CONTEXT_LIMITS.episodeSummaryChars,
          });
          const nextEpisodeId = `ep-${randomUUID()}`;
          const nextSessionId = `claw-${randomUUID()}`;
          const state = this.#memory.getState(conversationId);
          const coreMemories = this.#memory.coreMemories(conversationId);
          const snapshot = buildHandoffSnapshot({
            fromEpisode: previous,
            toEpisodeId: nextEpisodeId,
            summary,
            state,
            memoryIds: coreMemories.map((item) => item.id),
            memoryRevision: this.#memory.revision,
            createdAt: new Date().toISOString(),
          });
          const rotated = await this.#store.rotateEpisode(conversationId, {
            oldSummary: summary,
            oldCloseReason: decision.reason,
            newSessionId: nextSessionId,
            newEpisodeId: nextEpisodeId,
            handoff: snapshot,
            at: snapshot.createdAt,
          });
          conversation = rotated.conversation;
          episode = rotated.episode;
          sessionId = nextSessionId;
          freshSession = true;
          rotatedFrom = previous;
          handoff = snapshot;
          if (summary) {
            try {
              episodeMemory = await this.#memory.remember({
                text: summary,
                kind: 'episode',
                scope: 'conversation',
                conversationId,
                source: `episode:${previous.id}`,
                tags: ['episode-summary'],
              });
            } catch {
              episodeMemory = null;
            }
          }
        }
      } else {
        sessionId = `claw-${randomUUID()}`;
        const startedEpisode = await this.#store.startEpisode(conversationId, {
          sessionId,
          reason: conversation.turnCount > 0 ? 'reset' : 'first',
          startedAt: new Date().toISOString(),
        });
        conversation = startedEpisode.conversation;
        episode = startedEpisode.episode;
        freshSession = true;
      }

      job.episodeId = episode?.id ?? null;
      const state = this.#memory.getState(conversationId);
      const coreMemories = this.#memory.coreMemories(conversationId);
      const recallItems = this.#memory.recall(prompt, {
        conversationId,
        limit: DEFAULT_CONTEXT_LIMITS.recallItems,
        maxChars: DEFAULT_CONTEXT_LIMITS.recallChars,
        ...(episodeMemory?.id ? { excludeIds: [episodeMemory.id] } : {}),
      });
      const contextPack = buildContextPack({
        identity: this.#identity,
        state,
        coreMemories,
        recallItems,
        handoff,
        limits: DEFAULT_CONTEXT_LIMITS,
        memoryRevision: this.#memory.revision,
        episodeId: episode?.id ?? null,
      });

      conversation = await this.#store.patchConversation(conversationId, { state: 'running' });

      const started = {
        kind: 'turn.started',
        turnId,
        conversationId,
        sessionId,
        episodeId: episode?.id ?? null,
        ...(rotatedFrom ? { handoffFrom: rotatedFrom.id } : {}),
        contextManifest: contextPack.manifest,
        prompt,
        ...(job.sourceTaskId ? { sourceTaskId: job.sourceTaskId } : {}),
        ...(job.childNotice ? { childNotice: true } : {}),
        ...(job.childNoticeDetails ? { childNoticeDetails: job.childNoticeDetails } : {}),
        ...(job.attachments
          ? {
              attachments: job.attachments.map((item) => ({
                kind: item.kind,
                name: item.name ?? '',
                ...(item.url ? { url: item.url } : {}),
                ...(typeof item.size === 'number' ? { size: item.size } : {}),
              })),
            }
          : {}),
      };
      await this.#persist(conversationId, started);
      job.sessionId = sessionId;
      this.#dshSessions.set(sessionId, conversationId);
      this.#emit(started);
      if (job.shutdownRequested) throw coreError(CORE_ERRORS.CLOSED, '应用正在关闭');

      const execArgs = {
        sessionId,
        prompt,
        childNotice: job.childNotice,
        cwd: conversation.cwd,
        model: job.model,
        reasoningEffort: job.reasoningEffort,
        approvalPolicy: job.approvalPolicy,
        afterTurn: this.#selfFeedback.enabled ? { prompt: this.#selfFeedback.prompt } : null,
        attachments: job.attachments,
        context: contextPack.context,
        // 只有同一 episode 真正建立过 DSH 会话（见过 session 帧）才要求它
        // 必须存在；首轮失败没建立时下一轮仍允许新建，避免把可恢复的
        // 失败永久判成 session lost。
        expectExisting: !freshSession && episode?.sessionEstablished === true,
        turnTimeoutMs: this.#turnTimeoutMs,
      };
      let handle = this.#client.execute(execArgs);
      job.requestId = handle.requestId;
      if (job.cancelRequested) this.#client.cancel(handle.requestId);
      let outcome = await handle.result;

      // runtime 在握手后立刻退出（stdin 已关闭）时，这一轮其实没开始：
      // 重启 runtime 再发一次，而不是把「进程挂了」丢给用户。
      if (!this.#closed && shouldRetryRuntimeExit(outcome)) {
        await this.restart();
        this.#dshSessions.set(sessionId, conversationId);
        handle = this.#client.execute(execArgs);
        job.requestId = handle.requestId;
        if (job.cancelRequested) this.#client.cancel(handle.requestId);
        outcome = await handle.result;
      }
      job.requestId = null;
      if (job.shutdownRequested && outcome.status !== 'cancelled') {
        outcome = { ...outcome, status: 'cancelled', ok: false, error: null, stopReason: 'aborted', resumeRejected: false };
      }
      job.ended = true;

      const sessionEstablished = Array.isArray(outcome.events) &&
        outcome.events.some((event) => event.kind === 'session.bound');

      // 轮次总结：只在真正干了活（用过工具 / 产出文件）时发。
      // 纯聊天不需要一张统计卡——这是之前每轮都多一张卡的原因。
      const summary = buildTurnSummary({
        turnId,
        conversationId,
        events: outcome.events,
        startedAt,
        endedAt: Date.now(),
      });
      summary.episodeId = episode?.id ?? null;
      const didWork = summary.files.length > 0 || outcome.events.some((event) => event.kind === 'tool.started');
      if (didWork) {
        await this.#persist(conversationId, summary);
        this.#emit(summary);
      }

      const ended = {
        kind: 'turn.ended',
        turnId,
        conversationId,
        sessionId,
        episodeId: episode?.id ?? null,
        status: outcome.status,
        ok: outcome.ok,
        text: outcome.text,
        stopReason: outcome.stopReason,
        error: outcome.error,
        resumeRejected: outcome.resumeRejected,
        afterTurn: outcome.afterTurn ?? null,
        ...(job.childNotice ? { childNotice: true } : {}),
        ...(job.sourceTaskId ? { sourceTaskId: job.sourceTaskId } : {}),
      };
      await this.#persist(conversationId, ended);
      this.#emit(ended);

      if (outcome.resumeRejected) {
        await this.#store.recordEpisodeTurn(conversationId, {
          episodeId: episode?.id,
          endedAt: new Date().toISOString(),
          boundaryReady: false,
          sessionEstablished,
        }).catch(() => {});
        await this.#store.markEpisodeLost(conversationId).catch(() => {});
        await this.#store.patchConversation(conversationId, { state: 'broken', sessionLost: true, turnCount: conversation.turnCount + 1 });
        const lost = { kind: 'session.lost', conversationId, sessionId, error: outcome.error };
        await this.#persist(conversationId, lost);
        this.#emit(lost);
      } else {
        let nextState = this.#memory.getState(conversationId);
        let memoryFailed = false;
        const endedAt = new Date().toISOString();
        try {
          const updated = await this.#memory.updateAfterTurn(conversationId, {
            prompt,
            events: outcome.events,
            outcome,
            now: endedAt,
          });
          nextState = updated.state;
          const consolidated = await this.#memory.consolidate({ now: endedAt }).catch(() => null);
          this.#emit({
            kind: 'memory.updated',
            conversationId,
            revision: this.#memory.revision,
            captured: Array.isArray(updated.captured) ? updated.captured.length : 0,
            consolidated: consolidated?.total ?? 0,
          });
        } catch {
          memoryFailed = true;
        }
        const boundaryReady = outcome.ok === true &&
          outcome.status === 'completed' &&
          !memoryFailed &&
          !nextState?.activeGoal &&
          (nextState?.openLoops?.length ?? 0) === 0 &&
          this.#pendingApprovals.size === 0 &&
          this.#pendingQuestions.size === 0;
        await this.#store.recordEpisodeTurn(conversationId, {
          episodeId: episode?.id,
          endedAt,
          boundaryReady,
          boundaryReason: boundaryReady ? 'turn-complete' : null,
          sessionEstablished,
        }).catch(() => {});
        await this.#store.patchConversation(conversationId, {
          state: outcome.status === 'cancelled' ? 'idle' : outcome.ok ? 'idle' : 'failed',
          turnCount: conversation.turnCount + 1,
        });
      }
      return {
        ...outcome,
        turnId,
        conversationId,
        episodeId: episode?.id ?? null,
        handoffFrom: rotatedFrom?.id ?? null,
      };
    } catch (error) {
      job.ended = true;
      const status = job.shutdownRequested ? 'cancelled' : 'failed';
      const ended = {
        kind: 'turn.ended',
        turnId,
        conversationId,
        ...(episode?.id ? { episodeId: episode.id } : {}),
        status,
        ok: false,
        text: '',
        error: status === 'cancelled' ? null : { code: error.code ?? 'CLAW_CORE_ERROR', message: error.message },
        resumeRejected: false,
        ...(job.childNotice ? { childNotice: true } : {}),
        ...(job.sourceTaskId ? { sourceTaskId: job.sourceTaskId } : {}),
      };
      await this.#persist(conversationId, ended);
      this.#emit(ended);
      await this.#store.patchConversation(conversationId, { state: status === 'cancelled' ? 'idle' : 'failed' }).catch(() => {});
      return { ...failedOutcome(status, null, ended.error), turnId, conversationId };
    }
  }
}

function failedOutcome(status, sessionId, error) {
  return { ok: false, status, sessionId, text: '', stopReason: null, resumeRejected: false, error, events: [] };
}
