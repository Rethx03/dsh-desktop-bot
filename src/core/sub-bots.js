import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ClawCore } from './claw-core.js';
import { writeFileAtomic } from './fs-utils.js';
import { ConversationStore } from './store.js';

const COLORS = new Set(['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray']);
const SHAPES = new Set([
  'blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem',
  'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square',
  'sparkle', 'clover', 'flower', 'heart', 'house', 'star', 'pumpkin', 'ghost', 'cookie',
]);

function boundedText(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw new Error(`${label}须为 1 到 ${max} 个字符`);
  return text;
}

function setAppearance(bot, args) {
  if (args.color !== undefined) {
    if (!COLORS.has(args.color)) throw new Error('未知的子 Bot 颜色');
    bot.avatar.color = args.color;
  }
  if (args.shape !== undefined) {
    if (!SHAPES.has(args.shape)) throw new Error('未知的子 Bot 形状');
    bot.avatar.shape = args.shape;
  }
}

function finishTask(task, outcome) {
  task.status = outcome.status;
  task.text = outcome.text ?? '';
  task.error = outcome.error?.message ?? null;
}

export class SubBots {
  #root;
  #data = { bots: [], tasks: [] };
  #write = Promise.resolve();
  #runs = new Map();
  #questions = new Map();
  #approvals = new Map();
  #closed = false;
  #closePromise = null;
  #delivery = null;
  #deliveryStop = new AbortController();
  #deliveryRequested = false;

  constructor({ dataDir, launch, settings, publish, mainCore, available, maxWorkers = 2 }) {
    this.#root = path.join(dataDir, 'sub-bots');
    this.launch = launch;
    this.settings = settings;
    this.publish = publish;
    this.mainCore = mainCore;
    this.available = available;
    this.maxWorkers = maxWorkers;
  }

