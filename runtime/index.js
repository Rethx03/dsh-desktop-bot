/**
 * Claw stdio runtime —— 跑在 DSH profile 里的热进程。
 *
 * 与 Claw 核心之间只有 stdin/stdout 的 JSON Lines（docs/PROTOCOL.md）。
 * 一个进程内可连续处理多个 execute：这是相对 DSH 自带 headless runner
 * 唯一的结构性差异（它一进程一轮）。
 *
 * 依赖说明：本包不从 npm 安装 @deepseek-ai/*，而是在运行时从 DSH 安装目录
 * 以绝对 file URL 动态导入（profile 的 node_modules 里没有这些包）。
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createApprovalBridge } from './approval-bridge.js';
import { createQuestionBridge } from './question-bridge.js';
import { buildUserContent, stripAttachmentTokens } from './user-content.js';
import { agentEntry, filePathOf, isFileTool, isSubagentTool, isTodoTool, parseTodoSteps } from './tool-events.js';
import { ContextRegistry, composeInjectedContext } from './context-injection.js';
import { installHostTools } from './host-tools.js';
import { FeatureBridge } from './feature-bridge.js';

export const name = 'claw-runtime';
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'systemPrompt'];

const PROTOCOL_VERSION = 1;
const RUNTIME_NAME = 'claw';

/* ------------------------------------------------------------------ */
/* DSH 安装目录内的模块解析                                              */
/* ------------------------------------------------------------------ */

function installRoot() {
  return process.execPath.replace(/[\\/]DeepSeek Harness\.exe$/i, '');
}

function asarModuleUrl(pkg, entry = 'lib/index.js') {
  const base = `${installRoot()}/resources/app.asar/dsh/node_modules/${pkg}/${entry}`;
  return pathToFileURL(base).href;
}

async function importDsh(pkg, entry) {
  return import(asarModuleUrl(pkg, entry));
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

function contentText(message) {
  const blocks = message?.content ?? [];
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('');
}

function errorFacts(error, fallbackCode) {
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : fallbackCode;
  const message = error instanceof Error && error.message ? error.message : String(error ?? 'runtime error');
  return { code, message };
}

function isSessionNotFound(error) {
  // 只认明确的“会话不存在”信号；其它 resume 失败必须原样抛出，
  // 否则一次真正的损坏会被静默当成“新会话”（违反架构文档 D1）。
  const code = String(error?.code ?? '');
  const errorName = String(error?.name ?? '');
  const message = String(error?.message ?? '');
  if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') return true;
  if (code.endsWith('_NOT_FOUND')) return true;
  if (errorName === 'SessionPersistenceNotFoundError') return true;
  return /^session "[^"]*" (not found|does not exist)/i.test(message);
}

function statusOf(reason, cancelledByHost) {
  // 宿主已经要求停止时，无论 DSH 最后报什么 reason（包括刚好跑完的
  // completed），这一轮对宿主来说都是被用户中止的。
  if (cancelledByHost) return 'cancelled';
  if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') return 'completed';
  return 'failed';
}

/* ------------------------------------------------------------------ */
/* 服务端                                                               */
/* ------------------------------------------------------------------ */

