/**
 * 线协议的单一真相源：命令构造、帧解析、事件翻译。
 * 规格见 docs/PROTOCOL.md —— 改这里必须同步改 runtime/index.js。
 */

export const PROTOCOL_VERSION = 1;
export const RUNTIME_NAME = 'claw';

export const RESULT_STATUS = Object.freeze({
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

export const APPROVAL_DECISIONS = Object.freeze(['allow', 'allow_session', 'deny']);

export const ERROR_CODES = Object.freeze({
  SPAWN_FAILED: 'CLAW_SPAWN_FAILED',
  HANDSHAKE_TIMEOUT: 'CLAW_HANDSHAKE_TIMEOUT',
  TURN_TIMEOUT: 'CLAW_TURN_TIMEOUT',
  MISSING_RESULT: 'CLAW_MISSING_RESULT',
  RESUME_REJECTED: 'CLAW_RESUME_REJECTED',
  RUNTIME_EXIT: 'CLAW_RUNTIME_EXIT',
  BUSY: 'CLAW_BUSY',
  INVALID_FRAME: 'CLAW_INVALID_FRAME',
});

/** runtime → host 的全部帧类型。 */
export const FRAME_TYPES = Object.freeze([
  'ready',
  'session',
  'text',
  'thinking',
  'tool_call',
  'tool_result',
  'plan',
  'progress',
  'artifact',
  'agents',
  'question',
  'image',
  'usage',
  'approval',
  'host_tool_request',
  'models',
  'dsh_card',
  'dsh_control_result',
  'result',
  'protocol_error',
]);

/** host → runtime 的全部命令类型。 */
export const COMMAND_TYPES = Object.freeze(['execute', 'cancel', 'approval_reply', 'question_reply', 'host_tool_reply', 'models', 'dsh_control', 'shutdown']);

const REQUEST_SCOPED = new Set(['session', 'text', 'thinking', 'tool_call', 'tool_result', 'plan', 'progress', 'artifact', 'agents', 'question', 'image', 'usage', 'approval', 'host_tool_request', 'result']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/* ------------------------------------------------------------------ */
/* 命令构造                                                             */
/* ------------------------------------------------------------------ */

export function buildExecute({
  requestId,
  sessionId,
  cwd,
  prompt,
  model,
  reasoningEffort,
  approvalPolicy,
  afterTurn,
  attachments,
  context,
  expectExisting,
  childNotice,
}) {
  return {
    v: PROTOCOL_VERSION,
    type: 'execute',
    request_id: requestId,
    session_id: sessionId,
    cwd,
    prompt,
    ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(approvalPolicy ? { approval_policy: approvalPolicy } : {}),
    ...(afterTurn?.prompt ? { after_turn: { prompt: afterTurn.prompt } } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(context ? { context } : {}),
    ...(typeof expectExisting === 'boolean' ? { expect_existing: expectExisting } : {}),
    ...(childNotice ? { child_notice: true } : {}),
  };
}

export function buildCancel(requestId) {
  return { v: PROTOCOL_VERSION, type: 'cancel', request_id: requestId };
}

export function buildApprovalReply(approvalId, decision) {
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new Error(`unknown approval decision: ${decision}`);
  }
  return { v: PROTOCOL_VERSION, type: 'approval_reply', approval_id: approvalId, decision };
}

export function buildQuestionReply(askId, answers) {
  return { v: PROTOCOL_VERSION, type: 'question_reply', ask_id: askId, answers: answers ?? null };
}

export function buildShutdown() {
  return { v: PROTOCOL_VERSION, type: 'shutdown' };
}

export function buildModels() {
  return { v: PROTOCOL_VERSION, type: 'models' };
}

/* ------------------------------------------------------------------ */
/* 帧解析                                                               */
/* ------------------------------------------------------------------ */

/**
 * @param {string} line 一行 JSON 文本
 * @returns {{ok:true, frame:object} | {ok:false, code:string, message:string}}
 */
export function parseLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'empty line' };

  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: `not JSON: ${trimmed.slice(0, 80)}` };
  }
  if (!isObject(value)) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'frame must be a JSON object' };
  }
  if (value.v !== PROTOCOL_VERSION) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: `unsupported protocol version: ${String(value.v)}` };
  }
  if (!isNonEmptyString(value.type) || !FRAME_TYPES.includes(value.type)) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: `unknown frame type: ${String(value.type)}` };
  }

  const problem = validateFrame(value);
  if (problem) return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: problem };
  return { ok: true, frame: value };
}

