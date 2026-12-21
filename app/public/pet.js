import {
  mountBlobMark,
  AVATAR_PRESETS,
  COLOR_OPTIONS,
  SHAPE_OPTIONS,
  actionDurationMs,
  resolveAvatarAction,
} from 'blobmark/vanilla';
import 'blobmark/style.css';
import { renderMarkdown } from 'claw-messages/markdown';
import 'claw-messages/styles.css';
import { ChatModel } from '../../src/ui/chat-model.js';
import {
  PET_ANSWER_MAX,
  PET_FILE_LIMIT,
  clipPetAnswer,
  computePetGaze,
  extensionOf,
  formatPetFileSize,
  latestTurnEvents,
  petFileKind,
  pickPetFiles,
  selectPetDisplay,
} from '../../src/ui/pet-utils.js';
import { normalizePetEyes } from '../../src/core/avatar-eyes.js';
import './pet.css';

const $ = (id) => document.getElementById(id);
const root = $('pet-root');
const toastEl = $('pet-toast');
const replyStack = $('reply-stack');
const replySlot = $('reply-slot');
const answerEl = $('pet-answer');
const answerTextEl = $('pet-answer-text');
const answerFootEl = $('pet-answer-foot');
const answerChevEl = $('pet-answer-chev');
const answerLinkEl = $('pet-answer-link');
const typingEl = $('pet-typing');
const petUnit = $('pet-unit');
const stage = $('pet-stage');
const avatarEl = $('avatar');
const fileTray = $('file-tray');
const fileStack = $('file-stack');
const fileList = $('file-list');

const PET_CHANNEL = 'dsh-desktop-bot:pet';
const THEME_KEY = 'dsh-desktop-bot:theme';
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DRAG_THRESHOLD = 6;
const ANSWER_DISMISS_MS = 3000;
/** 展开后给足阅读时间；期间有动作会顺延，但不会一直挂着。 */
const ANSWER_EXPANDED_DISMISS_MS = 20000;
/** 收起时露出的高度、展开后的最大高度：两个值都量出来交给样式做过渡。 */
const ANSWER_COLLAPSED_H = 76;
const ANSWER_EXPANDED_H = 220;
/** 退场动画时长，和 pet.css 里的 is-leaving / --out 动画保持一致。 */
const LEAVE_MS = 190;
/** 待机微动作的间隔区间：太久不动会显得僵，太密会抢走视线跟随。 */
const IDLE_MIN_MS = 4800;
const IDLE_MAX_MS = 11000;
const IDLE_GLANCE_MS = 1100;
/** 提交后迟迟收不到 turn.started 时，回服务端重新对齐，避免一直卡在处理中。 */
const TURN_WATCHDOG_MS = 8000;

const ICONS = {
  spark: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 9.4 6l4.2 1.4-4.2 1.4L8 13l-1.4-4.2L2.4 7.4 6.6 6 8 1.8Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M12.6 2.4v2.2M11.5 3.5h2.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
  tool: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.6 2.5a3.2 3.2 0 0 0-4 4L2.8 10.3l2.9 2.9 3.8-3.8a3.2 3.2 0 0 0 4-4L11.2 7.7 8.9 5.4l1.7-2.9Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.6" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5.5a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  list: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.6 4.2h7M5.6 8h7M5.6 11.8h7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="3.2" cy="4.2" r="0.9" fill="currentColor"/><circle cx="3.2" cy="8" r="0.9" fill="currentColor"/><circle cx="3.2" cy="11.8" r="0.9" fill="currentColor"/></svg>',
  progress: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 11.5V8.8M8 11.5V4.6M13 11.5V6.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  agents: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="4.8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.25"/><circle cx="3.6" cy="11.6" r="1.7" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="12.4" cy="11.6" r="1.7" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6.8 6.7 4.4 10m4.8-3.3 2.4 3.3" stroke="currentColor" stroke-width="1.1"/></svg>',
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.2 2.4H5a1.6 1.6 0 0 0-1.6 1.6v8a1.6 1.6 0 0 0 1.6 1.6h6a1.6 1.6 0 0 0 1.6-1.6V6.2L9.2 2.4Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M9.2 2.4v3.8h3.4" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
  question: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.3 6.3a1.8 1.8 0 1 1 2.8 1.5c-.7.4-1.1.8-1.1 1.7" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><circle cx="8" cy="11.3" r=".7" fill="currentColor"/></svg>',
  image: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.4" y="3" width="11.2" height="10" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.25"/><circle cx="5.6" cy="6.1" r="1" fill="currentColor"/><path d="m3.5 11.4 3-3 2.2 2.1 1.8-1.8 2 2" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  alert: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.6 13.4 12H2.6L8 2.6Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M8 6.3v2.9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8" cy="11" r=".65" fill="currentColor"/></svg>',
  chevron: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 4.4 6 7.8l3.4-3.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  close: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2.8 2.8 6.4 6.4M9.2 2.8 2.8 9.2" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
};

let state = null;
let avatar = null;
let avatarKey = '';
let activeConversationId = null;
let conversationRequestSeq = 0;
let turnModel = new ChatModel();
let turnRunning = false;
let finalTurnText = '';
let turnEventSeq = 0;
let submitInFlight = 0;
let awaitingTurn = false;
let lastBusy = false;
let eventSource = null;
let eventsDown = false;
let channel = null;
let toastTimer = null;
let feedTimer = null;
let replyFrame = 0;

/** 用户手动展开过的卡片；需要人处理的卡片第一次出现时也会自动放进来。 */
const openCards = new Set();
const autoOpened = new Set();
let visibleCard = null;
let answerDismissTimer = 0;
let answerExpired = false;
/** 用户点开了被截断的短答；展开期间不自动消失。 */
let answerExpanded = false;

let pendingFiles = [];
let fileSeq = 0;
/** 待命文件对应的 DOM 节点，按 id 记住，渲染时只增删变化的部分。 */
const fileNodes = new Map();
let trayHideTimer = 0;
let filePinOpen = false;

let dragDepth = 0;
let dropActive = false;
let press = null;

/* ---------------- 待机动作管理 ---------------- */

let petVisible = true;
let idleTimer = 0;
let glanceTimer = 0;
/** 行为动作预计播完的时间点；在此之前不插入待机微动作。 */
let actionUntil = 0;
let turnWatchdog = 0;

/* ---------------- 基础工具 ---------------- */

function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text ?? '');
  return node;
}

function clipText(text, max = 26) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `${response.status}`);
  }
  return response.json();
}

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

function showToast(text, tone = '') {
  if (!text) return;
  toastEl.textContent = text;
  toastEl.dataset.tone = tone;
  clearTimeout(toastTimer);
  toastEl.classList.remove('is-leaving');
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.classList.add('is-leaving');
    toastTimer = setTimeout(() => {
      toastTimer = 0;
      toastEl.hidden = true;
      toastEl.classList.remove('is-leaving');
    }, LEAVE_MS);
  }, 3200);
}