export class StdioServer {
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config ?? {};
    this.live = new Map(); // sessionId -> { handle, agent }
    this.busy = false;
    this.closed = false;
    this.cancelRequested = null;
    this.activeAgent = null;
    this.loaded = null;
    this.modules = null;
    this.bridge = null;
    this.offApproval = null;
    this.activeRequestId = null;
    this.afterTurnPhase = false;
    this.turnTools = new Map();
    this.turnAgents = new Map();
    this.todoSeen = false;
    this.questions = null;
    this.offQuestions = null;
    this.contexts = new ContextRegistry();
    this.offIdentity = null;
    this.offState = null;
    this.features = new FeatureBridge(ctx, (frame) => this.write(frame), (message) => this.log(message));
  }

  log(message) {
    process.stderr.write(`[claw-runtime] ${message}\n`);
  }

  write(frame) {
    if (this.closed) return;
    const tagged = this.afterTurnPhase && !['result', 'dsh_card', 'dsh_control_result'].includes(frame.type)
      ? { ...frame, after_turn: true } : frame;
    process.stdout.write(`${JSON.stringify({ v: PROTOCOL_VERSION, ...tagged })}\n`);
  }

  protocolError(code, message, requestId) {
    this.write({ type: 'protocol_error', ...(requestId ? { request_id: requestId } : {}), code, message });
  }

  async start() {
    this.loaded = this.ctx.get('loader')?.await?.() ?? Promise.resolve();
    await this.loaded;
    this.registerPromptContexts();
    this.modules = await this.loadModules();
    this.features.start();
    if (process.env.CLAW_HOST_BOT_TOOLS === '1' && this.ctx.get('tools')) {
      const { defineTool } = await importDsh('@deepseek-ai/dsh-tools');
      this.hostTools = installHostTools(this, defineTool, this.ctx.get('tools'));
    }
    if (this.ctx.get('approval')) {
      this.bridge = createApprovalBridge({
        sendFrame: (frame) => this.write(frame),
        timeoutMs: this.config.approvalTimeoutMs ?? 300_000,
      });
      this.offApproval = this.ctx.on(
        'approval/request',
        (req, next) => this.handleApproval(req, next),
        { global: true },
      );
    }
    if (this.ctx.get('userQuestions')) {
      this.questions = createQuestionBridge({
        sendFrame: (frame) => this.write(frame),
        timeoutMs: this.config.questionTimeoutMs ?? 300_000,
      });
      this.offQuestions = this.ctx.on(
        'user-questions/request',
        (request, next) => this.handleQuestion(request, next),
        { global: true },
      );
    }
    this.write({
      type: 'ready',
      runtime: RUNTIME_NAME,
      protocol_version: PROTOCOL_VERSION,
      capabilities: {
        session_resume: true,
        session_cancel: true,
        approval: Boolean(this.bridge),
        questions: Boolean(this.questions),
        context: Boolean(this.offIdentity || this.offState),
      },
    });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    lines.on('line', (line) => {
      void this.handleLine(line);
    });
    lines.on('close', () => this.shutdown());
    this.log('ready');
  }

  /**
   * 把 Claw 的身份和常驻状态接入 DSH 的提示词管线：
   *   - 身份是 system section（稳定、压缩后重建）；
   *   - 状态是动态 runtime context（变化才追加，压缩后自动重注入）。
   * 两者都按 sessionId 读取，运行时里可同时服务多个 Claw 会话。
   */
  registerPromptContexts() {
    const systemPrompt = this.ctx.get('systemPrompt');
    if (!systemPrompt) {
      this.log('systemPrompt service unavailable; context injection disabled');
      return;
    }
    try {
      this.offIdentity = systemPrompt.section({
        name: 'claw:identity',
        order: 10,
        interpolate: false,
        text: (assembly) => this.contexts.identityFor(assembly),
      });
      this.offState = systemPrompt.context({
        name: 'claw:state',
        order: 200,
        interpolate: false,
        text: (assembly) => this.contexts.stateFor(assembly),
      });
    } catch (error) {
      this.log(`prompt context registration failed: ${errorFacts(error, 'CONTEXT_REGISTER_FAILED').message}`);
      this.offIdentity?.();
      this.offState?.();
      this.offIdentity = null;
      this.offState = null;
    }
  }

  async loadModules() {
    const [llm, agent, approval] = await Promise.all([
      importDsh('@deepseek-ai/dsh-llm'),
      importDsh('@deepseek-ai/dsh-agent'),
      importDsh('@deepseek-ai/dsh-user-approval'),
    ]).catch((error) => {
      throw new Error(`cannot load DSH modules from ${installRoot()}: ${errorFacts(error, 'MODULE_LOAD_FAILED').message}`);
    });
    return {
      createUserMessage: llm.createUserMessage,
      installModelSelection: agent.installModelSelection,
      setApprovalPolicy: approval.setApprovalPolicy,
    };
  }

  async handleLine(line) {
    if (!line.trim()) return;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      this.protocolError('CLAW_INVALID_COMMAND', 'command is not JSON');
      return;
    }
    if (command?.v !== PROTOCOL_VERSION) {
      this.protocolError('CLAW_INVALID_COMMAND', `unsupported protocol version: ${String(command?.v)}`, command?.request_id);
      return;
    }
    switch (command.type) {
      case 'execute':
        if (this.busy) {
          this.protocolError('CLAW_BUSY', 'this runtime accepts one execute at a time', command.request_id);
          return;
        }
        await this.execute(command);
        return;
      case 'cancel':
        this.requestCancel(command.request_id);
        return;
      case 'approval_reply':
        this.bridge?.reply(command.approval_id, command.decision);
        return;
      case 'question_reply':
        this.questions?.reply(command.ask_id, command.answers);
        return;
      case 'host_tool_reply':
        this.hostTools?.reply(command);
        return;
      case 'dsh_control':
        try {
          await this.features.control(command);
          this.write({ type: 'dsh_control_result', request_id: command.request_id, ok: true });
        } catch (error) {
          this.write({ type: 'dsh_control_result', request_id: command.request_id, ok: false, error: errorFacts(error, 'DSH_CONTROL_FAILED').message });
        }
        return;
      case 'models':
        await this.handleModels();
        return;
      case 'shutdown':
        this.shutdown();
        return;
      default:
        this.protocolError('CLAW_INVALID_COMMAND', `unknown command type: ${String(command.type)}`, command.request_id);
    }
  }

  /**
   * 宿主停止当前轮次：记下请求，并在该请求确实是当前 execute 时，
   * 用 DSH 自己的用户停止语义中止正在跑的回合（见 agent.cancel）。
   */
  requestCancel(requestId) {
    if (!requestId) return;
    // 只接受「当前请求」或「当前没有活动请求」的取消；迟到的旧 request
    // cancel 不能覆盖正在跑的这一轮。
    if (this.activeRequestId && this.activeRequestId !== requestId) return;
    this.cancelRequested = requestId;
    if (this.activeRequestId !== requestId) return;
    this.abortActiveTurn();
  }

  /**
   * DSH 的 agent.cancel(cause) 默认会清空收件箱并中止在跑的回合，
   * 与 DSH UI 的停止按钮一致；这里只负责把宿主 cancel 映射过去。
   */
  abortActiveTurn() {
    const agent = this.activeAgent;
    // 会话/agent 还没解析出来时没有可中止的对象；cancelRequested 会在
    // resolveAgent 之后拦住 followup。
    if (!agent) return;
    if (typeof agent?.cancel !== 'function') {
      this.log('cancel unavailable: DSH agent.cancel is not a function; the active turn cannot be aborted');
      return;
    }
    try {
      agent.cancel({ kind: 'user' });
    } catch (error) {
      this.log(`cancel failed: ${errorFacts(error, 'CANCEL_FAILED').message}`);
    }
  }

  async execute(command) {
    const requestId = command.request_id;
    const sessionId = command.session_id;
    const hasAttachments = Array.isArray(command.attachments) && command.attachments.length > 0;
    if (!requestId || !sessionId || (!command.prompt && !hasAttachments) || !command.cwd) {
      this.protocolError('CLAW_INVALID_COMMAND', 'execute requires request_id, session_id, cwd and prompt or attachments', requestId);
      return;
    }
    this.contexts.set(sessionId, command.context);
    this.busy = true;
    this.turnTools.clear();
    this.turnAgents.clear();
    this.todoSeen = false;
    let agent = null;
    let handle = null;
    let resumed = false;
    let disposeEvents = () => {};
    let assistantText = '';
    let turnEnd = null;

    try {
      this.activeRequestId = requestId;
      const resolved = await this.resolveAgent(command);
      agent = resolved.agent;
      handle = resolved.handle;
      resumed = resolved.resumed;
      this.activeAgent = agent;

      // 已经活着的 DSH agent 不会重新读取 agentOptions；把本轮要求的模型/思考强度
      // 作为显式选择写入，确保设置页改动从下一轮立即生效（会话日志也会记录该选择）。
      if (command.model && agent.model?.select) {
        const desired = {
          provider: command.model.provider,
          model: command.model.id,
          ...(command.reasoning_effort ? { reasoningEffort: String(command.reasoning_effort) } : {}),
        };
        const current = agent.model.current?.();
        const same = current
          && current.provider === desired.provider
          && current.model === desired.model
          && (current.reasoningEffort ?? null) === (desired.reasoningEffort ?? null);
        if (!same) agent.model.select(desired);
      }

      await agent.whenIdle();
      if (this.bridge) {
        const policy = command.approval_policy === 'ask' ? 'ask' : 'never';
        try {
          const approval = this.ctx.get('approval');
          if (approval && approval.overrideOf(agent.session) !== policy) {
            this.modules.setApprovalPolicy(agent.session, policy);
          }
        } catch (error) {
          this.log(`set approval policy failed: ${errorFacts(error, 'APPROVAL_POLICY_FAILED').message}`);
        }
      }
      this.write({ type: 'session', request_id: requestId, session_id: sessionId, resumed });
      try {
        this.features.bind(agent);
      } catch (error) {
        this.log(`无法读取 DSH 功能状态：${errorFacts(error, 'DSH_FEATURE_BIND_FAILED').message}`);
      }

      const onSessionEvent = (session, event) => {
        if (String(session?.id) !== String(sessionId)) return;
        try {
          this.forwardSessionEvent(requestId, sessionId, event, {
            onText: (text) => {
              assistantText += text;
            },
            onEnd: (reason) => {
              turnEnd = reason;
            },
          });
        } catch (error) {
          this.log(`forward error: ${errorFacts(error, 'FORWARD_FAILED').message}`);
        }
      };
      const offSession = this.ctx.on('session/event', onSessionEvent);
      const offStream = this.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
        if (String(subject?.id) !== String(sessionId)) return;
        if (frame?.type !== 'chunk') return;
        const chunk = frame.chunk;
        if (chunk?.type === 'text-delta' && chunk.text) {
          assistantText += chunk.text;
          this.write({ type: 'text', request_id: requestId, content: chunk.text });
        } else if (chunk?.type === 'reasoning-delta' && chunk.text) {
          this.write({ type: 'thinking', request_id: requestId, content: chunk.text });
        }
      });
      disposeEvents = () => {
        offSession?.();
        offStream?.();
      };

      let status = 'cancelled';
      let mainTurnEnd = null;
      if (this.cancelRequested !== requestId) {
        const userContent = await buildUserContent(
          { ...command, prompt: stripAttachmentTokens(command.prompt) },
          this.ctx.get('attachments'),
        );
        // 取消可能发生在准备附件/构建消息的 await 期间；这时不要开启新回合。
        if (this.cancelRequested !== requestId) {
          const injectedContext = composeInjectedContext(this.contexts.get(sessionId));
          if (injectedContext) {
            agent.inject(this.modules.createUserMessage({
              content: [{ type: 'text', text: injectedContext }],
              source: { kind: 'claw-memory' },
            }));
          }
          agent.followup(this.modules.createUserMessage({
            content: userContent,
            source: { kind: command.child_notice === true ? 'claw-child-notice' : 'user' },
          }));
          await agent.whenIdle();
          status = statusOf(turnEnd, this.cancelRequested === requestId);
          mainTurnEnd = turnEnd;
        }
      }

      const mainText = assistantText;
      let afterTurn = null;

      // 自发反馈：主回合成功结束后，在同一会话里追加一次「小动作」。
      // 这是协议层能力（execute.after_turn），不是 UI 假动画。
      const afterPrompt = command.after_turn?.prompt;
      if (afterPrompt && status === 'completed' && this.cancelRequested !== requestId) {
        assistantText = '';
        turnEnd = null;
        this.afterTurnPhase = true;
        try {
          agent.followup(this.modules.createUserMessage({
            content: [{ type: 'text', text: afterPrompt }],
            source: { kind: 'user' },
          }));
          await agent.whenIdle();
          afterTurn = { status: statusOf(turnEnd, false), output: assistantText };
        } catch (error) {
          afterTurn = { status: 'failed', output: assistantText, error: errorFacts(error, 'CLAW_AFTER_TURN_FAILED') };
        } finally {
          this.afterTurnPhase = false;
        }
        if (this.cancelRequested === requestId) status = 'cancelled';
      }

      this.write({
        type: 'result',
        request_id: requestId,
        status,
        session_id: sessionId,
        output: mainText,
        stop_reason: mainTurnEnd?.kind ?? (status === 'cancelled' ? 'aborted' : 'unknown'),
        resume_rejected: false,
        ...(afterTurn === null ? {} : { after_turn: afterTurn }),
        ...(status === 'failed'
          ? {
              error: mainTurnEnd?.kind === 'error' && mainTurnEnd.error
                ? { code: mainTurnEnd.error.code ?? 'CLAW_TURN_FAILED', message: mainTurnEnd.error.message ?? 'model error' }
                : mainTurnEnd?.kind === 'aborted'
                  ? { code: 'CLAW_CANCELLED_UNEXPECTEDLY', message: 'runtime cancelled a turn that the host did not cancel' }
                  : { code: 'CLAW_TURN_FAILED', message: `turn ended with reason "${mainTurnEnd?.kind ?? 'unknown'}"` },
            }
          : {}),
      });
    } catch (error) {
      const facts = errorFacts(error, 'CLAW_EXECUTION_FAILED');
      this.log(`execute failed: ${facts.code} ${facts.message}`);
      if (error?.stack) this.log(String(error.stack).split('\n').slice(0, 4).join('\n'));
      const resumeRejected = error?.resumeRejected === true || facts.code === 'CLAW_RESUME_REJECTED';
      this.write({
        type: 'result',
        request_id: requestId,
        status: 'failed',
        session_id: sessionId,
        resume_rejected: resumeRejected,
        ...(resumeRejected
          ? { error: { code: 'CLAW_RESUME_REJECTED', message: facts.message } }
          : { error: facts }),
      });
    } finally {
      disposeEvents();
      this.cancelRequested = null;
      this.activeRequestId = null;
      this.activeAgent = null;
      this.busy = false;
      if (handle) {
        this.live.set(sessionId, { handle, agent });
      }
    }
  }

  /**
   * approval/request 瀑布的应答者。
   * 返回值必须是 DSH 的封闭词表：allowed-once / rejected / cancelled / unavailable。
   */
  async handleApproval(req, next) {
    if (!this.bridge || !this.activeRequestId) return next();
    const sessionId = String(req?.agent?.session?.id ?? '');
    const decision = await this.bridge.decide({
      requestId: this.activeRequestId,
      sessionId,
      callId: req?.callId === undefined ? undefined : String(req.callId),
      tool: req?.toolName ?? 'tool',
      summary: req?.reason ?? req?.toolName ?? 'approval required',
      signal: req?.signal,
    });
    this.log(`approval ${decision} tool=${req?.toolName ?? '?'}`);
    return decision;
  }

  /** user-questions/request 瀑布的应答者：等宿主点选，拿不到答案就放行给下一个。 */
  async handleQuestion(request, next) {
    if (!this.questions || !this.activeRequestId) return next();
    const answers = await this.questions.decide({
      requestId: this.activeRequestId,
      questions: request?.questions ?? [],
      signal: request?.signal,
    });
    if (answers === null) return next();
    return { answers };
  }

  /** 模型目录：provider → model → reasoning options。 */
  async handleModels() {
    const llm = this.ctx.get('llm');
    if (!llm?.listProviders) {
      this.protocolError('CLAW_MODELS_UNAVAILABLE', 'llm service is not available in this profile');
      return;
    }
    const providers = [];
    for (const provider of llm.listProviders()) {
      const models = [];
      try {
        for (const model of await llm.listModels(provider.id)) {
          let reasoningOptions = [];
          try {
            const info = await llm.resolveModelInfo(provider.id, model.id);
            const efforts = info?.reasoning?.efforts ?? [];
            reasoningOptions = efforts.map((effort) => ({
              id: String(effort.id),
              name: effort.name,
              ...(info?.reasoning?.defaultEffort === effort.id ? { default: true } : {}),
            }));
          } catch {
            // 有的 provider 不支持解析推理档位，降级为空。
          }
          models.push({ id: model.id, name: model.name, reasoning_options: reasoningOptions });
        }
      } catch (error) {
        this.log(`models for provider ${provider.id} failed: ${errorFacts(error, 'MODELS_FAILED').message}`);
      }
      providers.push({ provider: provider.id, name: provider.name, models });
    }
    this.write({ type: 'models', providers });
  }

  /**
   * 工具结果里的图片块 → image 帧（data URL）。
   * 走 ctx.attachments.readImage 读字节；读不到或过大就跳过，不影响本轮。
   */
  async emitImages(requestId, content) {
    const attachments = this.ctx.get('attachments');
    if (!attachments?.readImage || !Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== 'image' || !block.attachment) continue;
      try {
        const stored = await attachments.readImage(block.attachment);
        const bytes = stored?.data;
        if (!bytes || bytes.byteLength === 0 || bytes.byteLength > 4_000_000) continue;
        const mediaType = block.attachment.mediaType ?? 'image/png';
        this.write({
          type: 'image',
          request_id: requestId,
          src: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
          caption: block.attachment.name ?? '',
        });
      } catch (error) {
        this.log(`image read failed: ${errorFacts(error, 'IMAGE_READ_FAILED').message}`);
      }
    }
  }

  /**
   * session_id 由 host 生成：
   *   1) 本进程里活着 → 直接复用（热路径）
   *   2) 持久化里有 → resume
   *   3) 都没有 → create（仅此一种情况允许“新建”）
   */
  async resolveAgent(command) {
    const sessionId = command.session_id;
    const expectExisting = command.expect_existing === true;
    // 只有「DSH 注册表里仍是同一个 agent」时才走热路径。
    // 会话所有权可能已经在上轮结束时被回收（append 会报
    // "cannot append outside a SessionStore"），那种情况必须重新 resume。
    const liveEntry = this.live.get(sessionId);
    if (liveEntry) {
      const registered = this.ctx.agents.get(sessionId);
      if (registered === liveEntry.agent) return { ...liveEntry, resumed: true };
      this.live.delete(sessionId);
    }

    const setup = (agentCtx) => {
      this.modules.installModelSelection?.(agentCtx);
    };
    const agentOptions = command.model
      ? {
          provider: command.model.provider,
          model: command.model.id,
          ...(command.reasoning_effort ? { reasoningEffort: command.reasoning_effort } : {}),
        }
      : undefined;

    try {
      const handle = await this.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
      const resumedCwd = handle.agent?.session?.header?.cwd;
      if (resumedCwd !== undefined && resumedCwd !== command.cwd) {
        throw Object.assign(new Error(`session was recorded in "${resumedCwd}", not "${command.cwd}"`), { code: 'CLAW_CWD_MISMATCH' });
      }
      return { handle, agent: handle.agent, resumed: true };
    } catch (error) {
      if (!isSessionNotFound(error)) throw error;
      if (expectExisting) {
        throw Object.assign(
          new Error(`expected DSH session "${sessionId}" to exist, but it is gone`),
          { code: 'CLAW_RESUME_REJECTED', resumeRejected: true, cause: error },
        );
      }
    }

    const handle = await this.ctx.agents.create({
      sessionId,
      meta: { cwd: command.cwd },
      agentOptions: agentOptions ?? this.defaultAgentOptions(),
      setup,
    });
    return { handle, agent: handle.agent, resumed: false };
  }

  defaultAgentOptions() {
    const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.();
    if (!selection) return undefined;
    return { ...selection };
  }

  forwardSessionEvent(requestId, sessionId, event, sinks) {
    switch (event.type) {
      case 'tool/call': {
        const callId = String(event.data.callId);
        const name = event.data.name;
        const args = event.data.arguments;
        this.turnTools.set(callId, { name, args });

        if (isTodoTool(name)) {
          const parsed = parseTodoSteps(args);
          if (parsed) {
            this.write({
              type: this.todoSeen ? 'progress' : 'plan',
              request_id: requestId,
              title: parsed.title,
              steps: parsed.steps,
            });
            this.todoSeen = true;
          }
        }
        if (isSubagentTool(name)) {
          this.turnAgents.set(callId, agentEntry(name, callId, args));
          this.write({ type: 'agents', request_id: requestId, agents: [...this.turnAgents.values()] });
        }

        this.write({
          type: 'tool_call',
          request_id: requestId,
          call_id: callId,
          name,
          arguments: args,
        });
        return;
      }
      case 'tool/result': {
        const message = event.data.message;
        void this.emitImages(requestId, message?.content);
        const callId = String(message?.toolCallId ?? message?.content?.[0]?.toolCallId ?? 'unknown');
        const name = event.data.error?.name ?? 'tool';
        const info = this.turnTools.get(callId);
        const failed = message?.isError === true || event.data.error !== undefined;

        if (info && isFileTool(info.name) && !failed) {
          const filePath = filePathOf(info.args);
          if (filePath) {
            this.write({
              type: 'artifact',
              request_id: requestId,
              path: filePath,
              name: filePath.split(/[\\/]/).pop(),
              action: info.name,
            });
          }
        }
        if (info && isSubagentTool(info.name)) {
          const entry = this.turnAgents.get(callId);
          if (entry) entry.state = failed ? 'closed' : 'idle';
          this.write({ type: 'agents', request_id: requestId, agents: [...this.turnAgents.values()] });
        }

        this.write({
          type: 'tool_result',
          request_id: requestId,
          call_id: callId,
          name,
          output: contentText(message),
          is_error: message?.isError === true || event.data.error !== undefined,
        });
        return;
      }
      case 'assistant/message':
        if (event.data.usage) {
          this.write({
            type: 'usage',
            request_id: requestId,
            provider: event.data.message?.source?.provider,
            model: event.data.message?.source?.model,
            input_tokens: event.data.usage.inputTokens ?? 0,
            output_tokens: event.data.usage.outputTokens ?? 0,
            ...(event.data.usage.cacheReadTokens === undefined ? {} : { cache_read_tokens: event.data.usage.cacheReadTokens }),
            ...(event.data.usage.cacheWriteTokens === undefined ? {} : { cache_write_tokens: event.data.usage.cacheWriteTokens }),
          });
        }
        return;
      case 'turn/end':
        sinks.onEnd(event.data.reason);
        return;
      default:
        return;
    }
  }

  shutdown() {
    if (this.closed) return;
    this.features.close();
    this.closed = true;
    this.hostTools?.close();
    this.bridge?.rejectAll();
    this.offApproval?.();
    this.questions?.rejectAll();
    this.offQuestions?.();
    this.offIdentity?.();
    this.offIdentity = null;
    this.offState?.();
    this.offState = null;
    try {
      this.ctx.get('appExit')?.(0);
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(0), 300).unref();
  }
}

/* ------------------------------------------------------------------ */
/* 插件入口                                                             */
/* ------------------------------------------------------------------ */

export function apply(ctx, config) {
  const server = new StdioServer(ctx, config);
  server.start().catch((error) => {
    process.stderr.write(`[claw-runtime] fatal: ${errorFacts(error, 'START_FAILED').message}\n`);
    try {
      ctx.get('appExit')?.(1);
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(1), 100).unref();
  });
}
