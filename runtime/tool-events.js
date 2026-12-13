/**
 * 工具调用 → 结构化消息的解析层（纯函数，可单测）。
 *
 * DSH 的工具入参是 JSON 字符串；这里把「计划 / 子代理 / 文件产物」三类
 * 从通用 tool_call 里识别出来，供 runtime 发对应帧。
 */

const TODO_TOOLS = ['todo_write', 'update_plan', 'todo', 'plan', 'write_todos'];
const SUBAGENT_TOOLS = ['subagent', 'subagent_fork', 'spawn_agent', 'task', 'agent'];

/** @param {string} name */
export function isTodoTool(name) {
  return typeof name === 'string' && TODO_TOOLS.includes(name);
}

/** @param {string} name */
export function isSubagentTool(name) {
  return typeof name === 'string' && SUBAGENT_TOOLS.includes(name);
}

/** @param {string} name */
export function isFileTool(name) {
  return name === 'write' || name === 'edit';
}

export function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const STATE_MAP = {
  pending: 'todo',
  todo: 'todo',
  not_started: 'todo',
  in_progress: 'run',
  inprogress: 'run',
  doing: 'run',
  running: 'run',
  active: 'run',
  completed: 'done',
  complete: 'done',
  done: 'done',
  finished: 'done',
  failed: 'fail',
  error: 'fail',
  blocked: 'fail',
};

function normalizeState(value) {
  const key = String(value ?? '').toLowerCase();
  return STATE_MAP[key] ?? 'todo';
}

function normalizeStep(item) {
  if (typeof item === 'string') return { text: item.trim(), state: 'todo' };
  if (!item || typeof item !== 'object') return null;
  const text = item.content ?? item.text ?? item.title ?? item.task ?? item.label;
  if (typeof text !== 'string' || text.trim() === '') return null;
  const rawState = item.status ?? item.state;
  const state = rawState === undefined && typeof item.done === 'boolean'
    ? (item.done ? 'done' : 'todo')
    : normalizeState(rawState);
  return { text: text.trim(), state };
}

/**
 * 从 todo 类工具入参提取步骤。
 * @returns {{title:string, steps:Array<{text:string,state:string}>}|null}
 */
export function parseTodoSteps(argumentsValue) {
  const parsed = parseJson(argumentsValue);
  if (!parsed) return null;
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed.todos ?? parsed.steps ?? parsed.items ?? parsed.plan ?? parsed.tasks);
  if (!Array.isArray(list)) return null;
  const steps = list.map(normalizeStep).filter(Boolean);
  if (steps.length === 0) return null;
  const title = typeof parsed.title === 'string' && parsed.title.trim() !== '' ? parsed.title.trim() : '任务计划';
  return { title, steps };
}

/** 从 write/edit 工具入参里取文件路径。 */
export function filePathOf(argumentsValue) {
  const parsed = parseJson(argumentsValue);
  if (!parsed) return null;
  const candidate = parsed.file_path ?? parsed.path ?? parsed.filePath;
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : null;
}

/** 子代理工具调用 → 一条 agent 条目。 */
export function agentEntry(name, callId, argumentsValue) {
  const parsed = parseJson(argumentsValue) ?? {};
  const task =
    (typeof parsed.task === 'string' && parsed.task) ||
    (typeof parsed.description === 'string' && parsed.description) ||
    (typeof parsed.prompt === 'string' && parsed.prompt.slice(0, 60)) ||
    '';
  return {
    id: String(callId),
    name: typeof parsed.name === 'string' && parsed.name ? parsed.name : name,
    state: 'running',
    task: task.length > 80 ? `${task.slice(0, 79)}…` : task,
  };
}