function latestConversation(conversations) {
  return [...(conversations ?? [])]
    .sort((a, b) => String(b?.createdAt ?? '').localeCompare(String(a?.createdAt ?? '')))[0] ?? null;
}

/* ---------------- 桌面形象 ---------------- */

function themeValue() {
  return state?.settings?.theme === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  root.dataset.theme = value;
  document.documentElement.dataset.theme = value;
  answerTextEl.dataset.theme = value;
  try {
    localStorage.setItem(THEME_KEY, value);
  } catch {
    // 缓存写不进去不影响使用，下次显示仍会重新拉设置。
  }
}

function cachedTheme() {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

function avatarLook() {
  const saved = state?.settings?.avatar ?? {};
  const preset = AVATAR_PRESETS[saved.preset] ?? AVATAR_PRESETS.classic;
  return {
    shape: SHAPE_OPTIONS.some((option) => option.id === saved.shape) ? saved.shape : preset.shape,
    color: COLOR_OPTIONS.some((option) => option.id === saved.color) ? saved.color : preset.color,
    eyes: normalizePetEyes(saved.eyes),
  };
}

function syncAvatar(force = false) {
  const look = avatarLook();
  const key = `${look.shape}:${look.color}:${look.eyes.mode}:${look.eyes.color ?? ''}`;
  if (!force && avatar && key === avatarKey) return;
  avatar?.destroy();
  avatarEl.textContent = '';
  avatar = mountBlobMark(avatarEl, { ...look, size: 148, interactive: false });
  avatarKey = key;
  lastGazeDirection = null;
  actionUntil = 0;
  applyGaze(true);
  // 形象是新建的：把运行状态和待机节奏补回去，否则忙时也会停在待机。
  syncBusyVisual(true);
  scheduleIdle();
}

function applyState(next) {
  state = next;
  applyTheme(themeValue());
  syncAvatar();
}

let gazeCursor = null;
let gazeBounds = null;
let lastGazeDirection = null;

function applyGaze(force = false) {
  if (!avatar || !gazeCursor || !gazeBounds) return;
  const mark = avatarEl.querySelector('.blob-mark') ?? avatarEl;
  const rect = mark.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const direction = computePetGaze(
    gazeCursor,
    {
      x: Number(window.screenX) + rect.left + rect.width / 2,
      y: Number(window.screenY) + rect.top + rect.height / 2,
    },
    gazeBounds,
  );
  if (!direction) return;
  // 鼠标静止时不要反复调用 gaze：Blobmark 每次 gaze 都会唤醒待机动画，
  // 无限唤醒会让形象一直播放 Idle 动作而无法 settle。
  if (!force && lastGazeDirection
    && Math.abs(direction[0] - lastGazeDirection[0]) < 0.001
    && Math.abs(direction[1] - lastGazeDirection[1]) < 0.001) {
    return;
  }
  lastGazeDirection = direction;
  avatar.gaze(direction);
  scheduleIdle();
}

function handleCursorMessage(message) {
  if (!message || typeof message !== 'object') return;
  const x = Number(message.x);
  const y = Number(message.y);
  const bounds = message.bounds;
  const bx = Number(bounds?.x);
  const by = Number(bounds?.y);
  const bw = Number(bounds?.width);
  const bh = Number(bounds?.height);
  if (![x, y, bx, by, bw, bh].every(Number.isFinite) || bw <= 0 || bh <= 0) return;
  gazeCursor = { x, y };
  gazeBounds = { x: bx, y: by, width: bw, height: bh };
  applyGaze();
  syncPetInteractive(gazeCursor);
}

/* ---------------- 待机动作管理 ---------------- */

/**
 * Blobmark 每次 gaze / poke / play 都会唤醒动作并在 idle 状态下 1.4 秒后收起，
 * 所以待机节奏由这里统一编排：有交互就顺延，空闲时偶尔眨眼、瞥一眼或点个头，
 * 忙、拖动、拖放期间一律不插动作。
 */
function idleBlocked() {
  return !avatar || !petVisible || isBusy() || dropActive || Boolean(press?.dragging);
}

function scheduleIdle() {
  clearTimeout(idleTimer);
  idleTimer = 0;
  if (idleBlocked()) return;
  idleTimer = setTimeout(runIdleTick, IDLE_MIN_MS + Math.random() * (IDLE_MAX_MS - IDLE_MIN_MS));
}

function runIdleTick() {
  idleTimer = 0;
  if (idleBlocked()) return;
  const wait = actionUntil - Date.now();
  if (wait > 0) {
    idleTimer = setTimeout(runIdleTick, wait + 400);
    return;
  }

  const roll = Math.random();
  if (roll < 0.5) {
    avatar.blink();
  } else if (roll < 0.88) {
    const directions = ['left', 'right', 'up', 'down'];
    avatar.look(directions[Math.floor(Math.random() * directions.length)]);
    clearTimeout(glanceTimer);
    glanceTimer = setTimeout(() => {
      glanceTimer = 0;
      // 瞥完把视线还给鼠标，鼠标没动时也保持原来的朝向。
      if (idleBlocked() || !lastGazeDirection) return;
      avatar.gaze(lastGazeDirection);
    }, IDLE_GLANCE_MS);
  } else {
    playAction('nod');
  }
  scheduleIdle();
}

/** 播放行为动作，并记住它大概什么时候结束。 */
function playAction(id) {
  if (!avatar) return;
  avatar.play(id);
  actionUntil = Math.max(actionUntil, Date.now() + actionDurationMs(resolveAvatarAction(id)));
  scheduleIdle();
}

function stopIdle() {
  clearTimeout(idleTimer);
  idleTimer = 0;
  clearTimeout(glanceTimer);
  glanceTimer = 0;
}

/* ---------------- 回复：过程组件与短答 ---------------- */

function statusLabelTool(status) {
  if (status === 'run') return '进行中';
  if (status === 'ok') return '完成';
  if (status === 'fail') return '失败';
  if (status === 'idle') return '已停止';
  return '';
}

function describeCard(message) {
  switch (message.kind) {
    case 'thinking':
      return {
        icon: 'spark',
        title: message.done ? '已思考' : '正在思考',
        meta: clipText(message.text || '推理过程', 26),
        tone: message.done ? '' : 'run',
      };
    case 'tool':
      return {
        icon: 'tool',
        title: message.action || '工具',
        meta: message.target || statusLabelTool(message.status),
        tone: message.status === 'run' ? 'run' : message.status === 'ok' ? 'ok' : message.status === 'fail' ? 'fail' : '',
      };
    case 'ask': {
      const pending = message.status === 'pending';
      return {
        icon: 'lock',
        title: message.title || '需要确认',
        meta: pending ? '等待确认' : message.status === 'allowed' ? '已允许' : '已拒绝',
        tone: pending ? 'pending' : message.status === 'allowed' ? 'ok' : 'fail',
        pending,
      };
    }
    case 'plan':
      return {
        icon: 'list',
        title: message.title || '任务计划',
        meta: `${(message.steps ?? []).length} 步`,
      };
    case 'progress': {
      const steps = Array.isArray(message.steps) ? message.steps : [];
      const done = steps.filter((step) => (step?.state ?? step?.status) === 'done').length;
      const running = steps.some((step) => (step?.state ?? step?.status) === 'run');
      return {
        icon: 'progress',
        title: message.title || '任务进度',
        meta: `${done}/${steps.length}`,
        tone: running ? 'run' : '',
      };
    }
    case 'agents': {
      const agents = Array.isArray(message.agents) ? message.agents : [];
      const running = agents.filter((agent) => agent.state === 'running').length;
      return {
        icon: 'agents',
        title: message.title || '子代理',
        meta: `${running} 进行中 / 共 ${agents.length}`,
        tone: running ? 'run' : '',
      };
    }
    case 'artifact':
      return { icon: 'file', title: message.name || '产物', meta: message.meta || '产物' };
    case 'delivery':
      return { icon: 'file', title: message.title || '交付文件', meta: `${message.items.length} 个文件` };
    case 'job':
    case 'goal':
    case 'workflow':
      return {
        icon: 'progress', title: message.title,
        meta: message.status === 'paused' ? '已暂停' : statusLabelTool(message.status),
        tone: ['run', 'ok', 'fail'].includes(message.status) ? message.status : '',
      };
    case 'question': {
      const pending = message.status === 'pending' || message.status === undefined;
      const count = message.questions?.length ?? 0;
      const status = message.status === 'answered'
        ? '已回答'
        : message.status === 'skipped'
          ? '已跳过'
          : message.status === 'expired'
            ? '已结束'
            : '等待回答';
      return {
        icon: 'question',
        title: count > 1 ? `需要回答 ${count} 个问题` : '需要你回答',
        meta: status,
        tone: pending ? 'pending' : '',
        pending,
      };
    }
    case 'image':
      return { icon: 'image', title: message.caption || '图片', meta: '' };
    case 'notice':
      return {
        icon: 'alert',
        title: message.title || '提示',
        meta: clipText(message.detail || '', 26),
        tone: message.tone === 'fail' ? 'fail' : 'warn',
      };
    default:
      return { icon: 'tool', title: String(message.kind || '过程'), meta: '' };
  }
}

/* ---------------- 需要人处理的卡片正文 ---------------- */

function petButton(label, className, onClick) {
  const button = el('button', `pet-btn ${className}`.trim(), label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

async function answerApproval(message, decision, buttons) {
  for (const button of buttons) button.disabled = true;
  try {
    await api('/api/approvals', {
      method: 'POST',
      body: JSON.stringify({ approvalId: message.id, decision }),
    });
  } catch (error) {
    for (const button of buttons) button.disabled = false;
    showToast(`确认失败：${error.message}`, 'fail');
  }
}

function collectQuestionAnswers(message, form) {
  return (message.questions ?? []).map((question, index) => {
    const item = form.querySelector(`[data-question-index="${index}"]`);
    const inputs = item
      ? [...item.querySelectorAll('input[type="checkbox"]:checked, input[type="radio"]:checked')]
      : [];
    const selected = inputs.map((input) => input.value);
    const custom = item?.querySelector('.pet-question-custom')?.value.trim() ?? '';
    if (question.multiSelect === true) {
      return { id: question.id, selected, ...(custom ? { custom } : {}) };
    }
    if (custom) return { id: question.id, selected: [], custom };
    return { id: question.id, selected };
  });
}

async function submitQuestionAnswers(message, form, answers) {
  for (const control of form.querySelectorAll('input, button')) control.disabled = true;
  try {
    await api('/api/questions', {
      method: 'POST',
      body: JSON.stringify({ askId: message.id, answers }),
    });
  } catch (error) {
    for (const control of form.querySelectorAll('input, button')) control.disabled = false;
    showToast(`提交回答失败：${error.message}`, 'fail');
  }
}

/** 确认 / 提问卡片的操作区：只有卡片还在等人处理时才会建。 */
function fillActionCard(container, message) {
  if (message.kind === 'ask') {
    if (message.target) container.appendChild(el('div', 'pet-card-text', message.target));
    const actions = el('div', 'pet-actions');
    const allow = petButton('允许', 'pet-btn--primary', () => {
      void answerApproval(message, 'allow', [allow, deny]);
    });
    const deny = petButton('拒绝', 'pet-btn--danger', () => {
      void answerApproval(message, 'deny', [allow, deny]);
    });
    actions.append(allow, deny);
    container.appendChild(actions);
    return;
  }

  const questions = message.questions ?? [];
  const form = el('div', 'pet-question');
  questions.forEach((question, index) => {
    const block = el('div', 'pet-question-block');
    block.dataset.questionIndex = String(index);
    if (question.header) block.appendChild(el('div', 'pet-question-status', question.header));
    block.appendChild(el('div', 'pet-question-text', question.text || '需要你确认'));
    if (question.detail) block.appendChild(el('div', 'pet-question-detail', question.detail));

    const options = question.options ?? [];
    if (options.length > 0) {
      const list = el('div', 'pet-question-options');
      for (const option of options) {
        const label = el('label', 'pet-question-option');
        const input = document.createElement('input');
        input.type = question.multiSelect === true ? 'checkbox' : 'radio';
        input.name = `pet-q-${message.id}-${index}`;
        input.value = option.label;
        label.appendChild(input);
        const body = el('span', 'pet-question-option-body');
        body.appendChild(el('span', 'pet-question-option-label', option.label));
        if (option.description) body.appendChild(el('span', 'pet-question-option-desc', option.description));
        label.appendChild(body);
        list.appendChild(label);
      }
      block.appendChild(list);
    }

    const custom = document.createElement('input');
    custom.type = 'text';
    custom.className = 'pet-question-custom';
    custom.placeholder = options.length > 0
      ? (question.multiSelect === true ? '补充自定义回答（可选）' : '自定义回答（填写后替代选项）')
      : '输入回答';
    block.appendChild(custom);
    form.appendChild(block);
  });

  const actions = el('div', 'pet-actions');
  actions.appendChild(petButton(questions.length > 1 ? '提交全部回答' : '提交回答', 'pet-btn--primary', () => {
    void submitQuestionAnswers(message, form, collectQuestionAnswers(message, form));
  }));
  actions.appendChild(petButton('跳过', 'pet-btn--ghost', () => {
    void submitQuestionAnswers(
      message,
      form,
      questions.map((question) => ({ id: question.id, selected: [] })),
    );
  }));
  if (questions.length > 1) actions.appendChild(el('span', 'pet-question-hint', '未回答的题按跳过提交'));
  form.appendChild(actions);
  container.appendChild(form);
}

function buildCard() {
  const card = el('section', 'pet-card pet-card--intro');
  const chevron = el('button', 'pet-card-chev');
  chevron.type = 'button';
  chevron.innerHTML = ICONS.chevron;
  chevron.hidden = true;
  chevron.setAttribute('aria-label', '展开或收起操作');
  chevron.addEventListener('click', () => {
    const id = card.dataset.msgId;
    if (!id) return;
    const next = card.dataset.open !== 'true';
    if (next) openCards.add(id);
    else openCards.delete(id);
    card.dataset.open = String(next);
    chevron.setAttribute('aria-expanded', String(next));
  });

  const head = el('div', 'pet-card-head');
  head.append(
    el('span', 'pet-card-ico'),
    el('span', 'pet-card-title'),
    el('span', 'pet-card-meta'),
    el('span', 'pet-card-dot'),
    chevron,
  );
  const inner = el('div', 'pet-card-body-inner');
  inner.appendChild(el('div', 'pet-card-content'));
  const body = el('div', 'pet-card-body');
  body.hidden = true;
  body.appendChild(inner);
  card.append(head, body);
  return card;
}

/** 卡片上真正会变的东西：拿它判断要不要重画，避免每个增量都写一遍 DOM。 */
function signatureOf(meta, message) {
  const body = meta.pending ? JSON.stringify(message) : '';
  return `${meta.icon}\u0000${meta.title}\u0000${meta.meta}\u0000${meta.tone}\u0000${meta.pending ? 1 : 0}\u0000${body}`;
}

function cardSignature(message) {
  return signatureOf(describeCard(message), message);
}

/** 卡片只显示一行摘要，内容变了就就地改文字；只有等人处理的卡片才带展开入口和操作区。 */
function paintCard(card, message) {
  const meta = describeCard(message);
  card.dataset.kind = message.kind;
  card.dataset.msgId = message.id;
  card.dataset.tone = meta.tone || '';
  if (meta.pending) card.dataset.pending = 'true';
  else delete card.dataset.pending;
  card.querySelector('.pet-card-ico').innerHTML = ICONS[meta.icon] ?? ICONS.tool;
  card.querySelector('.pet-card-title').textContent = meta.title;
  card.querySelector('.pet-card-meta').textContent = meta.meta || '';
  const dot = card.querySelector('.pet-card-dot');
  if (meta.tone) dot.dataset.tone = meta.tone;
  else delete dot.dataset.tone;

  const chevron = card.querySelector('.pet-card-chev');
  const body = card.querySelector('.pet-card-body');
  const content = card.querySelector('.pet-card-content');
  const actionable = meta.pending === true;
  chevron.hidden = !actionable;
  body.hidden = !actionable;
  if (!actionable) {
    // 处理完就回到一行摘要：操作区和展开态一起收掉。
    card.dataset.open = 'false';
    content.textContent = '';
    delete card.dataset.bodySig;
    return signatureOf(meta, message);
  }

  // 第一次出现需要人处理的卡片就展开，省得再点一次；用户手动收起后不再自动展开。
  if (!autoOpened.has(message.id) && !openCards.has(message.id)) {
    openCards.add(message.id);
    autoOpened.add(message.id);
  }
  const open = openCards.has(message.id);
  card.dataset.open = String(open);
  chevron.setAttribute('aria-expanded', String(open));

  // 操作区只在内容真的变了时重画，否则会把填了一半的表单冲掉。
  const bodySig = JSON.stringify(message);
  if (card.dataset.bodySig !== bodySig) {
    card.dataset.bodySig = bodySig;
    content.textContent = '';
    fillActionCard(content, message);
  }
  return signatureOf(meta, message);
}

/* ---------------- 回复区进出场 ---------------- */

const leaveTimers = new Map();

function cancelLeave(node) {
  const timer = leaveTimers.get(node);
  if (!timer) return;
  clearTimeout(timer);
  leaveTimers.delete(node);
  delete node.dataset.leaving;
  node.classList.remove('is-leaving');
}

/** 退场：先播动画再隐藏；已经在退场的节点不重新计时，避免高频渲染把退场一直顺延。 */
function leaveNode(node, after) {
  if (node.hidden) {
    after?.();
    return;
  }
  if (node.dataset.leaving === 'true') return;
  node.dataset.leaving = 'true';
  node.classList.add('is-leaving');
  leaveTimers.set(node, setTimeout(() => {
    leaveTimers.delete(node);
    delete node.dataset.leaving;
    node.classList.remove('is-leaving');
    node.hidden = true;
    after?.();
    syncReplyStack();
  }, LEAVE_MS));
}

/** 入场：只有从隐藏变为可见时才重播动画，避免内容更新时闪烁。 */
function showNode(node) {
  const wasHidden = node.hidden;
  cancelLeave(node);
  node.hidden = false;
  if (!wasHidden) return;
  node.classList.remove('is-in');
  void node.offsetWidth;
  node.classList.add('is-in');
}

/** 过程卡退场：留在原地淡出，和新卡叠在同一格里，不打断布局。 */
function retireCard(node) {
  if (!node || !node.isConnected || node.dataset.leaving === 'true') return;
  node.dataset.leaving = 'true';
  node.classList.remove('pet-card--intro');
  node.classList.add('pet-card--out');
  node.setAttribute('aria-hidden', 'true');
  node.style.pointerEvents = 'none';
  leaveTimers.set(node, setTimeout(() => {
    leaveTimers.delete(node);
    node.remove();
    syncReplySlot();
    syncReplyStack();
  }, LEAVE_MS));
}

function syncReplySlot() {
  const hasCard = replySlot.querySelector('.pet-card:not(.pet-card--out)') !== null;
  const hasLeaving = replySlot.querySelector('.pet-card--out') !== null;
  replySlot.hidden = !hasCard && !hasLeaving;
}

function syncReplyStack() {
  replyStack.hidden = replySlot.hidden && answerEl.hidden && typingEl.hidden;
}

/* ---------------- 短答：Markdown + 点击展开 ---------------- */

/** 渲染上下文只用到 doc 和 emit：复制代码、写剪贴板，链接交给主进程打开。 */
const markdownContext = {
  doc: document,
  icons: {},
  emit: (action) => {
    if (action?.type === 'code.copy' && action.text) {
      void navigator.clipboard?.writeText(action.text).then(
        () => showToast('已复制'),
        () => showToast('复制失败', 'fail'),
      );
      return;
    }
    if (action?.type === 'link.open' && action.url) window.clawPet?.openExternal?.(action.url);
  },
};

let answerSource = '';

function paintAnswerText(text) {
  if (answerSource === text) return;
  answerSource = text;
  answerTextEl.replaceChildren(renderMarkdown(text, markdownContext));
}

function resetAnswerState() {
  answerExpanded = false;
  answerSource = '';
  answerEl.dataset.open = 'false';
  answerChevEl.setAttribute('aria-expanded', 'false');
  answerTextEl.scrollTop = 0;
}

/** 用户主动展开 / 收起：展开只是把自动消失的时间放宽，不会让它一直挂着。 */
function setAnswerExpanded(open) {
  answerExpanded = open;
  answerEl.dataset.open = String(open);
  answerChevEl.setAttribute('aria-expanded', String(open));
  if (!open) {
    // 收起后回到开头：滚动位置是展开时留下的，不重置会显示成中段文字。
    answerTextEl.scrollTop = 0;
  }
  armAnswerDismiss();
}

/**
 * 决定气泡给不给展开入口，并量出收起 / 展开两个高度交给样式过渡。
 * 按收起态量一次内容高度：内容比收起高度矮就不需要展开入口。
 */
function syncAnswerAffordance(capped) {
  answerEl.dataset.open = 'false';
  answerTextEl.scrollTop = 0;
  const contentHeight = answerTextEl.scrollHeight;
  const collapsedHeight = Math.min(contentHeight, ANSWER_COLLAPSED_H);
  const expandedHeight = Math.min(contentHeight, ANSWER_EXPANDED_H);
  const clamped = contentHeight > collapsedHeight + 1;
  // 这次是量尺寸、不是用户点开：先关掉过渡，让新高度直接生效。
  answerTextEl.style.transition = 'none';
  answerEl.style.setProperty('--answer-collapsed-h', `${collapsedHeight}px`);
  answerEl.style.setProperty('--answer-expanded-h', `${expandedHeight}px`);
  void answerTextEl.offsetHeight;
  answerTextEl.style.transition = '';
  answerTextEl.classList.toggle('is-clamped', clamped);
  answerEl.classList.toggle('is-expandable', clamped);
  answerChevEl.hidden = !clamped;
  answerLinkEl.hidden = !capped;
  answerFootEl.hidden = !clamped && !capped;
  const open = answerExpanded && clamped;
  answerEl.dataset.open = String(open);
  answerChevEl.setAttribute('aria-expanded', String(open));
}

function wireAnswer() {
  // Markdown 组件的主题变量挂在 .cm-root 上，主题跟随桌宠。
  answerTextEl.classList.add('cm-root');
  answerTextEl.dataset.theme = root.dataset.theme;
  answerChevEl.innerHTML = ICONS.chevron;
  answerChevEl.addEventListener('click', (event) => {
    event.stopPropagation();
    setAnswerExpanded(!answerExpanded);
  });
  answerLinkEl.addEventListener('click', (event) => {
    event.stopPropagation();
    window.clawPet?.openWorkspace?.();
  });
  answerEl.addEventListener('click', (event) => {
    if (!answerEl.classList.contains('is-expandable')) return;
    if (event.target instanceof Element && event.target.closest('.pet-answer-link, .pet-answer-chev')) return;
    // 展开后正文可以选中：点正文不切换，免得选中文字时误收起，要收起用箭头或点空白处。
    if (answerExpanded && event.target instanceof Element && event.target.closest('.pet-answer-text')) return;
    setAnswerExpanded(!answerExpanded);
  });
  // 在气泡上有动作（移动、滚动、点按、按键）就顺延倒计时；鼠标只是停着不动不会一直挂着。
  for (const type of ['pointerenter', 'pointermove', 'pointerdown', 'wheel', 'keydown']) {
    answerEl.addEventListener(type, noteAnswerActivity, { passive: true });
  }
  answerEl.addEventListener('pointerleave', () => armAnswerDismiss());
}

/** 高频事件节流：只要在读就不断顺延，但不必每个事件都重排一次定时器。 */
let answerActivityAt = 0;
function noteAnswerActivity() {
  const now = Date.now();
  if (now - answerActivityAt < 400) return;
  answerActivityAt = now;
  armAnswerDismiss();
}

function clearAnswerDismissTimer() {
  if (!answerDismissTimer) return;
  clearTimeout(answerDismissTimer);
  answerDismissTimer = 0;
}

function armAnswerDismiss() {
  clearAnswerDismissTimer();
  if (!finalTurnText.trim()) return;
  answerExpired = false;
  answerDismissTimer = setTimeout(() => {
    answerDismissTimer = 0;
    answerExpired = true;
    scheduleReplyRender();
  }, answerExpanded ? ANSWER_EXPANDED_DISMISS_MS : ANSWER_DISMISS_MS);
}

function resetReplyView() {
  clearAnswerDismissTimer();
  answerExpired = false;
  openCards.clear();
  autoOpened.clear();
  finalTurnText = '';
  retireCard(visibleCard?.root);
  visibleCard = null;
  leaveNode(answerEl, () => {
    answerTextEl.replaceChildren();
    resetAnswerState();
  });
  leaveNode(typingEl);
  syncReplySlot();
  syncReplyStack();
}

function renderReplies() {
  const picked = selectPetDisplay(turnModel.messages, {
    busy: isBusy(),
    finalText: finalTurnText,
    answerExpired,
  });

  if (picked.component) {
    if (!visibleCard || visibleCard.id !== picked.component.id) {
      retireCard(visibleCard?.root);
      const node = buildCard();
      const signature = paintCard(node, picked.component);
      replySlot.appendChild(node);
      visibleCard = { id: picked.component.id, root: node, signature };
    } else {
      // 同一张卡只是内容变了：就地改文字，不重建节点，也不重播入场动画。
      const signature = cardSignature(picked.component);
      if (visibleCard.signature !== signature) {
        paintCard(visibleCard.root, picked.component);
        visibleCard.signature = signature;
      }
    }
  } else {
    retireCard(visibleCard?.root);
    visibleCard = null;
  }
  syncReplySlot();

  const clipped = picked.answer ? clipPetAnswer(finalTurnText, PET_ANSWER_MAX) : null;
  if (clipped?.text) {
    paintAnswerText(clipped.text);
    showNode(answerEl);
    // 先让回复区可见再量高度：容器还是隐藏时量出来是 0，会误判成「不用展开」。
    syncReplyStack();
    // 超过上限说明真的很长：给一个去工作台看全文的入口。
    syncAnswerAffordance(clipped.capped);
  } else {
    leaveNode(answerEl, () => {
      answerTextEl.replaceChildren();
      resetAnswerState();
    });
  }

  if (picked.typing) showNode(typingEl);
  else leaveNode(typingEl);

  syncReplyStack();
}

function scheduleReplyRender() {
  if (replyFrame) return;
  replyFrame = requestAnimationFrame(() => {
    replyFrame = 0;
    renderReplies();
  });
}

/* ---------------- 运行状态与事件流 ---------------- */

function isBusy() {
  return turnRunning || awaitingTurn || submitInFlight > 0;
}

function syncBusyVisual(force = false) {
  const busy = isBusy();
  if (!force && busy === lastBusy) return;
  lastBusy = busy;
  root.dataset.busy = String(busy);
  // setState 会打断正在播的行为动作，所以忙闲切换永远优先于任何动作。
  if (busy) avatar?.setState('working');
  else avatar?.setState('idle');
  scheduleReplyRender();
  scheduleIdle();
}

function clearTurnWatchdog() {
  if (!turnWatchdog) return;
  clearTimeout(turnWatchdog);
  turnWatchdog = 0;
}

function armTurnWatchdog() {
  clearTurnWatchdog();
  turnWatchdog = setTimeout(() => {
    turnWatchdog = 0;
    if (!awaitingTurn || turnRunning) return;
    // 事件流没把 turn.started 送到：先退出“处理中”，再回服务端对齐状态。
    awaitingTurn = false;
    syncBusyVisual();
    broadcastState();
    void reloadActiveConversation();
  }, TURN_WATCHDOG_MS);
}

function handleTurnEvent(event) {
  if (!event || typeof event !== 'object') return;

  if (event.kind === 'turn.started') {
    turnEventSeq += 1;
    clearTurnWatchdog();
    turnModel = new ChatModel();
    resetReplyView();
    turnRunning = true;
    awaitingTurn = false;
    turnModel.apply(event);
    syncBusyVisual();
    scheduleReplyRender();
    broadcastState();
    return;
  }

  turnModel.apply(event);

  if (event.kind === 'turn.ended') {
    turnEventSeq += 1;
    clearTurnWatchdog();
    turnRunning = false;
    awaitingTurn = false;
    let endedText = typeof event.text === 'string' ? event.text.trim() : '';
    if (!endedText) {
      const lastBot = [...turnModel.messages].reverse().find((message) => (
        message.kind === 'text' && message.role === 'bot' && String(message.text ?? '').trim() !== ''
      ));
      endedText = String(lastBot?.text ?? '').trim();
    }
    finalTurnText = endedText;
    answerExpired = false;
    syncBusyVisual();
    scheduleReplyRender();
    if (finalTurnText) armAnswerDismiss();
    broadcastState();
    if (event.status === 'completed') playAction('success');
    else if (event.status === 'failed') playAction('failure');
    else if (event.status === 'cancelled') playAction('nod');
    return;
  }

  scheduleReplyRender();
}

function resetTurnForConversation() {
  turnModel = new ChatModel();
  turnRunning = false;
  awaitingTurn = false;
  submitInFlight = 0;
  clearTurnWatchdog();
  resetReplyView();
  syncBusyVisual(true);
}

async function openConversation(id) {
  const requestSeq = ++conversationRequestSeq;
  const { events } = await api(`/api/conversations/${encodeURIComponent(id)}/events`);
  if (requestSeq !== conversationRequestSeq) return;
  activeConversationId = id;
  const latest = latestTurnEvents(events);
  turnModel = new ChatModel();
  resetReplyView();
  awaitingTurn = false;
  submitInFlight = 0;
  clearTurnWatchdog();
  if (latest.running) {
    for (const event of latest.events) turnModel.apply(event);
    turnRunning = true;
  } else {
    // 上一轮早就结束了：历史总结不回放，只有本次会话里真正收到的 turn.ended 才显示。
    turnRunning = false;
  }
  syncBusyVisual(true);
  scheduleReplyRender();
  broadcastState();
}

async function reloadActiveConversation() {
  if (!activeConversationId) return;
  try {
    await openConversation(activeConversationId);
  } catch (error) {
    console.warn('[pet] failed to reload conversation:', error?.message ?? error);
  }
}

function connectEvents() {
  if (eventSource) return;
  eventSource = new EventSource('/api/events');
  eventSource.onopen = () => {
    if (!eventsDown) return;
    eventsDown = false;
    void reloadActiveConversation();
  };
  eventSource.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (!event || event.conversationId !== activeConversationId) return;
    handleTurnEvent(event);
  };
  eventSource.onerror = () => {
    eventsDown = true;
  };
}

async function ensureConversation() {
  if (activeConversationId) return activeConversationId;
  const title = `对话 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
  const body = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  conversationRequestSeq += 1;
  activeConversationId = body.conversation.id;
  turnModel = new ChatModel();
  resetReplyView();
  turnRunning = false;
  awaitingTurn = false;
  clearTurnWatchdog();
  syncBusyVisual(true);
  return activeConversationId;
}

async function attachmentPayload(entries) {
  return Promise.all(entries.map(async (entry) => ({
    kind: entry.attachKind,
    name: entry.name,
    mediaType: entry.file.type || (entry.attachKind === 'image' ? 'image/png' : 'application/octet-stream'),
    data: await readBase64(entry.file),
  })));
}

async function submitPrompt(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) throw new Error('请输入需求');
  if (!state) state = await api('/api/state');
  if (state.setup?.required) throw new Error('请先完成初始化配置');
  if (isBusy()) throw new Error('Bot 正在处理上一条消息…');

  const seqBefore = turnEventSeq;
  const entries = pendingFiles.slice();
  submitInFlight += 1;
  syncBusyVisual();
  broadcastState();

  try {
    const conversationId = await ensureConversation();
    const attachments = entries.length > 0 ? await attachmentPayload(entries) : null;
    await api('/api/turn', {
      method: 'POST',
      body: JSON.stringify({
        conversationId,
        text,
        ...(attachments?.length ? { attachments } : {}),
      }),
    });

    if (turnEventSeq === seqBefore) {
      awaitingTurn = true;
      armTurnWatchdog();
    }
    const consumed = new Set(entries.map((entry) => entry.id));
    for (const entry of entries) if (entry.preview) URL.revokeObjectURL(entry.preview);
    pendingFiles = pendingFiles.filter((entry) => !consumed.has(entry.id));
    renderFiles();
    submitInFlight = Math.max(0, submitInFlight - 1);
    syncBusyVisual();
    broadcastState();
  } catch (error) {
    clearTurnWatchdog();
    submitInFlight = Math.max(0, submitInFlight - 1);
    syncBusyVisual();
    broadcastState();
    throw error;
  }
}

/* ---------------- 脚边待命文件 ---------------- */

let countBadge = null;

function createSlot(entry) {
  const slot = el('span', 'file-slot');
  const card = el('span', `file-card file-card--${entry.kind}`);
  if (entry.preview) {
    const img = document.createElement('img');
    img.className = 'file-card-thumb';
    img.src = entry.preview;
    img.alt = entry.name;
    img.draggable = false;
    card.appendChild(img);
  }
  card.appendChild(el('span', 'file-card-ext', entry.ext));
  card.classList.add('is-landing');
  slot.appendChild(card);
  return slot;
}

function createRow(entry) {
  const row = el('li', 'file-row');
  const badge = el('span', `file-row-badge file-card--${entry.kind}`, entry.ext.slice(0, 3));
  const name = el('span', 'file-row-name', entry.name);
  const size = el('span', 'file-row-size', formatPetFileSize(entry.size));
  const remove = el('button', 'file-row-remove');
  remove.type = 'button';
  remove.setAttribute('aria-label', `移除 ${entry.name}`);
  remove.innerHTML = ICONS.close;
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    removePendingFile(entry.id);
  });
  row.append(badge, name, size, remove);
  return row;
}

function fileNodesFor(entry) {
  let nodes = fileNodes.get(entry.id);
  if (!nodes) {
    nodes = { slot: null, row: null };
    fileNodes.set(entry.id, nodes);
  }
  return nodes;
}

function leaveFileNode(node) {
  if (!node || node.dataset.leaving === 'true') return;
  node.dataset.leaving = 'true';
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), LEAVE_MS);
}

/**
 * 把容器里的子节点对齐到目标集合：新节点追加到末尾，已有节点保持原位
 * （移动节点会重播入场动画）；顺序真的对不上时再整体重排一次。
 */
function syncChildren(container, nodes) {
  for (const node of nodes) {
    if (node.parentElement !== container) container.appendChild(node);
  }
  let cursor = 0;
  let ordered = true;
  for (const node of nodes) {
    while (cursor < container.children.length && !nodes.includes(container.children[cursor])) cursor += 1;
    if (container.children[cursor] !== node) {
      ordered = false;
      break;
    }
    cursor += 1;
  }
  if (ordered) return;
  for (const node of nodes) container.appendChild(node);
}

function cancelTrayHide() {
  clearTimeout(trayHideTimer);
  trayHideTimer = 0;
  fileTray.classList.remove('is-leaving');
}

function hideFileTray() {
  filePinOpen = false;
  fileTray.classList.remove('is-open');
  fileStack.setAttribute('aria-expanded', 'false');
  if (fileTray.hidden) return;
  fileTray.classList.add('is-leaving');
  clearTimeout(trayHideTimer);
  trayHideTimer = setTimeout(() => {
    trayHideTimer = 0;
    if (pendingFiles.length > 0) return;
    fileTray.hidden = true;
    fileTray.classList.remove('is-leaving');
  }, LEAVE_MS);
}

function renderFiles() {
  const alive = new Set(pendingFiles.map((entry) => entry.id));
  for (const [id, nodes] of fileNodes) {
    if (alive.has(id)) continue;
    fileNodes.delete(id);
    leaveFileNode(nodes.slot);
    leaveFileNode(nodes.row);
  }

  if (pendingFiles.length === 0) {
    hideFileTray();
    return;
  }

  cancelTrayHide();
  fileTray.hidden = false;

  // 脚边最多叠 3 个，其余收成 +N 徽标；被挤出前三的图标播退场动画后移除。
  const visible = pendingFiles.slice(0, 3);
  const visibleIds = new Set(visible.map((entry) => entry.id));
  for (const [id, nodes] of fileNodes) {
    if (!nodes.slot || visibleIds.has(id)) continue;
    leaveFileNode(nodes.slot);
    nodes.slot = null;
  }

  const stackNodes = visible.map((entry, index) => {
    const nodes = fileNodesFor(entry);
    if (!nodes.slot) nodes.slot = createSlot(entry);
    nodes.slot.dataset.index = String(index);
    return nodes.slot;
  });
  syncChildren(fileStack, stackNodes);

  const extra = pendingFiles.length - visible.length;
  if (extra > 0) {
    if (!countBadge) countBadge = el('span', 'file-count-badge');
    countBadge.textContent = `+${extra}`;
    const host = stackNodes[stackNodes.length - 1];
    if (countBadge.parentElement !== host) host.appendChild(countBadge);
  } else if (countBadge?.parentElement) {
    countBadge.remove();
  }

  fileStack.setAttribute('aria-label', `待命文件 ${pendingFiles.length} 个`);
  fileStack.setAttribute('aria-expanded', String(filePinOpen));

  syncChildren(fileList, pendingFiles.map((entry) => {
    const nodes = fileNodesFor(entry);
    if (!nodes.row) nodes.row = createRow(entry);
    return nodes.row;
  }));
}

function addPendingFiles(fileListInput) {
  const picked = pickPetFiles(fileListInput, { existing: pendingFiles.length });
  for (const file of picked.accepted) {
    const id = `pet-file-${++fileSeq}`;
    const kind = petFileKind(file.name, file.type);
    pendingFiles.push({
      id,
      file,
      name: file.name,
      size: Number(file.size) || 0,
      kind,
      attachKind: IMAGE_TYPES.has(file.type) ? 'image' : 'file',
      ext: (extensionOf(file.name) || 'FILE').slice(0, 4).toUpperCase(),
      preview: kind === 'image' ? URL.createObjectURL(file) : '',
    });
  }

  if (picked.accepted.length > 0) {
    renderFiles();
    playAction('celebrate');
    stage.classList.remove('is-fed');
    void stage.offsetWidth;
    stage.classList.add('is-fed');
    clearTimeout(feedTimer);
    feedTimer = setTimeout(() => stage.classList.remove('is-fed'), 560);
    broadcastState();
  }

  const messages = [];
  if (picked.rejectedLimit > 0) messages.push(`最多只能带 ${PET_FILE_LIMIT} 个文件，多余的已跳过`);
  if (picked.rejectedSize > 0) messages.push('超过 8MB 的文件已跳过');
  if (messages.length > 0) showToast(messages.join('；'), 'warn');
}

function removePendingFile(id) {
  const entry = pendingFiles.find((item) => item.id === id);
  if (!entry) return;
  if (entry.preview) URL.revokeObjectURL(entry.preview);
  pendingFiles = pendingFiles.filter((item) => item.id !== id);
  renderFiles();
  broadcastState();
}

/* ---------------- 跨窗口通信（全局输入框） ---------------- */

function publicPetState() {
  return {
    pendingCount: pendingFiles.length,
    pendingNames: pendingFiles.map((entry) => entry.name),
    busy: isBusy(),
    running: turnRunning,
    theme: themeValue(),
  };
}

function broadcastState() {
  channel?.postMessage({ type: 'pet:state', ...publicPetState() });
}

async function handleInputSubmit(message) {
  const requestId = typeof message.requestId === 'string' ? message.requestId : '';
  try {
    await submitPrompt(message.text);
    if (requestId) channel?.postMessage({ type: 'pet:submit-result', requestId, ok: true });
  } catch (error) {
    if (requestId) {
      channel?.postMessage({
        type: 'pet:submit-result',
        requestId,
        ok: false,
        error: error?.message ?? String(error),
      });
    }
  }
}

function initChannel() {
  channel = new BroadcastChannel(PET_CHANNEL);
  channel.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'input:hello') broadcastState();
    else if (message.type === 'pet:submit') void handleInputSubmit(message);
  });
  broadcastState();
}

/* ---------------- 文件拖放 ---------------- */

function isFileDrag(event) {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

function setDropActive(active) {
  if (dropActive === active) return;
  dropActive = active;
  root.dataset.fileDrag = String(active);
  stage.classList.toggle('is-dragover', active);
  if (active) playAction('listen');
  else scheduleIdle();
}

function wireFileDrop() {
  petUnit.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    setDropActive(true);
  });
  petUnit.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  petUnit.addEventListener('dragleave', () => {
    if (dragDepth <= 0) return;
    dragDepth -= 1;
    if (dragDepth === 0) setDropActive(false);
  });
  petUnit.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    setDropActive(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) addPendingFiles(files);
  });

  document.addEventListener('dragover', (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    setDropActive(false);
    showToast('把文件拖到 Bot 身上，才会喂给它', 'warn');
  });
}

/* ---------------- 拖动与点击 ---------------- */

function finishPress(event, { allowClick = true } = {}) {
  if (!press) return;
  if (event && event.pointerId !== press.pointerId) return;
  const wasDragging = press.dragging;
  const pointerId = press.pointerId;
  press = null;
  stage.classList.remove('is-dragging');
  try {
    if (stage.hasPointerCapture?.(pointerId)) stage.releasePointerCapture(pointerId);
  } catch {
    // 指针捕获已经释放时忽略即可。
  }
  if (wasDragging) {
    window.clawPet?.endDrag();
    scheduleIdle();
    return;
  }
  if (allowClick) {
    avatar?.poke('bounce');
    scheduleIdle();
  }
}

function wirePetDrag() {
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || press) return;
    press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获失败时，窗口级 pointerup 仍负责收尾。
    }
    event.preventDefault();
  });
  stage.addEventListener('pointermove', (event) => {
    if (!press || event.pointerId !== press.pointerId || press.dragging) return;
    const dx = event.clientX - press.startX;
    const dy = event.clientY - press.startY;
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    press.dragging = true;
    stage.classList.add('is-dragging');
    stopIdle();
    window.clawPet?.beginDrag();
  });
  stage.addEventListener('pointerup', (event) => finishPress(event));
  stage.addEventListener('pointercancel', (event) => finishPress(event, { allowClick: false }));
  stage.addEventListener('lostpointercapture', (event) => {
    if (press && event.pointerId === press.pointerId) finishPress(event, { allowClick: false });
  });
  window.addEventListener('pointerup', (event) => {
    if (press && event.pointerId === press.pointerId) finishPress(event);
  }, true);
  window.addEventListener('blur', () => {
    if (press) finishPress(null, { allowClick: false });
  });
  stage.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    avatar?.poke('bounce');
    scheduleIdle();
  });
}

function wireContextMenu() {
  document.addEventListener('contextmenu', (event) => {
    if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return;
    event.preventDefault();
    window.clawPet?.openMenu();
  });
}

function wireFileTray() {
  fileStack.addEventListener('click', () => {
    if (pendingFiles.length === 0) return;
    filePinOpen = !filePinOpen;
    fileTray.classList.toggle('is-open', filePinOpen);
    fileStack.setAttribute('aria-expanded', String(filePinOpen));
  });
  document.addEventListener('pointerdown', (event) => {
    if (!filePinOpen) return;
    if (event.target instanceof Node && fileTray.contains(event.target)) return;
    filePinOpen = false;
    fileTray.classList.remove('is-open');
    fileStack.setAttribute('aria-expanded', 'false');
  });
}

/* ---------------- 鼠标穿透 ---------------- */

/**
 * 窗口高度固定后，形象上方的透明区域不该挡住桌面。
 * 用主进程轮询来的光标位置判断指针在不在形象 / 回复区上，动态开关窗口的点击穿透。
 */
let petInteractive = true;

function syncPetInteractive(cursor) {
  const target = document.elementFromPoint(cursor.x - window.screenX, cursor.y - window.screenY);
  const next = Boolean(target?.closest?.('.pet-unit, .reply-stack'));
  if (next === petInteractive) return;
  petInteractive = next;
  window.clawPet?.setInteractive?.(next);
}

function refreshPetInteractive() {
  if (gazeCursor) syncPetInteractive(gazeCursor);
}

/**
 * 主进程只在光标移动时推送坐标，因此布局变化（回复展开/收起、窗口高度变化）
 * 需要由渲染端用最后已知光标位置重新做一次命中判定，避免点击穿透状态过期。
 */
function wireInteractiveRefresh() {
  window.addEventListener('resize', refreshPetInteractive);
  if (typeof ResizeObserver !== 'function') return;
  const observer = new ResizeObserver(refreshPetInteractive);
  observer.observe(petUnit);
  if (replyStack) observer.observe(replyStack);
}

async function handleShown() {
  try {
    const fresh = await api('/api/state');
    applyState(fresh);
    broadcastState();
    const latest = latestConversation(fresh.conversations);
    if (latest?.id && latest.id !== activeConversationId) {
      await openConversation(latest.id);
    }
  } catch (error) {
    console.warn('[pet] refresh failed:', error?.message ?? error);
  } finally {
    scheduleIdle();
  }
}

/* ---------------- 启动 ---------------- */

async function boot() {
  window.clawPet?.onVisibility((visible) => {
    petVisible = visible;
    if (visible) void handleShown();
    else stopIdle();
  });
  window.clawPet?.onCursor((message) => handleCursorMessage(message));

  applyTheme(cachedTheme());
  const initial = await api('/api/state');
  applyState(initial);
  if (initial.setup?.required) return;

  wirePetDrag();
  wireFileDrop();
  wireContextMenu();
  wireFileTray();
  wireAnswer();
  wireInteractiveRefresh();

  const initialLatest = latestConversation(initial.conversations);
  if (initialLatest) {
    await openConversation(initialLatest.id);
  } else {
    resetTurnForConversation();
  }

  connectEvents();
  initChannel();

  window.addEventListener('beforeunload', () => {
    stopIdle();
    clearTurnWatchdog();
    channel?.close();
    eventSource?.close();
  });
}

boot().catch((error) => {
  console.error('[pet] boot failed:', error);
  showToast(`桌宠启动失败：${error?.message ?? error}`, 'fail');
});