function validateFrame(frame) {
  if (REQUEST_SCOPED.has(frame.type) && !isNonEmptyString(frame.request_id)) {
    return `${frame.type} requires request_id`;
  }
  switch (frame.type) {
    case 'session':
      return isNonEmptyString(frame.session_id) ? null : 'session requires session_id';
    case 'text':
    case 'thinking':
      return typeof frame.content === 'string' ? null : `${frame.type} requires content`;
    case 'tool_call':
      return isNonEmptyString(frame.call_id) && isNonEmptyString(frame.name) ? null : 'tool_call requires call_id and name';
    case 'host_tool_request':
      return isNonEmptyString(frame.call_id) && isNonEmptyString(frame.name) && isObject(frame.arguments)
        ? null : 'host_tool_request requires call_id, name and arguments';
    case 'tool_result':
      return isNonEmptyString(frame.call_id) ? null : 'tool_result requires call_id';
    case 'plan':
    case 'progress':
      return Array.isArray(frame.steps) ? null : `${frame.type} requires steps[]`;
    case 'artifact':
      return isNonEmptyString(frame.path) ? null : 'artifact requires path';
    case 'agents':
      return Array.isArray(frame.agents) ? null : 'agents requires agents[]';
    case 'question':
      return isNonEmptyString(frame.ask_id) && Array.isArray(frame.questions) ? null : 'question requires ask_id and questions[]';
    case 'image':
      return isNonEmptyString(frame.src) ? null : 'image requires src';
    case 'approval':
      return isNonEmptyString(frame.approval_id) ? null : 'approval requires approval_id';
    case 'models':
      return Array.isArray(frame.providers) ? null : 'models requires providers[]';
    case 'dsh_card': {
      const card = frame.card;
      if (!isNonEmptyString(frame.session_id) || !isObject(card) || !isNonEmptyString(card.id)) return 'dsh_card requires session_id and card.id';
      if (card.kind === 'delivery') {
        return isNonEmptyString(card.cwd) && Array.isArray(card.files) && card.files.every((file) => isObject(file) && isNonEmptyString(file.path))
          ? null : 'delivery requires cwd and files with paths';
      }
      return ['job', 'goal', 'workflow'].includes(card.kind) ? null : 'unknown DSH card kind';
    }
    case 'dsh_control_result':
      return isNonEmptyString(frame.request_id) && typeof frame.ok === 'boolean'
        && (frame.ok || isNonEmptyString(frame.error)) ? null : 'invalid DSH control reply';
    case 'result':
      return Object.values(RESULT_STATUS).includes(frame.status) ? null : `result.status must be one of ${Object.values(RESULT_STATUS)}`;
    case 'protocol_error':
      return isNonEmptyString(frame.code) ? null : 'protocol_error requires code';
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* 事件翻译                                                             */
/* ------------------------------------------------------------------ */

/**
 * 帧 → Claw 事件（UI 唯一认识的事件词表）。
 * 未知帧返回 null，由调用方决定是否记日志。
 */
export function translate(frame) {
  const base = {
    from: frame.type,
    requestId: frame.request_id ?? null,
    ...(frame.after_turn === true ? { afterTurn: true } : {}),
  };
  switch (frame.type) {
    case 'dsh_card':
      return { ...base, kind: 'dsh.card', sessionId: frame.session_id, card: frame.card };
    case 'session':
      return { ...base, kind: 'session.bound', sessionId: frame.session_id, resumed: frame.resumed === true };
    case 'text':
      return { ...base, kind: 'assistant.delta', text: frame.content };
    case 'thinking':
      return { ...base, kind: 'reasoning.delta', text: frame.content };
    case 'tool_call':
      return { ...base, kind: 'tool.started', callId: frame.call_id, tool: frame.name, input: frame.arguments };
    case 'tool_result':
      return {
        ...base,
        kind: 'tool.finished',
        callId: frame.call_id,
        tool: frame.name ?? 'tool',
        output: frame.output ?? '',
        isError: frame.is_error === true,
      };
    case 'plan':
      return { ...base, kind: 'plan.updated', title: frame.title ?? '任务计划', steps: frame.steps };
    case 'progress':
      return { ...base, kind: 'progress.updated', title: frame.title ?? '任务进度', steps: frame.steps };
    case 'artifact':
      return {
        ...base,
        kind: 'artifact.created',
        path: frame.path,
        name: frame.name ?? frame.path.split(/[\\/]/).pop(),
        action: frame.action ?? 'write',
      };
    case 'agents':
      return { ...base, kind: 'agents.updated', agents: frame.agents };
    case 'question':
      return {
        ...base,
        kind: 'question.asked',
        askId: frame.ask_id,
        questions: frame.questions.map((question) => ({
          id: question.id,
          text: question.question ?? question.text ?? '',
          detail: question.detail ?? '',
          header: question.header ?? '',
          options: (question.options ?? []).map((option) => (typeof option === 'string' ? option : option.label)),
          optionDetails: (question.options ?? []).map((option) => (typeof option === 'string'
            ? { label: option }
            : { label: option.label, ...(option.description ? { description: option.description } : {}) })),
          multiSelect: question.multi_select === true || question.multiSelect === true,
        })),
      };
    case 'image':
      return { ...base, kind: 'image.created', src: frame.src, caption: frame.caption ?? '' };
    case 'usage':
      return {
        ...base,
        kind: 'usage.reported',
        provider: frame.provider ?? null,
        model: frame.model ?? null,
        usage: {
          inputTokens: frame.input_tokens ?? 0,
          outputTokens: frame.output_tokens ?? 0,
          cacheReadTokens: frame.cache_read_tokens ?? 0,
          cacheWriteTokens: frame.cache_write_tokens ?? 0,
        },
      };
    case 'approval':
      return {
        ...base,
        kind: 'approval.requested',
        approvalId: frame.approval_id,
        callId: frame.call_id ?? null,
        tool: frame.tool ?? 'tool',
        summary: frame.summary ?? '',
        options: Array.isArray(frame.options) ? frame.options : ['allow', 'deny'],
      };
    case 'result':
      return {
        ...base,
        kind: 'turn.ended',
        status: frame.status,
        sessionId: frame.session_id,
        text: frame.output ?? '',
        stopReason: frame.stop_reason ?? null,
        resumeRejected: frame.resume_rejected === true,
        error: frame.error ?? null,
        ...(frame.after_turn === undefined ? {} : { afterTurn: frame.after_turn }),
      };
    case 'protocol_error':
      return { ...base, kind: 'run.failed', code: frame.code, message: frame.message ?? '' };
    default:
      return null;
  }
}
