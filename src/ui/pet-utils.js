/**
 * 桌宠模式的纯逻辑：回复摘要、文件待命队列与当前轮次裁剪。
 * 不碰 DOM，方便单测。
 */

export const PET_ANSWER_MAX = 4000;
export const PET_FILE_LIMIT = 8;
export const PET_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const PET_CARD_KINDS = new Set([
  'thinking', 'tool', 'ask', 'plan', 'progress', 'agents', 'artifact', 'question', 'image', 'notice',
]);

/**
 * 桌宠头顶同一时间只显示一个元素：
 *   - 运行中：优先显示尚未处理的确认 / 提问，否则显示最新的过程组件；一个组件都没有时显示打字点。
 *   - 结束后：只显示最终汇总回答（除非已经到期）；没有汇总时保留最新的提示卡片。
 */
export function selectPetDisplay(messages, options = {}) {
  const busy = options.busy === true;
  const finalText = typeof options.finalText === 'string' ? options.finalText : '';
  const answerExpired = options.answerExpired === true;
  const components = (Array.isArray(messages) ? messages : [])
    .filter((message) => PET_CARD_KINDS.has(message?.kind));

  let pendingPrompt = null;
  for (let index = components.length - 1; index >= 0; index -= 1) {
    const message = components[index];
    if ((message.kind === 'ask' || message.kind === 'question')
      && (message.status === 'pending' || message.status === undefined)) {
      pendingPrompt = message;
      break;
    }
  }
  const latest = components.length > 0 ? components[components.length - 1] : null;

  if (busy) {
    const component = pendingPrompt ?? latest;
    return { component, answer: false, typing: !component };
  }
  if (finalText.trim() !== '') {
    return { component: null, answer: !answerExpired, typing: false };
  }
  return { component: latest, answer: false, typing: false };
}

/**
 * 把全屏鼠标坐标换算成 Blobmark 的视线方向（x 向右、y 向上，范围 [-1, 1]）。
 * 以头像中心为原点、头像到屏幕最远边的距离为归一化半径，这样鼠标在整个屏幕
 * 内移动时都有连续的视线变化，而不是只在宠物窗口附近才变化。
 *
 * @param {{x:number,y:number}} cursor 屏幕坐标
 * @param {{x:number,y:number}} center 头像中心的屏幕坐标
 * @param {{x?:number,y?:number,width?:number,height?:number}} bounds 屏幕范围
 * @returns {[number, number] | null}
 */
export function computePetGaze(cursor, center, bounds) {
  const x = Number(cursor?.x);
  const y = Number(cursor?.y);
  const centerX = Number(center?.x);
  const centerY = Number(center?.y);
  const left = Number(bounds?.x ?? 0);
  const top = Number(bounds?.y ?? 0);
  const width = Number(bounds?.width);
  const height = Number(bounds?.height);
  if (![x, y, centerX, centerY, left, top, width, height].every(Number.isFinite)
    || width <= 0 || height <= 0) {
    return null;
  }
  const right = left + width;
  const bottom = top + height;
  const horizontalRange = Math.max(centerX - left, right - centerX, 1);
  const verticalRange = Math.max(centerY - top, bottom - centerY, 1);
  const clamp = (value) => Math.max(-1, Math.min(1, value)) || 0;
  return [
    clamp((x - centerX) / horizontalRange),
    clamp(-(y - centerY) / verticalRange),
  ];
}

/**
 * 只保留最近一轮的事件。
 *
 * 桌宠只在形象正上方展示当前这一轮的过程组件；没有 turn.started 的零散事件
 * 不足以构成一轮，直接忽略。
 *
 * @param {Array<object>} events
 * @returns {{ events: Array<object>, running: boolean, started: boolean }}
 */
export function latestTurnEvents(events) {
  const list = Array.isArray(events) ? events : [];
  let start = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.kind === 'turn.started') {
      start = index;
      break;
    }
  }
  if (start < 0) return { events: [], running: false, started: false };
  const turn = list.slice(start);
  const running = !turn.some((event) => event?.kind === 'turn.ended');
  return { events: turn, running, started: true };
}

/**
 * 桌宠上方的最终汇总回答：原文交给 Markdown 渲染，这里只负责兜住长度。
 *
 * 超过上限就按码点截断（不会截出半个代理对），并告诉界面该给「在工作台查看」入口。
 */
export function clipPetAnswer(text, max = PET_ANSWER_MAX) {
  const source = String(text ?? '');
  const limit = Math.max(1, Math.floor(Number(max) || PET_ANSWER_MAX));
  const chars = Array.from(source);
  if (chars.length <= limit) return { text: source, capped: false };
  const head = chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd();
  return { text: `${head}…`, capped: true };
}

/**
 * 从一次拖放里挑出可以进入待命队列的文件。
 * 超限或超大小的文件单独计数，调用方据此提示用户。
 *
 * @param {Array<{name?: string, size?: number}>} files
 * @param {{ existing?: number, limit?: number, maxBytes?: number }} [options]
 * @returns {{ accepted: Array<object>, rejectedLimit: number, rejectedSize: number, rejectedEmpty: number }}
 */
export function pickPetFiles(files, options = {}) {
  const existing = Math.max(0, Math.floor(Number(options.existing) || 0));
  const limit = Math.max(0, Math.floor(Number(options.limit ?? PET_FILE_LIMIT)));
  const maxBytes = Math.max(0, Number(options.maxBytes ?? PET_FILE_MAX_BYTES));
  const accepted = [];
  let rejectedLimit = 0;
  let rejectedSize = 0;
  let rejectedEmpty = 0;

  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.name !== 'string' || file.name.trim() === '') {
      rejectedEmpty += 1;
      continue;
    }
    if (Number(file.size) > maxBytes) {
      rejectedSize += 1;
      continue;
    }
    if (existing + accepted.length >= limit) {
      rejectedLimit += 1;
      continue;
    }
    accepted.push(file);
  }
  return { accepted, rejectedLimit, rejectedSize, rejectedEmpty };
}

/** 文件在桌宠脚边显示的类别，用于图标配色与扩展名徽标。 */
export function petFileKind(name, mediaType = '') {
  const mime = String(mediaType ?? '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  const ext = extensionOf(name).toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'ico'].includes(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (['doc', 'docx', 'rtf', 'odt'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'csv', 'tsv', 'ods'].includes(ext)) return 'sheet';
  if (['ppt', 'pptx', 'odp'].includes(ext)) return 'slides';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archive';
  if ([
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'py', 'go', 'rs', 'java', 'kt',
    'c', 'h', 'cpp', 'hpp', 'cs', 'html', 'css', 'scss', 'sh', 'ps1', 'bat',
    'yml', 'yaml', 'toml', 'xml', 'sql', 'vue', 'svelte',
  ].includes(ext)) return 'code';
  if (['txt', 'md', 'markdown', 'log', 'ini', 'conf'].includes(ext)) return 'text';
  return 'file';
}

/** 文件名最后一段扩展名（不含点，保持原大小写）。 */
export function extensionOf(name) {
  const base = String(name ?? '').replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1);
}

/** 大小文案：桌宠脚边的列表比工作台更紧凑。 */
export function formatPetFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / 1024 / 1024).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