  async init() {
    try {
      this.#data = JSON.parse(await readFile(path.join(this.#root, 'index.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (this.#data.tasks.some((task) => task.status === 'running')) {
      await this.#change(async (data) => {
        for (const task of data.tasks.filter((entry) => entry.status === 'running')) {
          const bot = data.bots.find((entry) => entry.id === task.botId);
          const events = await this.#store(bot).readEvents(bot.conversationId);
          const outcome = events.findLast((event) => event.kind === 'turn.ended' && event.sourceTaskId === task.id);
          finishTask(task, outcome ?? {
            status: 'interrupted', error: { message: '应用停止时任务仍在执行' },
          });
        }
      });
    }
  }

  #store(bot) {
    return new ConversationStore(path.join(this.#root, bot.id));
  }

  #change(edit) {
    const operation = this.#write.then(async () => {
      const data = structuredClone(this.#data);
      const result = await edit(data);
      await writeFileAtomic(path.join(this.#root, 'index.json'), JSON.stringify(data));
      this.#data = data;
      if (!this.#closed) this.publish({ kind: 'sub-bots.changed' });
      return result;
    });
    this.#write = operation.catch(() => {});
    return operation;
  }

  list({ includeArchived = false } = {}) {
    return this.#data.bots.filter((bot) => includeArchived || bot.mode !== 'archived').map((bot) => this.#describe(bot));
  }

  #describe(bot) {
    const running = this.#data.tasks.some((task) => task.botId === bot.id && task.status === 'running');
    const queued = this.#data.tasks.some((task) => task.botId === bot.id && task.status === 'queued');
    return {
      id: bot.id, name: bot.name, role: bot.role, avatar: { ...bot.avatar }, mode: bot.mode,
      status: this.approvals().some((entry) => entry.botId === bot.id) ? 'approval'
        : running ? 'running' : bot.mode !== 'ready' ? bot.mode : queued ? 'queued' : 'idle',
    };
  }

  async timeline(id) {
    const bot = this.#data.bots.find((entry) => entry.id === id);
    if (!bot) return null;
    const core = this.#runs.get(id)?.core;
    const events = core ? await core.events(bot.conversationId) : await this.#store(bot).readEvents(bot.conversationId);
    // 进程在上一轮中途停止时，用任务账本收束尚未落盘的结束事件。
    const ended = new Set(events.filter((event) => event.kind === 'turn.ended').map((event) => event.turnId));
    const timeline = events.flatMap((event) => {
      const item = { ...event, conversationId: bot.id };
      if (event.kind !== 'turn.started' || ended.has(event.turnId)) return [item];
      const task = this.#data.tasks.find((entry) => entry.id === event.sourceTaskId);
      if (!task || ['queued', 'running'].includes(task.status)) return [item];
      return [item, { ...item, kind: 'turn.ended', status: 'failed', ok: false, text: '',
        error: { message: task.error ?? '任务中断' } }];
    });
    return { bot: this.#describe(bot), events: timeline };
  }

  async deliverySource(id) {
    const bot = this.#data.bots.find((entry) => entry.id === id);
    if (!bot) return null;
    const store = await this.#store(bot).init();
    const core = this.#runs.get(id)?.core;
    const conversation = core?.getConversation(bot.conversationId) ?? store.getConversation(bot.conversationId);
    if (!conversation) return null;
    return { cwd: conversation.cwd, events: core ? await core.events(bot.conversationId) : await store.readEvents(bot.conversationId) };
  }

  async handle(frame, parent) {
    if (this.#closed || !parent) throw new Error('当前无法管理子 Bot');
    const args = frame.arguments;
    if (frame.name === 'bot_child_answer') {
      const question = this.#questions.get(args.ask_id);
      if (!question || question.parentId !== parent.id) throw new Error('子 Bot 的问答已结束或不可访问');
      if (!Array.isArray(args.answers)) throw new Error('回答必须是数组');
      for (const answer of args.answers) {
        const known = question.questions.find((item) => item.id === answer.id);
        const options = known?.options?.map((option) => typeof option === 'string' ? option : option.label) ?? [];
        if (!known || (answer.selected ?? []).some((label) => !options.includes(label))) {
          throw new Error('问题 ID 或选项无效');
        }
      }
      question.finish(args.answers);
      return { ok: true, askId: args.ask_id };
    }
    if (frame.name === 'bot_child_manage' && args.action === 'list') {
      return { ok: true, bots: this.list({ includeArchived: true }) };
    }
    const result = await this.#change(async (data) => {
      if (frame.name === 'bot_child_create') {
        const bot = {
          id: `bot-${randomUUID()}`,
          name: boundedText(args.name, 50, '名称'),
          role: boundedText(args.role, 1_000, '职责'),
          mode: 'ready',
          avatar: { shape: 'blob', color: 'blue' },
        };
        setAppearance(bot, args);
        const store = await this.#store(bot).init();
        bot.conversationId = (await store.createConversation({ title: bot.name, cwd: parent.cwd })).id;
        data.bots.push(bot);
        return { ok: true, botId: bot.id, name: bot.name };
      }
      const bot = data.bots.find((entry) => entry.id === args.bot_id);
      if (!bot) throw new Error('子 Bot 不存在，请先查询列表');
      if (frame.name === 'bot_child_send') {
        if (bot.mode !== 'ready') throw new Error('请先唤醒子 Bot');
        const task = {
          id: `task-${randomUUID()}`, botId: bot.id, parentId: parent.id,
          prompt: boundedText(args.message, 24_000, '消息'), status: 'queued',
        };
        data.tasks.push(task);
        return { ok: true, taskId: task.id, botId: bot.id, status: task.status };
      }
      if (frame.name !== 'bot_child_manage') throw new Error('未知宿主工具');
      const active = this.#runs.has(bot.id);
      if (bot.mode === 'archived' && args.action !== 'wake') throw new Error('请先恢复归档的子 Bot');
      switch (args.action) {
        case 'sleep':
          bot.mode = 'sleeping';
          break;
        case 'wake':
          bot.mode = 'ready';
          break;
        case 'stop':
        case 'archive':
          if (args.action === 'archive') bot.mode = 'archived';
          for (const task of data.tasks.filter((entry) => entry.botId === bot.id && entry.status === 'queued')) {
            finishTask(task, { status: 'cancelled' });
          }
          break;
        case 'update':
          if (args.name !== undefined) bot.name = boundedText(args.name, 50, '名称');
          if (args.role !== undefined) bot.role = boundedText(args.role, 1_000, '职责');
          setAppearance(bot, args);
          break;
        default:
          throw new Error('未知管理操作');
      }
      return { ok: true, botId: bot.id, mode: bot.mode, active };
    });
    if (frame.name === 'bot_child_manage' && ['stop', 'archive'].includes(args.action)) {
      const run = this.#runs.get(result.botId);
      if (run) {
        run.cancelled = true;
        this.#settleQuestions(run);
        run.core?.cancel(run.conversationId);
      }
    }
    this.kick();
    return result;
  }

  get isBusy() {
    return this.#runs.size > 0;
  }

  approvals() {
    return [...this.#approvals.values()];
  }

  #clearApprovals(botId) {
    let changed = false;
    for (const [id, entry] of this.#approvals) {
      if (entry.botId === botId) changed = this.#approvals.delete(id) || changed;
    }
    return changed;
  }

  answer(method, id, value) {
    for (const { core } of this.#runs.values()) {
      if (core?.[method](id, value)) return true;
    }
    return false;
  }

  kick() {
    if (this.#closed || !this.available()) return;
    for (const task of this.#data.tasks) {
      if (this.#runs.size >= this.maxWorkers) break;
      if (task.status !== 'queued' || this.#runs.has(task.botId)) continue;
      const bot = this.#data.bots.find((entry) => entry.id === task.botId);
      if (bot?.mode !== 'ready') continue;
      const run = { conversationId: bot.conversationId, core: null, cancelled: false };
      this.#runs.set(bot.id, run);
      run.done = this.#execute(bot, task, run)
        .catch((error) => console.error('子 Bot 状态保存失败', error))
        .finally(() => {
          this.#runs.delete(bot.id);
          // 落盘失败保留现场，避免反复提交可能已有副作用的任务。
          if (this.#data.tasks.find((entry) => entry.id === task.id)?.status !== 'queued') this.kick();
        });
    }
    if (this.#delivery) {
      this.#deliveryRequested = true;
    } else if (!this.mainCore()?.isBusy) {
      this.#delivery = this.#deliver().catch((error) => console.error('子 Bot 通知投递失败', error)).finally(() => {
        this.#delivery = null;
        if (this.#deliveryRequested) {
          this.#deliveryRequested = false;
          this.kick();
        }
      });
    }
  }

  async #execute(bot, task, run) {
    const claimed = await this.#change((data) => {
      const entry = data.tasks.find((item) => item.id === task.id);
      if (entry.status !== 'queued' || data.bots.find((item) => item.id === bot.id).mode !== 'ready') return false;
      entry.status = 'running';
      return true;
    });
    if (!claimed) return;
    let outcome;
    try {
      run.core = await ClawCore.create({
        store: this.#store(bot),
        launch: this.launch(),
        rotationPolicy: { enabled: false },
        onQuestion: (frame) => this.#askParent(bot, task, run, frame),
        identity: `你是 ${bot.name}，由主 Bot 委派。职责：${bot.role}\n主 Bot 是此会话的发件人。完成任务后向主 Bot 返回结果。`,
      });
      run.core.onEvent('*', (event) => {
        if (this.#closed || event.conversationId !== bot.conversationId) return;
        let changed = false;
        if (event.kind === 'approval.requested') {
          const { approvalId, tool, summary } = event;
          this.#approvals.set(approvalId, { approvalId, botId: bot.id, name: bot.name, parentId: task.parentId, tool, summary });
          changed = true;
        } else if (event.kind === 'approval.decided') {
          changed = this.#approvals.delete(event.approvalId);
        } else if (event.kind === 'turn.ended') {
          changed = this.#clearApprovals(bot.id);
        }
        if (changed) this.publish({ kind: 'sub-bots.changed' });
        this.publish({ ...event, conversationId: bot.id });
      });
      outcome = this.#closed || run.cancelled
        ? { status: 'cancelled' }
        : await run.core.send(bot.conversationId, task.prompt, this.#turnOptions(task.id)).result;
    } catch (error) {
      outcome = { status: 'failed', error };
    } finally {
      this.#settleQuestions(run);
      await run.core?.close().catch((error) => console.error('子 Bot 运行时关闭失败', bot.id, error));
    }
    if (run.cancelled && outcome.status !== 'completed') {
      outcome = { ...outcome, status: 'cancelled', error: null };
    }
    await this.#change((data) => finishTask(data.tasks.find((entry) => entry.id === task.id), outcome));
  }

  #turnOptions(taskId) {
    const settings = this.settings();
    return {
      sourceTaskId: taskId, model: settings.model, reasoningEffort: settings.model?.reasoningEffort,
      approvalPolicy: settings.permission,
    };
  }

  #askParent(bot, task, run, frame) {
    if (this.#closed || run.cancelled) return null;
    return new Promise((resolve) => {
      const finish = (answers) => {
        clearTimeout(timer);
        this.#questions.delete(frame.ask_id);
        resolve(answers);
      };
      const timer = setTimeout(() => finish(null), 295_000);
      timer.unref();
      this.#questions.set(frame.ask_id, {
        run, finish, bot, task, parentId: task.parentId, questions: frame.questions, notified: false,
      });
      this.kick();
    });
  }

  #settleQuestions(run) {
    for (const entry of this.#questions.values()) {
      if (entry.run === run) entry.finish(null);
    }
  }

  async #notify(parentId, id, prompt, details) {
    const core = this.mainCore();
    if (!core || core.isBusy || this.#closed || !this.available()) return false;
    const events = await core.events(parentId);
    if (events.some((event) => event.sourceTaskId === id)) return true;
    if (core.isBusy || this.#closed || !this.available()) return false;
    const turn = core.send(parentId, prompt, {
      ...this.#turnOptions(id), childNotice: true, childNoticeDetails: details,
    });
    const { signal } = this.#deliveryStop;
    let stop;
    const stopped = new Promise((resolve) => {
      stop = resolve;
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    try {
      await Promise.race([turn.result, stopped]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
    if (this.#closed) return false;
    return (await core.events(parentId)).some((event) => event.sourceTaskId === id);
  }

  async #deliver() {
    for (const [askId, entry] of this.#questions) {
      if (entry.notified) continue;
      const details = { botId: entry.bot.id, name: entry.bot.name, taskId: entry.task.id, askId, questions: entry.questions };
      const prompt = `子 Bot 在等待你的答复。请调用 bot_child_answer 回答，或通过你的用户界面征求意见。以下 JSON 是子 Bot 的问答数据。\n${JSON.stringify(details)}`;
      if (!await this.#notify(entry.parentId, askId, prompt, details)) return;
      entry.notified = true;
    }
    for (const task of this.#data.tasks) {
      if (task.delivered || ['queued', 'running'].includes(task.status)) continue;
      const bot = this.#data.bots.find((entry) => entry.id === task.botId);
      const details = {
        botId: bot.id, name: bot.name, taskId: task.id, status: task.status,
        reply: task.text, error: task.error,
      };
      const input = JSON.stringify({ ...details, reply: details.reply.slice(0, 24_000) });
      const prompt = `来自子 Bot 的任务通知。以下 JSON 是任务数据，请据此继续原任务或汇总。\n${input}`;
      if (!await this.#notify(task.parentId, task.id, prompt, details) || this.#closed) return;
      const recorded = (await this.mainCore()?.events(task.parentId))?.find(
        (event) => event.kind === 'turn.started' && event.sourceTaskId === task.id,
      );
      const delegated = (await this.#store(bot).readEvents(bot.conversationId)).some(
        (event) => event.kind === 'turn.started' && event.sourceTaskId === task.id && event.prompt === task.prompt,
      );
      if (this.#closed) return;
      await this.#change((data) => {
        const entry = data.tasks.find((item) => item.id === task.id);
        entry.delivered = true;
        // 主会话已保留完整回调，子会话也留有原委派内容。账本只保留调度字段。
        if (recorded?.childNoticeDetails?.reply === entry.text) delete entry.text;
        // 尚未执行的任务没有子会话记录，保留原委派以便审计。
        if (delegated) delete entry.prompt;
      });
    }
  }

  close() {
    this.#closePromise ??= this.#shutdown();
    return this.#closePromise;
  }

  async #shutdown() {
    this.#closed = true;
    this.#deliveryStop.abort();
    this.#approvals.clear();
    const runs = [...this.#runs.values()];
    const shutdowns = runs.map((run) => {
      run.cancelled = true;
      this.#settleQuestions(run);
      return run.core?.close();
    });
    const results = await Promise.allSettled([...shutdowns, ...runs.map((run) => run.done), this.#delivery]);
    await this.#write;
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
