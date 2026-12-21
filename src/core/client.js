/**
 * RuntimeClient —— Claw 核心与 claw-runtime 的唯一连接。
 *
 * 职责：
 *   - 起/停子进程、握手、超时；
 *   - 把命令与帧按 request_id 关联；
 *   - 把帧翻译成 Claw 事件推给上层；
 *   - 进程异常退出时，把未完成的轮次收敛成明确失败（绝不静默当成功）。
 *
 * 不做的事：不做会话持久化、不决定 session_id、不重试。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  ERROR_CODES,
  RESULT_STATUS,
  buildApprovalReply,
  buildCancel,
  buildExecute,
  buildModels,
  buildQuestionReply,
  buildShutdown,
  parseLine,
  translate,
} from '../protocol/index.js';

let requestSeq = 0;

function nextRequestId() {
  requestSeq += 1;
  return `req-${Date.now().toString(36)}-${requestSeq}`;
}

export class RuntimeClient {
  #child = null;
  #readline = null;
  #stderrReadline = null;
  #ready = null;
  #started = false;
  #closed = false;
  #closing = null;
  #active = null;
  #listeners = new Set();
  #pendingApprovals = new Map();
  #modelsWaiter = null;
  #dshControls = new Map();

  /**
   * @param {object} options
   * @param {string} options.command 可执行文件
   * @param {string[]} [options.args]
   * @param {string} [options.cwd]
   * @param {Record<string,string>} [options.env]
   * @param {number} [options.handshakeTimeoutMs]
   * @param {(frame:object) => Promise<string>|string} [options.onApproval] 返回 allow/allow_session/deny
   * @param {(line:string) => void} [options.onStderr]
   */
  constructor({
    command,
    args = [],
    cwd,
    env = {},
    handshakeTimeoutMs = 20_000,
    onApproval = null,
    onQuestion = null,
    onHostTool = null,
    onStderr = null,
  }) {
    if (!command) throw new Error('RuntimeClient requires a command');
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.onApproval = onApproval;
    this.onQuestion = onQuestion;
    this.onHostTool = onHostTool;
    this.onStderr = onStderr;
  }

  get isAlive() {
    return this.#started && !this.#closed && !this.#closing;
  }

  /** 订阅 Claw 事件（已翻译）。返回退订函数。 */
  onEvent(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        /* 监听器异常不能影响协议处理 */
      }
    }
  }

  /** 启动子进程并等待 ready 帧。 */
  async start() {
    if (this.#started) throw new Error('client already started');
    this.#child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(Object.assign(new Error(`handshake timed out after ${this.handshakeTimeoutMs}ms`), { code: ERROR_CODES.HANDSHAKE_TIMEOUT }));
      }, this.handshakeTimeoutMs);
      this.#ready = {
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        seen: false,
      };
    });

    this.#child.on('error', (error) => {
      const failure = Object.assign(new Error(`failed to spawn runtime: ${error.message}`), { code: ERROR_CODES.SPAWN_FAILED });
      this.#ready?.reject(failure);
      this.#failActive(ERROR_CODES.RUNTIME_EXIT, failure.message);
    });

    this.#child.on('close', (code, signal) => {
      this.#closed = true;
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      if (this.#modelsWaiter) {
        const waiter = this.#modelsWaiter;
        this.#modelsWaiter = null;
        waiter.reject(Object.assign(new Error(`runtime exited (${reason}) before models reply`), { code: ERROR_CODES.RUNTIME_EXIT }));
      }
      this.#ready?.reject(Object.assign(new Error(`runtime exited during handshake (${reason})`), { code: ERROR_CODES.RUNTIME_EXIT }));
      this.#failActive(ERROR_CODES.RUNTIME_EXIT, `runtime exited (${reason}) before sending result`);
      for (const waiter of this.#dshControls.values()) waiter.reject(new Error(`DSH 运行时已退出（${reason}）`));
      this.#emit({ kind: 'runtime.exited', requestId: null });
    });

    this.#readline = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    this.#readline.on('line', (line) => this.#handleLine(line));

    if (this.#child.stderr) {
      this.#stderrReadline = createInterface({ input: this.#child.stderr, crlfDelay: Infinity });
      this.#stderrReadline.on('line', (line) => {
        if (line.trim() && this.onStderr) this.onStderr(line);
      });
    }

    const ready = await readyPromise;
    this.#started = true;
    this.#emit({ kind: 'runtime.ready', capabilities: ready.capabilities ?? {}, from: 'ready', requestId: null });
    return ready;
  }

  #handleLine(line) {
    if (!line.trim()) return;
    const parsed = parseLine(line);
    if (!parsed.ok) {
      this.#emit({ kind: 'run.failed', code: parsed.code, message: parsed.message, from: 'parse', requestId: null });
      return;
    }
    const frame = parsed.frame;

    if (!this.#ready?.seen) {
      if (frame.type !== 'ready') {
        this.#ready?.reject(Object.assign(new Error(`first frame must be ready, got ${frame.type}`), { code: ERROR_CODES.INVALID_FRAME }));
        return;
      }
      this.#ready.seen = true;
      this.#ready.resolve(frame);
      return;
    }

    if (frame.type === 'approval') {
      void this.#handleApproval(frame);
      return;
    }
    if (frame.type === 'question') {
      void this.#handleQuestion(frame);
      return;
    }
    if (frame.type === 'models') {
      const waiter = this.#modelsWaiter;
      this.#modelsWaiter = null;
      waiter?.resolve(frame.providers ?? []);
      return;
    }
    if (frame.type === 'dsh_card') {
      this.#emit(translate(frame));
      return;
    }
    if (frame.type === 'dsh_control_result') {
      const waiter = this.#dshControls.get(frame.request_id);
      if (frame.ok) waiter?.resolve();
      else waiter?.reject(new Error(frame.error));
      return;
    }
    if (frame.type === 'protocol_error') {
      this.#emit(translate(frame));
      if (frame.request_id) this.#finish(frame.code, frame.request_id, frame.message);
      return;
    }

    const active = this.#active;
    if (frame.type === 'host_tool_request') {
      if (active?.requestId === frame.request_id) void this.#handleHostTool(frame);
      return;
    }
    if (active && frame.request_id !== active.requestId) {
      // 迟到/串台的帧：丢弃，不影响当前轮。
      return;
    }
    this.#emit(translate(frame));
  }

  async #handleApproval(frame) {
    this.#emit(translate(frame));
    let decision = 'deny';
    if (this.onApproval) {
      try {
        const answered = await this.onApproval(frame);
        if (['allow', 'allow_session', 'deny'].includes(answered)) decision = answered;
      } catch {
        decision = 'deny';
      }
    }
    if (this.#closed) return;
    this.send(buildApprovalReply(frame.approval_id, decision));
  }

  async #handleHostTool(frame) {
    let result;
    try {
      if (!this.onHostTool) throw new Error('宿主工具不可用');
      result = await this.onHostTool(frame);
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (this.#active?.requestId === frame.request_id) {
      this.send({
        v: frame.v, type: 'host_tool_reply', request_id: frame.request_id, call_id: frame.call_id, result,
      });
    }
  }

  async #handleQuestion(frame) {
    this.#emit(translate(frame));
    let answers = null;
    if (this.onQuestion) {
      try {
        const answered = await this.onQuestion(frame);
        if (Array.isArray(answered) && answered.length > 0) answers = answered;
      } catch {
        answers = null;
      }
    }
    if (this.#closed) return;
    this.send(buildQuestionReply(frame.ask_id, answers));
  }

  /** 原样发送一条命令（返回是否写入成功）。 */
  send(command) {
    const stdin = this.#child?.stdin;
    if (!this.#child || this.#closed || !stdin?.writable) return false;
    try {
      // 注意：write() 返回 false 只表示「超过管道缓冲（背压）」，不是写失败。
      // 把背压当失败会让所有 >16KB 的命令（例如带图片的 prompt）被误判成 runtime 已退出。
      stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 发起一轮。
   * @returns {{requestId:string, cancel:()=>void, result:Promise<object>}}
   */
  execute({
    sessionId,
    prompt,
    cwd,
    model = null,
    reasoningEffort = null,
    approvalPolicy = null,
    afterTurn = null,
    attachments = null,
    context = null,
    expectExisting,
    childNotice,
    turnTimeoutMs = 0,
  }) {
    if (!this.isAlive) throw Object.assign(new Error('runtime is not ready'), { code: ERROR_CODES.RUNTIME_EXIT });
    if (this.#active) throw Object.assign(new Error('runtime is busy'), { code: ERROR_CODES.BUSY });
    if (!sessionId) throw new Error('execute requires sessionId (Claw 生成并持有)');
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (typeof prompt !== 'string' || (prompt.trim() === '' && !hasAttachments)) {
      throw new Error('execute requires a non-empty prompt or attachments');
    }

    const requestId = nextRequestId();
    const events = [];
    let settle;
    const result = new Promise((resolve) => {
      settle = resolve;
    });

    // 所有收尾路径（正常、超时、崩溃、写失败）都走这一个 finish，
    // 保证定时器和监听器一定被清理——否则事件循环会被挂住。
    let settled = false;
    let unsubscribe = () => {};
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      if (this.#active?.requestId === requestId) this.#active = null;
      settle(outcome);
    };

    if (turnTimeoutMs > 0) {
      timer = setTimeout(() => {
        const message = `turn exceeded ${turnTimeoutMs}ms`;
        this.#emit({ kind: 'run.failed', code: ERROR_CODES.TURN_TIMEOUT, message, from: 'timeout', requestId });
        this.cancel(requestId);
        // 单轮 runtime 仍可能被旧任务占用，不能让下一轮复用它。
        void this.close();
        this.#finish(ERROR_CODES.TURN_TIMEOUT, requestId, message);
      }, turnTimeoutMs);
    }

    this.#active = { requestId, events, finish };

    unsubscribe = this.onEvent((event) => {
      if (event.requestId !== requestId) return;
      events.push(event);
      if (event.kind === 'turn.ended') finish(this.#toOutcome(event, events));
    });

    const command = buildExecute({
      requestId,
      sessionId,
      cwd: cwd ?? this.cwd ?? process.cwd(),
      prompt,
      model,
      reasoningEffort,
      approvalPolicy,
      afterTurn,
      attachments,
      context,
      expectExisting,
      childNotice,
    });
    if (!this.send(command)) {
      finish({
        ok: false,
        status: RESULT_STATUS.FAILED,
        sessionId: null,
        text: '',
        stopReason: null,
        resumeRejected: false,
        error: { code: ERROR_CODES.RUNTIME_EXIT, message: 'runtime stdin is not writable' },
        events,
      });
    }

    return {
      requestId,
      cancel: () => this.cancel(requestId),
      result,
    };
  }

  cancel(requestId) {
    if (!requestId) return false;
    return this.send(buildCancel(requestId));
  }

  async controlDsh({ sessionId, kind, id, action, revision }) {
    if (!this.isAlive) throw new Error('DSH 运行时当前离线');
    const requestId = nextRequestId();
    await new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        this.#dshControls.delete(requestId);
        settle(value);
      };
      const waiter = { resolve: () => finish(resolve), reject: (error) => finish(reject, error) };
      const timer = setTimeout(() => waiter.reject(new Error('DSH 动作回执超时')), 5_000);
      this.#dshControls.set(requestId, waiter);
      if (!this.send({ v: 1, type: 'dsh_control', request_id: requestId, session_id: sessionId, kind, id, action, revision })) {
        waiter.reject(new Error('无法向 DSH 发送动作'));
      }
    });
  }

  /** 拉取模型目录（providers → models → reasoning options）。 */
  listModels({ timeoutMs = 15_000 } = {}) {
    if (!this.isAlive) {
      return Promise.reject(Object.assign(new Error('runtime is not ready'), { code: ERROR_CODES.RUNTIME_EXIT }));
    }
    if (this.#modelsWaiter) {
      return Promise.reject(Object.assign(new Error('models request already pending'), { code: ERROR_CODES.BUSY }));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#modelsWaiter = null;
        reject(Object.assign(new Error('models request timed out'), { code: ERROR_CODES.TURN_TIMEOUT }));
      }, timeoutMs);
      this.#modelsWaiter = {
        resolve: (providers) => {
          clearTimeout(timer);
          resolve(providers);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      if (!this.send(buildModels())) {
        clearTimeout(timer);
        this.#modelsWaiter = null;
        reject(Object.assign(new Error('runtime stdin is not writable'), { code: ERROR_CODES.RUNTIME_EXIT }));
      }
    });
  }

  #finish(code, requestId, message) {
    const active = this.#active;
    if (!active || active.requestId !== requestId) return;
    active.finish({
      ok: false,
      status: RESULT_STATUS.FAILED,
      sessionId: active.events.findLast((event) => event.kind === 'session.bound')?.sessionId ?? null,
      text: active.events
        .filter((event) => event.kind === 'assistant.delta' && !event.afterTurn)
        .map((event) => event.text).join(''),
      stopReason: null,
      resumeRejected: false,
      error: { code, message },
      events: active.events,
    });
  }

  #failActive(code, message) {
    if (this.#active) this.#finish(code, this.#active.requestId, message);
  }

  #toOutcome(event, events) {
    return {
      ok: event.status === RESULT_STATUS.COMPLETED,
      status: event.status,
      sessionId: event.sessionId,
      text: event.text,
      stopReason: event.stopReason,
      resumeRejected: event.resumeRejected,
      error: event.error,
      afterTurn: event.afterTurn ?? null,
      events,
    };
  }

  /** 优雅关闭：发 shutdown，等退出，必要时强杀。 */
  close({ timeoutMs = 3_000 } = {}) {
    this.#closing ??= this.#shutdown(timeoutMs);
    return this.#closing;
  }

  async #shutdown(timeoutMs) {
    if (!this.#child || this.#closed) return;
    this.send(buildShutdown());
    const child = this.#child;
    const exited = new Promise((resolve) => {
      if (this.#closed) return resolve();
      child.once('close', resolve);
    });
    const timer = setTimeout(() => {
      if (!this.#closed) child.kill();
    }, timeoutMs);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
      this.#readline?.close();
      this.#stderrReadline?.close();
      this.#closed = true;
    }
  }
}

export { buildExecute, buildCancel, buildApprovalReply, buildShutdown };
