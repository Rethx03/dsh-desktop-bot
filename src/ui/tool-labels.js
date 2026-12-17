/**
 * 工具名 → 中文动词 / 目标提取。
 * 未知工具回退原名，绝不拦截执行。
 */

const LABELS = Object.freeze({
  write: '写入文件',
  edit: '编辑文件',
  read: '读取文件',
  bash: '运行命令',
  pwsh: '运行命令',
  web_search: '搜索网页',
  web_fetch: '读取网页',
  skill: '加载技能',
  todo_write: '更新计划',
  subagent: '派生子代理',
  bot_child_create: '创建子 Bot',
  bot_child_send: '委派给子 Bot',
  bot_child_manage: '管理子 Bot',
  bot_child_answer: '回答子 Bot',
  present: '生成产物',
  import: '导入文件',
  glob: '查找文件',
  grep: '搜索内容',
});

const ICONS = Object.freeze({
  write: 'write',
  edit: 'write',
  read: 'read',
  bash: 'term',
  pwsh: 'term',
  web_search: 'search',
  web_fetch: 'search',
  skill: 'spark',
  todo_write: 'list',
  subagent: 'agents',
  present: 'artifact',
});

/** @param {string} name */
export function toolLabel(name) {
  if (typeof name !== 'string' || name.trim() === '') return '工具';
  return LABELS[name] ?? name;
}

/** @param {string} name */
export function toolIcon(name) {
  return ICONS[name] ?? 'tool';
}

function parseInput(input) {
  if (input && typeof input === 'object') return input;
  if (typeof input !== 'string' || input.trim() === '') return null;
  try {
    const parsed = JSON.parse(input);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const TARGET_KEYS = ['file_path', 'path', 'command', 'url', 'pattern', 'query', 'title', 'task', 'name', 'description', 'skill'];

/** 从工具入参里提取一行目标文本，供工具卡标题使用。 */
export function toolTarget(input, max = 72) {
  const parsed = parseInput(input);
  if (!parsed) {
    const raw = typeof input === 'string' ? input.trim() : '';
    return raw.slice(0, max);
  }
  for (const key of TARGET_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim() !== '') {
      const oneLine = value.replace(/\s+/g, ' ').trim();
      return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
    }
  }
  const compact = JSON.stringify(parsed);
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}
