import { createStream } from 'claw-messages';
import 'claw-messages/styles.css';
import { createMarkdownTextRenderer, renderMarkdown } from 'claw-messages/markdown';
import { mountBlobMark, AVATAR_PRESETS, COLOR_OPTIONS, SHAPE_OPTIONS } from 'blobmark/vanilla';
import 'blobmark/style.css';
import { ConversationTimeline, replayConversation } from '../../src/ui/conversation-timeline.js';
import { buildModelOptions, describeModelSelection } from '../../src/ui/model-options.js';
import { PET_EYE_COLORS, PET_EYE_DEFAULT_COLOR, normalizePetEyes } from '../../src/core/avatar-eyes.js';
import { retryPayload } from '../../src/ui/retry.js';
import { createTextRenderer } from '../../src/ui/text-renderer.js';
import { patchMarkdown } from '../../src/ui/markdown-stream.js';

const $ = (id) => document.getElementById(id);
/** 用户消息气泡里的附件排版（图片一行、文件跟正文同行）；其余文本仍走默认 Markdown。 */
const textRenderer = createTextRenderer(createMarkdownTextRenderer());
const streamEl = $('stream');
const scrollerEl = $('scroller');
const loadOlderButton = $('load-older-messages');
const entryNodes = new Map();
const DSH_RUNS = { job: 'beginJob', goal: 'beginGoal', workflow: 'beginWorkflow' };
const CHECK_ICON =
  '<svg class="menu-check" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 7.4 5.8 10 11 4.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SUBMENU_ICON =
  '<svg class="menu-chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.75 7.75 6l-3.25 3.25" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let timeline = new ConversationTimeline();
const timelineCache = new Map();
const TIMELINE_CACHE_SIZE = 3;
let historyStart = 0;
let eventsConnected = false;
let bottomFrame = 0;
let avatar = null;
/** 设置里放大的当前形象；形状缩略图按形状 id 记下来，换色时一起换。 */
let avatarPreview = null;
const shapeMarks = new Map();
/** 眼睛切回「填充」时沿用的颜色；镂空状态下设置里读不到颜色。 */
let lastEyeColor = PET_EYE_DEFAULT_COLOR;
let stream = null;
let state = null;
let activeConversationId = null;
let mainConversationId = null;
let selectedBotId = null;
let selectedBotProfile = null;
let subBots = [];
let subBotApprovals = [];
let subBotRevision = 0;
let timelineLoad = null;
const subBotRows = new Map();
const BOT_STATUS = { idle: '空闲', queued: '排队中', running: '执行中', approval: '待审批', sleeping: '睡眠', archived: '已归档' };
const CHILD_NOTICE_STATUS = new Map([
  ['completed', '任务已完成'],
  ['failed', '任务失败'],
  ['cancelled', '任务已停止'],
  ['interrupted', '任务已中断'],
  ['question', '等待主 Bot 回答'],
]);
let activeTurn = false;
let stopping = false;
let pendingTheme = null;
let toastTimer = null;
let eventsDown = false;
let settingsTimer = null;
let modelCatalog = null; // null = 还没读过目录
let modelCatalogError = '';
let updateState = null;
/** 设置里的模型下拉；引导页的默认模型下拉另有一个实例。 */
let modelDropdown = null;
let setupDropdown = null;
let setupModels = [];
/** 引导页选中的模型；空串表示自动选择。 */
let setupModelValue = '';
let pendingAttachments = [];
let attachSeq = 0;
let attachMenuOpen = false;
/** 最近一次真正发出去的请求（含附件原始 base64），供「重试」原样重发。 */
let lastSend = null;

/** 与 runtime 的 saveImage / admitEncodedFile 对齐：图片只收这四种。 */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_ATTACH_BYTES = 8 * 1024 * 1024;

/* ---------------- API ---------------- */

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

/**
 * 一次性提示：浮在输入框上方，几秒后自己消失。
 * duration 传 0 表示常驻，直到下一次 notify / hideToast。
 */
function notify(text, { tone = '', duration = 4200 } = {}) {
  const toast = $('toast');
  toast.textContent = text;
  toast.dataset.tone = tone;
  toast.dataset.open = 'true';
  clearTimeout(toastTimer);
  toastTimer = duration > 0 ? setTimeout(hideToast, duration) : null;
}

function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  $('toast').dataset.open = 'false';
}

/** 链接一律交给系统浏览器；浏览器调试时退化为新标签页。 */
function openExternal(url) {
  if (window.clawShell?.openExternal) {
    void window.clawShell.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/* ---------------- 消息流 ---------------- */

/** 卡片上所有按钮、链接动作的入口。 */
function handleAction(action) {
  if (action.type === `${action.item?.kind}.control` && DSH_RUNS[action.item.kind]) {
    if (!selectedBotId) void controlDshCard(action);
    return;
  }
  if (action.type === 'delivery.open') {
    void downloadDelivery(action).catch((error) => notify(error.message, { tone: 'fail' }));
    return;
  }
  if (action.type === 'ask.answer') {
    void api('/api/approvals', {
      method: 'POST',
      body: JSON.stringify({ approvalId: action.item.id, decision: action.value }),
    }).catch((error) => notify(`审批失败：${error.message}`, { tone: 'fail' }));
    return;
  }
  if (action.type === 'link.open') {
    openExternal(action.url);
    return;
  }
  if (action.type === 'action' && action.label === '新开会话') {
    void newConversation();
    return;
  }
  if (action.type === 'action' && action.label === '重试') {
    retryLastPrompt();
  }
}

async function controlDshCard({ item, value, requestId }) {
  const entry = entryNodes.get(item.id);
  try {
    await api('/api/dsh-control', {
      method: 'POST',
      body: JSON.stringify({ conversationId: item.conversationId, sessionId: item.sessionId,
        kind: item.kind, id: item.dshId, action: value, revision: item.revision }),
    });
    // 取消回执只说明 DSH 已接受请求。由后续状态事件结算，保留真实失败或自然完成结果。
  } catch (error) {
    entry?.controller?.reject(requestId);
    notify(`操作失败：${error.message}`, { tone: 'fail' });
  }
}

async function downloadDelivery({ item, value }) {
  if (!item.eventId || !item.items.some((file) => file.id === value)) return;
  const scope = selectedBotId ? 'sub-bots' : 'conversations';
  const url = `/api/${scope}/${encodeURIComponent(item.conversationId)}/deliveries/${encodeURIComponent(item.eventId)}/${encodeURIComponent(value)}`;
  const response = await fetch(url, { method: 'HEAD' });
  if (!response.ok) throw new Error(response.status === 403 ? '交付文件在会话工作区之外' : '交付文件已移动或无法读取');
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.click();
}

/* ---------------- 问答卡 ---------------- */

/** 结算态里把一条答案还原成可读文字；单选的 custom 会替代 selected。 */
function questionAnswerText(answer) {
  if (!answer) return '';
  const parts = [];
  if (Array.isArray(answer.selected) && answer.selected.length > 0) parts.push(answer.selected.join('、'));
  if (typeof answer.custom === 'string' && answer.custom.trim() !== '') parts.push(answer.custom.trim());
  return parts.join('；');
}

function questionStatusText(status) {
  if (status === 'answered') return '已回答';
  if (status === 'skipped') return '已跳过';
  if (status === 'expired') return '已结束';
  return '';
}

function setQuestionBusy(box, busy) {
  for (const control of box.querySelectorAll('input, button')) control.disabled = busy;
}

/** 收集一张提问卡里的所有问题答案；没选的题提交为跳过形态 {id, selected: []}。 */
function collectQuestionAnswers(message, box) {
  return (message.questions ?? []).map((question, index) => {
    const item = box.querySelector(`[data-question-index="${index}"]`);
    const inputs = item
      ? [...item.querySelectorAll('input[type="checkbox"]:checked, input[type="radio"]:checked')]
      : [];
    const selected = inputs.map((input) => input.value);
    const custom = item?.querySelector('.cm-question-custom')?.value.trim() ?? '';
    if (question.multiSelect === true) {
      return { id: question.id, selected, ...(custom ? { custom } : {}) };
    }
    if (custom) return { id: question.id, selected: [], custom };
    return { id: question.id, selected };
  });
}

function submitQuestionAnswers(message, box, answers) {
  setQuestionBusy(box, true);
  void api('/api/questions', {
    method: 'POST',
    body: JSON.stringify({ askId: message.id, answers }),
  }).catch((error) => {
    setQuestionBusy(box, false);
    notify(`提交回答失败：${error.message}`, { tone: 'fail' });
  });
}

/**
 * DSH 的 userQuestions 支持一题或多题、单选或多选、选项说明和自定义输入。
 * claw-messages 的 choice 卡只有无状态单选，因此这里由宿主自己渲染表单，
 * 一次提交完整的 answers 批次（每个问题都带 id）。
 */
function renderQuestionCard(message) {
  const settled = message.status !== undefined && message.status !== 'pending';
  const box = document.createElement('div');
  box.className = 'cm-question';
  box.dataset.status = message.status ?? 'pending';
  box.dataset.askId = message.id;

  const questions = message.questions ?? [];
  const head = document.createElement('div');
  head.className = 'cm-question-head';
  const title = document.createElement('span');
  title.className = 'cm-question-title';
  title.textContent = selectedBotId ? '子 Bot 向主 Bot 提问'
    : questions.length > 1 ? `需要你回答 ${questions.length} 个问题` : '需要你回答';
  head.appendChild(title);
  const badge = document.createElement('span');
  badge.className = 'cm-question-status';
  badge.textContent = questionStatusText(message.status);
  if (badge.textContent) head.appendChild(badge);
  box.appendChild(head);

  questions.forEach((question, index) => {
    const item = document.createElement('div');
    item.className = 'cm-question-item';
    item.dataset.questionIndex = String(index);

    if (question.header) {
      const header = document.createElement('div');
      header.className = 'cm-question-header';
      header.textContent = question.header;
      item.appendChild(header);
    }
    const text = document.createElement('div');
    text.className = 'cm-question-text';
    text.textContent = question.text || '需要你确认';
    item.appendChild(text);
    if (question.detail) {
      const detail = document.createElement('div');
      detail.className = 'cm-question-detail';
      detail.textContent = question.detail;
      item.appendChild(detail);
    }

    const answer = Array.isArray(message.answers)
      ? message.answers.find((entry) => entry.id === question.id)
      : null;
    if (settled || selectedBotId) {
      const line = document.createElement('div');
      line.className = 'cm-question-answer';
      line.textContent = settled ? `回答：${questionAnswerText(answer) || '未回答'}` : '等待主 Bot 回答';
      item.appendChild(line);
      box.appendChild(item);
      return;
    }

    const options = question.options ?? [];
    if (options.length > 0) {
      const list = document.createElement('div');
      list.className = 'cm-question-options';
      for (const option of options) {
        const label = document.createElement('label');
        label.className = 'cm-question-option';
        const input = document.createElement('input');
        input.type = question.multiSelect === true ? 'checkbox' : 'radio';
        input.name = `question-${message.id}-${index}`;
        input.value = option.label;
        label.appendChild(input);
        const body = document.createElement('span');
        body.className = 'cm-question-option-body';
        const name = document.createElement('span');
        name.className = 'cm-question-option-label';
        name.textContent = option.label;
        body.appendChild(name);
        if (option.description) {
          const description = document.createElement('span');
          description.className = 'cm-question-option-desc';
          description.textContent = option.description;
          body.appendChild(description);
        }
        label.appendChild(body);
        list.appendChild(label);
      }
      item.appendChild(list);
    }

    const custom = document.createElement('input');
    custom.type = 'text';
    custom.className = 'cm-question-custom';
    custom.placeholder = options.length > 0
      ? (question.multiSelect === true ? '补充自定义回答（可选）' : '自定义回答（填写后替代选项）')
      : '输入回答';
    item.appendChild(custom);
    box.appendChild(item);
  });

  if (!settled && !selectedBotId) {
    const actions = document.createElement('div');
    actions.className = 'cm-question-actions';
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'cm-question-submit';
    submit.textContent = questions.length > 1 ? '提交全部回答' : '提交回答';
    submit.addEventListener('click', () => {
      submitQuestionAnswers(message, box, collectQuestionAnswers(message, box));
    });
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'cm-question-skip';
    skip.textContent = '跳过';
    skip.addEventListener('click', () => {
      submitQuestionAnswers(
        message,
        box,
        (message.questions ?? []).map((question) => ({ id: question.id, selected: [] })),
      );
    });
    actions.appendChild(submit);
    actions.appendChild(skip);
    if (questions.length > 1) {
      const hint = document.createElement('span');
      hint.className = 'cm-question-hint';
      hint.textContent = '只回答其中几题也可以，未回答的按跳过提交';
      actions.appendChild(hint);
    }
    box.appendChild(actions);
  }

  return box;
}

/* ---------------- 过程折叠栏 ---------------- */

/**
 * 一轮里的过程组件（工具调用、思考、确认、计划、提问…）收进同一个折叠栏：
 * 过程中照常平铺，轮次收尾后默认收起，回复与回复之间就只剩文本。
 * 文本、图片、总结、提示不进栏——内容始终直接可读。
 */
const PROCESS_KINDS = new Set(['thinking', 'tool', 'ask', 'plan', 'progress', 'agents', 'artifact', 'question']);

/** 折叠栏上的统计文案，按这个顺序拼。 */
const PROCESS_LABELS = [
  ['tool', '次工具调用'],
  ['thinking', '次思考'],
  ['ask', '次确认'],
  ['question', '个提问'],
  ['plan', '份计划'],
  ['progress', '条进度'],
  ['agents', '个子代理'],
  ['artifact', '个产物'],
];

const CHEVRON_ICON =
  '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** 轮次序号 → 该轮的过程折叠栏。 */
const turnGroups = new Map();
function setGroupOpen(group, open) {
  if (open) {
    for (const id of group.deferred.splice(0)) {
      const message = timeline.model.getMessage(id);
      if (message) mountEntry(message, group.stream, group.inner, true);
    }
  }
  group.box.dataset.open = String(open);
  group.head.setAttribute('aria-expanded', String(open));
}

function updateGroupMeta(group) {
  const parts = [];
  for (const [kind, unit] of PROCESS_LABELS) {
    const count = group.counts.get(kind) ?? 0;
    if (count > 0) parts.push(`${count} ${unit}`);
  }
  group.meta.textContent = parts.join(' · ');
}

function createTurnGroup() {
  const theme = streamEl.getAttribute('data-theme') ?? state?.settings?.theme ?? 'dark';
  const box = document.createElement('section');
  box.className = 'turn-group';
  // live：过程中不显示栏头，和原来一样平铺；done：收尾后收成一条栏。
  box.dataset.stage = 'live';
  box.dataset.open = 'true';

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'turn-group-head';
  head.hidden = true;
  head.setAttribute('aria-expanded', 'true');
  const chev = document.createElement('span');
  chev.className = 'turn-group-chev';
  chev.innerHTML = CHEVRON_ICON;
  const title = document.createElement('span');
  title.className = 'turn-group-title';
  title.textContent = '过程';
  const meta = document.createElement('span');
  meta.className = 'turn-group-meta';
  head.append(chev, title, meta);

  const body = document.createElement('div');
  body.className = 'turn-group-body';
  const clip = document.createElement('div');
  clip.className = 'turn-group-clip';
  const inner = document.createElement('div');
  inner.className = 'turn-group-inner';
  inner.setAttribute('data-theme', theme);
  clip.appendChild(inner);
  body.appendChild(clip);
  box.append(head, body);

  const group = {
    box,
    head,
    meta,
    inner,
    counts: new Map(),
    deferred: [],
    // 栏内自带一条 claw-messages 流：update / remove 按它自己的容器走，节点在栏里也不会失联。
    stream: createStream(inner, { theme, markdown: true, textRenderer, onAction: handleAction }),
  };
  head.addEventListener('click', () => {
    delete box.dataset.instant;
    setGroupOpen(group, box.dataset.open !== 'true');
  });
  streamEl.appendChild(box);
  return group;
}

function turnGroupFor(turn, replay) {
  const existing = turnGroups.get(turn);
  if (existing) return existing;
  const group = createTurnGroup();
  turnGroups.set(turn, group);
  if (replay && timeline.endedTurns.has(turn)) {
    // 回放：这一轮早就收尾了，直接建成收起态，不播收起动画。
    group.box.dataset.stage = 'done';
    group.box.dataset.instant = 'true';
    group.head.hidden = false;
    setGroupOpen(group, timeline.hasPending(turn));
  }
  return group;
}

/** 一轮收尾：把本轮的过程组件收成一条栏。 */
function settleTurnGroup() {
  const group = turnGroups.get(timeline.turn);
  if (!group || group.box.dataset.stage === 'done') return;
  group.box.dataset.stage = 'done';
  group.head.hidden = false;
  updateGroupMeta(group);
  setGroupOpen(group, timeline.hasPending(timeline.turn));
}

function renderChildNotice(message) {
  const card = document.createElement('article');
  card.className = 'child-notice';
  card.dataset.status = message.status ?? '';
  const header = document.createElement('div');
  header.className = 'child-notice-header';
  const body = document.createElement('div');
  body.className = 'child-notice-body';
  body.id = `${message.id}-body`;
  body.hidden = true;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'child-notice-toggle';
  toggle.setAttribute('aria-controls', body.id);
  toggle.setAttribute('aria-expanded', 'false');
  const chevron = document.createElement('span');
  chevron.className = 'child-notice-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = CHEVRON_ICON;
  const name = document.createElement('strong');
  name.textContent = message.name || '子 Bot';
  const status = document.createElement('span');
  status.className = 'child-notice-status';
  status.textContent = CHILD_NOTICE_STATUS.get(message.status) ?? '任务通知';
  toggle.append(chevron, name, status);
  toggle.addEventListener('click', () => {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (!body.hidden && !body.hasChildNodes()) {
      if (Array.isArray(message.questions) && message.questions.length) {
        const questions = document.createElement('ul');
        for (const question of message.questions) {
          const item = document.createElement('li');
          item.textContent = [question?.header, question?.question ?? question?.text, question?.detail]
            .filter(Boolean).join('\n');
          questions.appendChild(item);
        }
        body.appendChild(questions);
      }
      if (message.error) {
        const error = document.createElement('p');
        error.textContent = message.error;
        body.appendChild(error);
      }
      if (message.reply) {
        const reply = renderMarkdown(message.reply, renderCtx);
        body.appendChild(reply);
        if (message.fullReplyTaskId) {
          void api(`/api/sub-bots/${encodeURIComponent(message.botId)}/events`).then(({ events }) => {
            const turn = events.findLast((event) => event.kind === 'turn.ended' && event.sourceTaskId === message.fullReplyTaskId);
            if (turn?.text?.length > message.reply.length) reply.replaceWith(renderMarkdown(turn.text, renderCtx));
          }).catch(() => { /* 子会话不可用时继续展示已保存的回复。 */ });
        }
      }
      if (!body.hasChildNodes()) body.textContent = '没有可显示的回调详情';
    }
  });
  header.appendChild(toggle);
  if (message.botId) {
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'child-notice-jump';
    jump.textContent = '查看对话';
    jump.setAttribute('aria-label', `查看${name.textContent}的对话`);
    jump.addEventListener('click', () => {
      void openConversation(message.botId, message.botId).catch((error) => notify(error.message, { tone: 'fail' }));
    });
    header.appendChild(jump);
  }
  card.append(header, body);
  return card;
}

/**
 * 追加一条消息并登记它的节点。过程组件进所属轮次的折叠栏，其余直接进消息流。
 * replay：回放 / 换主题重建，按消息的最终状态整条渲染，不走流式控制器。
 */
function appendEntry(message, { replay = false } = {}) {
  if (!PROCESS_KINDS.has(message.kind)) {
    mountEntry(message, ensureStream(), streamEl, replay);
    return;
  }
  const group = turnGroupFor(timeline.turnOf(message.id), replay);
  group.counts.set(message.kind, (group.counts.get(message.kind) ?? 0) + 1);
  updateGroupMeta(group);
  if (replay && group.box.dataset.open === 'false') {
    group.deferred.push(message.id);
    return;
  }
  // 收尾后到达的过程卡也应该能看到。
  if (group.box.dataset.open !== 'true') setGroupOpen(group, true);
  mountEntry(message, group.stream, group.inner, replay);
}

function mountEntry(message, s, host, replay) {
  if (selectedBotId && message.kind === 'text') {
    const sender = message.role === 'user';
    const author = document.createElement('div');
    author.className = sender ? 'sub-bot-author sub-bot-author--sender' : 'sub-bot-author';
    author.textContent = sender ? '主 Bot' : selectedSubBot()?.name ?? '子 Bot';
    host.appendChild(author);
  }
  let entry;
  if (message.kind === 'child-notice') {
    const node = renderChildNotice(message);
    host.appendChild(node);
    entry = { node };
  } else if (message.kind === 'question') {
    // 问答卡是宿主自绘的，不走 claw-messages 的 renderer。
    const node = renderQuestionCard(message);
    host.appendChild(node);
    entry = { node, question: true, stream: s };
  } else if (DSH_RUNS[message.kind]) {
    const controller = s[DSH_RUNS[message.kind]]({ ...message, ...(selectedBotId ? { controls: [] } : {}) });
    entry = { node: controller.node, controller, dshRun: true, stream: s };
  } else if (!replay && message.kind === 'text' && message.role === 'bot') {
    // bot 回复：不用 beginText（它流式阶段只写纯文本、结束才渲染 markdown），
    // 而是维护 DOM 节点，边流边按节流重绘 markdown。
    entry = { node: s.append(message), streamingMarkdown: true, messageId: message.id, timer: null, dirty: null, stream: s };
  } else if (!replay && message.kind === 'thinking') {
    // 思考中默认展开，结束（finish）时再收起。
    const controller = s.beginThinking({ open: true });
    if (message.text) controller.push(message.text);
    entry = { controller, stream: s };
  } else {
    entry = { node: s.append(message), stream: s };
  }
  entryNodes.set(message.id, entry);
}

function ensureStream(theme = state?.settings?.theme ?? 'dark') {
  if (stream) return stream;
  stream = createStream(streamEl, { theme, markdown: true, textRenderer, onAction: handleAction });
  return stream;
}

/**
 * claw-messages 只在容器「没有」data-theme 时才写入主题，而 destroy() 不删这个属性。
 * 所以重建前必须清掉它并清空子节点，否则第二次永远沿用旧主题。
 */
function resetStreamForTheme(theme) {
  if (stream) {
    stream.destroy();
    stream = null;
  }
  streamEl.removeAttribute('data-theme');
  ensureStream(theme);
  renderHistory(historyStart);
  stickToBottom(true);
}

function renderHistory(start) {
  cancelAnimationFrame(bottomFrame);
  bottomFrame = 0;
  for (const entry of entryNodes.values()) clearTimeout(entry.timer);
  entryNodes.clear();
  turnGroups.clear();
  ensureStream().clear();
  historyStart = start;
  for (const message of timeline.model.messages.slice(start)) appendEntry(message, { replay: true });
  loadOlderButton.hidden = historyStart === 0;
  syncEmpty();
  rebuildPromptRail();
}

function loadOlderMessages(targetId) {
  if (historyStart === 0 || !streamEl.firstElementChild) return;
  const messages = timeline.model.messages;
  const target = targetId ? messages.findIndex((message) => message.id === targetId) : historyStart;
  if (target < 0 || (targetId && target >= historyStart)) return;
  const start = timeline.pageStart(targetId ? Math.min(target + 1, historyStart) : historyStart);
  const anchor = streamEl.firstElementChild;
  const last = streamEl.lastElementChild;
  const top = anchor.getBoundingClientRect().top;
  for (const message of messages.slice(start, historyStart)) appendEntry(message, { replay: true });
  const earlier = document.createDocumentFragment();
  while (last.nextSibling) earlier.appendChild(last.nextSibling);
  streamEl.insertBefore(earlier, anchor);
  historyStart = start;
  loadOlderButton.hidden = start === 0;
  scrollerEl.scrollTop += anchor.getBoundingClientRect().top - top;
  updateScrollAffordance();
}

function applyActions(actions) {
  if (actions.length === 0) return;
  const s = ensureStream();
  const follow = nearBottom();
  let userAppended = false;
  for (const action of actions) {
    if (action.op === 'append') {
      const message = action.message;
      appendEntry(message);
      if (message.kind === 'text' && message.role === 'user') userAppended = true;
      continue;
    }
    if (action.op === 'push') {
      const entry = entryNodes.get(action.id);
      if (entry?.controller) {
        entry.controller.push(action.text);
        continue;
      }
      const message = timeline.model.getMessage(action.id);
      if (entry?.node && message?.kind === 'text' && message.role === 'bot') {
        // 回放可能发生在本轮还在生成时，此时需要继续更新回放建立的节点。
        entry.streamingMarkdown = true;
        entry.messageId = message.id;
        scheduleMarkdownRedraw(entry, message);
      } else if (entry?.node && message?.kind === 'thinking') {
        entry.node = (entry.stream ?? s).update(entry.node, message);
      }
      continue;
    }
    if (action.op === 'finish') {
      const entry = entryNodes.get(action.id);
      if (entry?.controller) {
        // 想完了就收起来，想看再点开。
        entry.controller.finish({ open: false });
        entry.controller = null;
        continue;
      }
      if (entry?.streamingMarkdown) {
        flushMarkdownRedraw(entry);
        entry.streamingMarkdown = false;
      } else if (entry?.node) {
        const message = timeline.model.getMessage(action.id);
        if (message?.kind === 'thinking') entry.node = (entry.stream ?? s).update(entry.node, message);
      }
      continue;
    }
    if (action.op === 'update') {
      const entry = entryNodes.get(action.id);
      const message = timeline.model.getMessage(action.id);
      if (!entry || !message) continue;
      if (entry.dshRun) {
        entry.controller.update({ ...action.patch, ...(selectedBotId ? { controls: [] } : {}) });
        continue;
      }
      if (entry.question) {
        const next = renderQuestionCard(message);
        entry.node.replaceWith(next);
        entry.node = next;
        continue;
      }
      if (entry.node && message.kind === 'text' && message.role === 'bot') {
        redrawMarkdown(entry, message);
        continue;
      }
      if (entry.node) entry.node = (entry.stream ?? s).update(entry.node, message);
      continue;
    }
    if (action.op === 'remove') {
      const entry = entryNodes.get(action.id);
      if (entry?.timer) clearTimeout(entry.timer);
      if (entry?.node) (entry.stream ?? s).remove(entry.node);
      entryNodes.delete(action.id);
      continue;
    }
  }
  syncEmpty();
  if (follow) stickToBottom(true);
  if (userAppended) rebuildPromptRail();
}

/** 没有消息时给一句开场白，有消息就收起来。 */
function syncEmpty() {
  $('stream-empty').hidden = timeline.model.messages.length > 0;
}

function nearBottom() {
  return scrollerEl.scrollHeight - scrollerEl.scrollTop - scrollerEl.clientHeight < 120;
}

/** 贴底跟随；用户主动往上翻时不打扰。 */
function stickToBottom(force = false) {
  if (bottomFrame) return;
  if (!force && !nearBottom()) return;
  bottomFrame = requestAnimationFrame(() => {
    bottomFrame = 0;
    scrollerEl.scrollTop = scrollerEl.scrollHeight;
    updateScrollAffordance();
  });
}

/* 流式 Markdown：按节流重绘，别每个 token 都跑一遍 marked。 */
const MARKDOWN_REDRAW_MS = 70;

/** 离屏渲染用：和 stream 内部同一套 doc / emit。 */
const renderCtx = { doc: document, emit: handleAction };

/**
 * 重绘一条正在流式输出的回复。
 * stream.update 是整条换节点，而 .cm-root > * 带入场淡入，节点一换动画就重播，
 * 流式期间看起来就是整条回复一直闪；所以只把新内容离屏渲染出来，
 * 再按块就地打进已有节点（见 markdown-stream.js）。对不上时退回整条替换。
 */
function redrawMarkdown(entry, message) {
  if (!stream || !entry.node.isConnected) return;
  const follow = nearBottom();
  try {
    const box = entry.node.querySelector('.cm-md');
    const next = textRenderer(message, renderCtx).querySelector('.cm-md');
    if (box && next && patchMarkdown(box, next)) {
      if (follow) stickToBottom(true);
      return;
    }
  } catch (error) {
    console.error('流式重绘失败，改用整条替换', error);
  }
  entry.node = (entry.stream ?? stream).update(entry.node, message);
  if (follow) stickToBottom(true);
}

function scheduleMarkdownRedraw(entry, message) {
  entry.dirty = message;
  if (entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const target = entry.dirty;
    entry.dirty = null;
    if (!target) return;
    redrawMarkdown(entry, target);
  }, MARKDOWN_REDRAW_MS);
}

function flushMarkdownRedraw(entry) {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const target = entry.dirty ?? timeline.model.getMessage(entry.messageId);
  entry.dirty = null;
  if (!target) return;
  redrawMarkdown(entry, target);
}

function renderAvatarState(kind) {
  if (!avatar) return;
  const map = {
    'turn.started': 'listening',
    'reasoning.delta': 'thinking',
    'assistant.delta': 'streaming',
    'tool.started': 'working',
    'approval.requested': 'waiting',
    'turn.ended': 'finished',
    'session.lost': 'failed',
    'run.failed': 'failed',
  };
  const next = map[kind];
  if (!next) return;
  avatar.setState(next);
  avatarPreview?.setState(next);
  if (kind === 'turn.ended') {
    setTimeout(() => {
      avatar?.setState('idle');
      avatarPreview?.setState('idle');
    }, 1200);
  }
}

/* ---------------- 窗口壳 ---------------- */

function wireShell() {
  const controls = $('window-controls');
  if (!window.clawShell) {
    controls.hidden = true;
    $('update-row').hidden = true;
    return;
  }
  controls.hidden = false;
  window.clawShell.onUpdateState?.((next) => renderUpdateState(next));
  window.clawShell.onOpenSettings?.((pane) => {
    if (!state || state.setup?.required) return;
    const target = pane || 'about';
    if ($('settings-modal').hidden) openSettings(target);
    else activatePane(target);
  });
  for (const button of controls.querySelectorAll('[data-win]')) {
    button.addEventListener('click', () => {
      const action = button.dataset.win;
      if (action === 'minimize') window.clawShell.minimize();
      if (action === 'maximize') window.clawShell.maximize();
      if (action === 'close') window.clawShell.close();
    });
  }
  void refreshUpdateState();
}

/* ---------------- 会话 ---------------- */

/** 最近的会话在前；启动时按这个顺序打开最近一条。 */
function sortConversations(conversations) {
  return [...conversations].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

function selectedSubBot() {
  return subBots.find((bot) => bot.id === selectedBotId) ?? selectedBotProfile;
}

function renderBotSelection() {
  const bot = selectedSubBot();
  $('sub-bot-header').hidden = !selectedBotId;
  $('sub-bot-name').textContent = bot?.name ?? '';
  $('sub-bot-status').textContent = bot ? BOT_STATUS[bot.status] ?? bot.status : '';
  $('composer').hidden = Boolean(selectedBotId);
  $('avatar').setAttribute('aria-current', String(!selectedBotId));
  $('stream-empty-title').textContent = selectedBotId ? '还没有委派记录' : '今天想做点什么？';
  $('stream-empty-hint').textContent = selectedBotId ? '主 Bot 派发的任务与回复会显示在这里' : 'Enter 发送 · Shift + Enter 换行';
  for (const [id, { row }] of subBotRows) row.setAttribute('aria-current', String(id === selectedBotId));
  const approvals = $('sub-bot-approvals');
  approvals.hidden = Boolean(selectedBotId) || !subBotApprovals.length;
  approvals.replaceChildren(...subBotApprovals.map(({ botId, name, summary }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${name} 等待审批 · 查看请求`;
    button.title = summary ?? '';
    button.addEventListener('click', () => {
      void openConversation(botId, botId).catch((error) => notify(error.message, { tone: 'fail' }));
    });
    return button;
  }));
}

async function refreshSubBots() {
  const revision = ++subBotRevision;
  const { bots, approvals = [] } = await api('/api/sub-bots');
  if (revision !== subBotRevision) return;
  const previous = subBots.find((bot) => bot.id === selectedBotId);
  subBots = bots;
  subBotApprovals = approvals;
  if (previous && !bots.some((bot) => bot.id === selectedBotId)) {
    selectedBotProfile = { ...previous, mode: 'archived', status: 'archived' };
  }
  for (const [id, entry] of subBotRows) {
    if (bots.some((bot) => bot.id === id)) continue;
    entry.mark.destroy();
    entry.row.remove();
    subBotRows.delete(id);
  }
  for (const bot of bots) {
    let entry = subBotRows.get(bot.id);
    if (!entry) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'rail-item';
      row.dataset.botId = bot.id;
      const icon = document.createElement('span');
      icon.className = 'sub-bot-mark';
      icon.setAttribute('aria-hidden', 'true');
      const meta = document.createElement('span');
      meta.className = 'sub-bot-meta';
      const name = document.createElement('strong');
      const status = document.createElement('small');
      meta.append(name, status);
      row.append(icon, meta);
      row.addEventListener('click', () => {
        void openConversation(bot.id, bot.id).catch((error) => notify(error.message, { tone: 'fail' }));
      });
      $('sub-bot-list').appendChild(row);
      entry = { row, name, status, mark: mountBlobMark(icon, { ...bot.avatar, size: 34, interactive: false }) };
      subBotRows.set(bot.id, entry);
    }
    entry.row.title = bot.role;
    entry.name.textContent = bot.name;
    entry.status.textContent = BOT_STATUS[bot.status] ?? bot.status;
    entry.row.dataset.status = bot.status;
    entry.mark.setShape(bot.avatar.shape);
    entry.mark.setColor(bot.avatar.color);
  }
  renderBotSelection();
}

function rememberTimeline(id, snapshot) {
  if (!id || !eventsConnected) return;
  timelineCache.delete(id);
  timelineCache.set(id, snapshot);
  if (timelineCache.size > TIMELINE_CACHE_SIZE) timelineCache.delete(timelineCache.keys().next().value);
}

function showConversation(id, botId, snapshot, refresh) {
  const follow = !refresh || nearBottom();
  const scrollTop = scrollerEl.scrollTop;
  activeConversationId = id;
  selectedBotId = botId;
  selectedBotProfile = snapshot.profile;
  if (!botId) mainConversationId = id;
  if (!refresh) lastSend = null;
  timeline = snapshot.timeline;
  rememberTimeline(id, snapshot);
  renderBotSelection();
  renderHistory(follow ? timeline.pageStart() : Math.min(historyStart, timeline.pageStart()));
  if (follow) stickToBottom(true);
  else scrollerEl.scrollTop = scrollTop;
  updateScrollAffordance();
  setRunning(timeline.running);
}

async function openConversation(id, botId = null, { refresh = false, restart = false } = {}) {
  const previous = timelineLoad;
  if (!refresh && !restart && ((previous && previous.id === id) || (!previous && id === activeConversationId))) return;
  previous?.controller.abort();
  timelineLoad = null;
  if (previous && previous.id === activeConversationId && previous.id !== id) {
    for (const event of previous.pending) applyLiveConversationEvent(event);
  }
  scrollerEl.removeAttribute('aria-busy');
  syncSendState();
  if (!refresh && id === activeConversationId) return;

  const cached = eventsConnected && !refresh && !restart ? timelineCache.get(id) : null;
  if (cached) {
    showConversation(id, botId, cached, false);
    return;
  }
  const controller = new AbortController();
  const loading = {
    id, botId, refresh, controller, connected: eventsConnected,
    pending: previous?.id === id ? previous.pending : [],
  };
  timelineLoad = loading;
  scrollerEl.setAttribute('aria-busy', 'true');
  syncSendState();
  try {
    const endpoint = botId ? `/api/sub-bots/${encodeURIComponent(botId)}/events` : `/api/conversations/${encodeURIComponent(id)}/events`;
    const history = id ? await api(endpoint, { signal: controller.signal }) : { events: [] };
    const replayed = await replayConversation(history.events, loading.pending, { signal: controller.signal });
    if (timelineLoad !== loading) return;
    showConversation(id, botId, { timeline: replayed, profile: history.bot ?? null }, refresh);
  } catch (error) {
    if (timelineLoad !== loading) return;
    if (id === activeConversationId) for (const event of loading.pending) applyLiveConversationEvent(event);
    throw error;
  } finally {
    if (timelineLoad === loading) {
      timelineLoad = null;
      scrollerEl.removeAttribute('aria-busy');
      syncSendState();
    }
  }
}

async function newConversation() {
  const body = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: `对话 ${new Date().toLocaleTimeString()}` }),
  });
  state = await api('/api/state');
  await openConversation(body.conversation.id);
  $('input').focus();
}

async function send(text, attachments = null) {
  if (selectedBotId) return;
  if (!activeConversationId) await newConversation();
  stickToBottom(true);
  await api('/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: activeConversationId, text, ...(attachments?.length ? { attachments } : {}) }),
  });
}

/** 重试：把这一轮的用户消息原样再发一次。 */
function retryLastPrompt() {
  if (activeTurn || selectedBotId || timelineLoad) return;
  const payload = retryPayload({ lastSend, messages: timeline.model.messages });
  if (!payload.text && !(payload.attachments?.length > 0)) return;
  setRunning(true);
  void send(payload.text, payload.attachments).catch((error) => {
    setRunning(false);
    notify(`重试失败：${error.message}`, { tone: 'fail' });
  });
}

/** 停止当前这一轮。服务端已经没有在跑的轮次时，本地状态跟着收。 */
async function stop() {
  if (!activeConversationId || stopping) return;
  stopping = true;
  $('composer').dataset.stopping = 'true';
  $('send').setAttribute('aria-label', '正在停止…');
  syncSendState();
  try {
    const { ok } = await api('/api/cancel', {
      method: 'POST',
      body: JSON.stringify({ conversationId: activeConversationId }),
    });
    if (!ok) setRunning(false);
  } catch (error) {
    stopping = false;
    $('composer').dataset.stopping = 'false';
    $('send').setAttribute('aria-label', '停止');
    syncSendState();
    notify(`停止失败：${error.message}`, { tone: 'fail' });
  }
}

/* ---------------- 事件流 ---------------- */

function applyLiveConversationEvent(event) {
  if (event.kind === 'turn.started') setRunning(true);
  applyActions(timeline.apply(event));
  if (!selectedBotId) renderAvatarState(event.kind);
  if (event.kind !== 'turn.ended') return;
  settleTurnGroup();
  setRunning(false);
  const afterText = event.afterTurn?.status === 'completed' ? String(event.afterTurn.output ?? '').trim() : '';
  if (event.ok && afterText && !/^无[\s。.!！]*$/.test(afterText)) notify(`小动作：${afterText}`, { duration: 5000 });
  if (pendingTheme) {
    const theme = pendingTheme;
    pendingTheme = null;
    resetStreamForTheme(theme);
  }
}

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onopen = () => {
    eventsConnected = true;
    void refreshSubBots().catch((error) => notify(error.message, { tone: 'fail' }));
    if (eventsDown) {
      eventsDown = false;
      hideToast();
    }
    const loading = timelineLoad;
    // 若历史读取早于订阅建立，重新取快照，覆盖中间可能遗漏的事件。
    if (loading && !loading.connected) {
      void openConversation(loading.id, loading.botId, { refresh: loading.refresh, restart: true })
        .catch((error) => notify(`同步对话失败：${error.message}`, { tone: 'warn' }));
    } else if (activeConversationId && !loading) {
      void openConversation(activeConversationId, selectedBotId, { refresh: true })
        .catch((error) => notify(`同步对话失败：${error.message}`, { tone: 'warn' }));
    }
  };
  source.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.kind === 'sub-bots.changed') {
      void refreshSubBots().catch((error) => notify(error.message, { tone: 'fail' }));
      return;
    }
    if (timelineLoad?.id === event.conversationId) {
      timelineLoad.pending.push(event);
      return;
    }
    if (!event.conversationId) return;
    if (event.conversationId === activeConversationId) applyLiveConversationEvent(event);
    else timelineCache.get(event.conversationId)?.timeline.apply(event);
  };
  source.onerror = () => {
    eventsConnected = false;
    timelineCache.clear();
    if (timelineLoad) timelineLoad.connected = false;
    if (eventsDown) return;
    eventsDown = true;
    notify('与本地服务的连接断开，重试中…', { tone: 'warn', duration: 0 });
  };
}

/* ---------------- 设置 ---------------- */

/** 当前形象：形状 + 颜色 + 眼睛。旧设置只存了 preset，按 preset 还原。 */
function avatarLook() {
  const saved = state.settings.avatar ?? {};
  const preset = AVATAR_PRESETS[saved.preset] ?? AVATAR_PRESETS.classic;
  return {
    shape: SHAPE_OPTIONS.some((option) => option.id === saved.shape) ? saved.shape : preset.shape,
    color: COLOR_OPTIONS.some((option) => option.id === saved.color) ? saved.color : preset.color,
    eyes: normalizePetEyes(saved.eyes),
  };
}

function mountAvatar() {
  if (avatar) avatar.destroy();
  $('avatar').innerHTML = '';
  avatar = mountBlobMark($('avatar'), { ...avatarLook(), size: 132, interactive: false });
  avatar.element.setAttribute('aria-hidden', 'true');
  wireAvatarGaze();
}

/* ---------------- 形象视线：跟随整个窗口 ---------------- */

let gazeWired = false;
/** 指针已经离开窗口；头像上的 pointerleave 可能先到也可能后到，用它决定要不要把方向补回去。 */
let gazeOutside = false;

/**
 * blobmark 自己只在头像元素上听指针：指针一离开头像，视线就被清空回正。
 * 这里把方向计算搬到窗口上——整屏移动指针，bot 都看着指针。
 *
 * 方向算法和库里一致：以头像中心为原点，除以「头像宽度 × 2」，y 轴取反，夹到 [-1, 1]。
 */
function wireAvatarGaze() {
  const host = $('avatar');
  const mark = () => host.querySelector('.blob-mark') ?? host;
  const clamp = (value) => Math.max(-1, Math.min(1, value));
  const look = (x, y) => {
    const rect = mark().getBoundingClientRect();
    const span = Math.max(rect.width, 1) * 2;
    avatar?.gaze([clamp((x - (rect.left + rect.width / 2)) / span), clamp(-(y - (rect.top + rect.height / 2)) / span)]);
  };

  // 库在头像上自己绑的 pointerleave 会把视线清空；这个监听器注册得比它晚，
  // 紧跟着按离开时的坐标把方向补回去（指针已经出了窗口就不补，让视线回正）。
  mark().addEventListener('pointerleave', (event) => {
    if (!gazeOutside) look(event.clientX, event.clientY);
  });

  if (gazeWired) return;
  gazeWired = true;

  // 指针事件可能比帧还密：攒到下一帧再算一次，别每个事件都重绘一遍 SVG。
  let pending = null;
  let frame = 0;
  window.addEventListener(
    'pointermove',
    (event) => {
      gazeOutside = false;
      pending = { x: event.clientX, y: event.clientY };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!pending) return;
        const point = pending;
        pending = null;
        look(point.x, point.y);
      });
    },
    { passive: true },
  );
  // 指针离开窗口（不是离开头像）：视线回正。
  document.documentElement.addEventListener('pointerleave', () => {
    gazeOutside = true;
    avatar?.gaze(null);
  });
}

/** 把形状、颜色、眼睛落到所有形象上：左栏、设置里的预览、形状缩略图。 */
function applyLook(look) {
  state.settings.avatar = look;
  if (look.eyes.mode === 'fill') lastEyeColor = look.eyes.color;
  avatar?.setShape(look.shape);
  avatar?.setColor(look.color);
  avatar?.setConfig({ eyes: look.eyes });
  avatarPreview?.setShape(look.shape);
  avatarPreview?.setColor(look.color);
  avatarPreview?.setConfig({ eyes: look.eyes });
  for (const mark of shapeMarks.values()) {
    mark.setColor(look.color);
    mark.setConfig({ eyes: look.eyes });
  }
  syncAvatarPicker();
}

/** 先换形象再落库；落库失败就换回去，不让界面和设置分家。 */
async function chooseLook(patch) {
  const previous = avatarLook();
  const next = { ...previous, ...patch, eyes: normalizePetEyes(patch.eyes ?? previous.eyes) };
  if (JSON.stringify(next) === JSON.stringify(previous)) return;
  applyLook(next);
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ avatar: next }) });
  } catch (error) {
    applyLook(previous);
    notify(`切换形象失败：${error.message}`, { tone: 'fail' });
  }
}

/** 设置里放大的当前形象：和左栏是同一个形象，跟着事件换状态。 */
function syncAvatarPreview() {
  const { shape, color, eyes } = avatarLook();
  if (avatarPreview) {
    avatarPreview.setShape(shape);
    avatarPreview.setColor(color);
    avatarPreview.setConfig({ eyes });
    return;
  }
  avatarPreview = mountBlobMark($('avatar-preview'), { shape, color, eyes, size: 168, interactive: false, ariaLabel: '当前形象' });
}

/** 形状和色板只建一次，之后就地切换选中态：边框能过渡，键盘焦点也不会丢。 */
function renderAvatarPicker() {
  const shapeGrid = $('shape-grid');
  if (shapeGrid.childElementCount === 0) {
    const { color, eyes } = avatarLook();
    for (const option of SHAPE_OPTIONS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'shape-option';
      button.dataset.shape = option.id;
      button.setAttribute('role', 'radio');
      button.title = option.label;
      button.setAttribute('aria-label', option.label);
      button.addEventListener('click', () => void chooseLook({ shape: option.id }));
      // 缩略图是静态帧、装饰性的：可点的是外面的按钮，名字也由按钮给出
      const mark = mountBlobMark(button, {
        shape: option.id,
        color,
        eyes,
        size: 36,
        reducedMotion: true,
        interactive: false,
        followPointer: false,
      });
      mark.element.setAttribute('aria-hidden', 'true');
      shapeMarks.set(option.id, mark);
      shapeGrid.appendChild(button);
    }
  }
  const colorGrid = $('color-grid');
  if (colorGrid.childElementCount === 0) {
    for (const option of COLOR_OPTIONS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'color-option';
      button.dataset.color = option.id;
      button.style.setProperty('--swatch', option.hex);
      button.setAttribute('role', 'radio');
      button.title = option.label;
      button.setAttribute('aria-label', option.label);
      button.addEventListener('click', () => void chooseLook({ color: option.id }));
      colorGrid.appendChild(button);
    }
  }

  // 眼睛：模式用分段控件，颜色沿用色板，最后跟一个取色器。
  const eyeSeg = $('eye-seg');
  if (eyeSeg.dataset.wired !== 'true') {
    eyeSeg.dataset.wired = 'true';
    for (const button of eyeSeg.children) {
      button.addEventListener('click', () => void chooseEyeMode(button.dataset.eyeMode));
    }
  }
  const eyeGrid = $('eye-color-grid');
  if (eyeGrid.querySelector('.color-option') === null) {
    const custom = $('eye-color-custom');
    for (const option of PET_EYE_COLORS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'color-option';
      button.dataset.eyeColor = option.id;
      button.style.setProperty('--swatch', option.id);
      button.setAttribute('role', 'radio');
      button.title = option.label;
      button.setAttribute('aria-label', option.label);
      button.addEventListener('click', () => void chooseLook({ eyes: { mode: 'fill', color: option.id } }));
      eyeGrid.insertBefore(button, custom);
    }
    // 取色器拖动时 input 事件会连着发很多次，落地用 change（松开时才触发）。
    $('eye-color-custom-input').addEventListener('change', (event) => {
      void chooseLook({ eyes: { mode: 'fill', color: event.target.value } });
    });
  }

  syncAvatarPicker();
  syncAvatarPreview();
}

/** 切回「填充」时沿用上次选的眼睛颜色：镂空状态下设置里读不到颜色。 */
function chooseEyeMode(mode) {
  if (mode === 'cutout') return chooseLook({ eyes: { mode: 'cutout' } });
  return chooseLook({ eyes: { mode: 'fill', color: lastEyeColor } });
}

function syncAvatarPicker() {
  const { shape, color, eyes } = avatarLook();
  if (eyes.mode === 'fill') lastEyeColor = eyes.color;
  for (const button of $('shape-grid').children) {
    const active = button.dataset.shape === shape;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', String(active));
  }
  for (const button of $('color-grid').children) {
    const active = button.dataset.color === color;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', String(active));
  }
  for (const button of $('eye-seg').children) {
    button.setAttribute('aria-checked', String(button.dataset.eyeMode === eyes.mode));
  }
  const filled = eyes.mode === 'fill';
  for (const button of $('eye-color-grid').querySelectorAll('.color-option')) {
    const active = filled && button.dataset.eyeColor === eyes.color;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', String(active));
  }
  const custom = $('eye-color-custom');
  const customInput = $('eye-color-custom-input');
  const customColor = filled ? eyes.color : lastEyeColor;
  custom.classList.toggle('is-active', filled && !PET_EYE_COLORS.some((option) => option.id === eyes.color));
  custom.style.setProperty('--swatch', customColor);
  if (customInput.value.toLowerCase() !== customColor) customInput.value = customColor;
  $('eye-color-group').classList.toggle('is-disabled', !filled);
}

/* ---------------- 下拉（设置里的模型、引导页的默认模型共用） ---------------- */

/**
 * 触发器 + 浮层菜单。
 * options() 返回 [{ value, label, group?, children? }]。
 * 带 children 的选项进入二级列表（思考强度）；choose(value, childValue?) 负责落地。
 */
function createDropdown({ trigger, container, id, label, options, value, choose }) {
  let menu = null;
  let open = false;
  let active = -1;
  let timer = null;
  /** 当前打开的二级列表对应的模型选项；null 表示一级模型列表。 */
  let paneOption = null;
  /** 从二级列表返回时，焦点回到打开它的模型行。 */
  let parentActive = -1;

  const ensureMenu = () => {
    if (menu) return menu;
    menu = document.createElement('div');
    menu.className = 'menu';
    menu.id = id;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', label);
    menu.hidden = true;
    container.appendChild(menu);
    // 点菜单里的空白处不抢焦点：键盘导航要一直挂在触发器上
    menu.addEventListener('mousedown', (event) => event.preventDefault());
    return menu;
  };

  /** 当前这一级可导航的选项（一级是模型，二级是思考强度）。 */
  const currentChoices = () => (paneOption ? paneOption.children ?? [] : options());

  const setActive = (index, scroll = true) => {
    const items = ensureMenu().querySelectorAll('.menu-item');
    if (items.length === 0) return;
    active = ((index % items.length) + items.length) % items.length;
    items.forEach((item, i) => item.classList.toggle('is-active', i === active));
    const current = items[active];
    trigger.setAttribute('aria-activedescendant', current.id);
    if (scroll) current.scrollIntoView({ block: 'nearest' });
  };

  const close = () => {
    if (!open) return;
    open = false;
    paneOption = null;
    parentActive = -1;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    ensureMenu().setAttribute('data-open', 'false');
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!open) ensureMenu().hidden = true;
    }, 180);
  };

  const pick = (option, childValue) => {
    close();
    choose(option.value, childValue);
  };

  const render = () => {
    const node = ensureMenu();
    node.textContent = '';
    node.setAttribute('aria-label', paneOption ? '思考强度' : label);

    if (paneOption) {
      const head = document.createElement('div');
      head.className = 'menu-pane-head';
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'menu-back';
      back.setAttribute('aria-label', '返回模型列表');
      back.textContent = '← 返回';
      back.addEventListener('click', () => backToModels());
      head.appendChild(back);
      const model = document.createElement('span');
      model.className = 'menu-pane-model';
      model.textContent = paneOption.label;
      model.title = paneOption.group ? `${paneOption.group} · ${paneOption.label}` : paneOption.label;
      head.appendChild(model);
      node.appendChild(head);

      const heading = document.createElement('div');
      heading.className = 'menu-group';
      heading.textContent = '思考强度';
      node.appendChild(heading);

      (paneOption.children ?? []).forEach((child, index) => {
        const item = document.createElement('div');
        item.className = 'menu-item';
        item.id = `${id}-effort-${index}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(child.selected === true));
        const text = document.createElement('span');
        text.className = 'menu-item-text';
        text.textContent = child.label;
        item.appendChild(text);
        if (child.default === true) {
          const tag = document.createElement('span');
          tag.className = 'menu-tag';
          tag.textContent = '默认';
          item.appendChild(tag);
        }
        item.insertAdjacentHTML('beforeend', CHECK_ICON);
        item.addEventListener('click', () => pick(paneOption, child.value));
        item.addEventListener('mousemove', () => setActive(index, false));
        node.appendChild(item);
      });
      return;
    }

    let group = null;
    options().forEach((option, index) => {
      if (option.group && option.group !== group) {
        group = option.group;
        const heading = document.createElement('div');
        heading.className = 'menu-group';
        heading.textContent = group;
        node.appendChild(heading);
      }
      const hasChildren = Array.isArray(option.children) && option.children.length > 0;
      const item = document.createElement('div');
      item.className = 'menu-item';
      item.id = `${id}-option-${index}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.value === value()));
      item.title = hasChildren ? `${option.label} · 选择思考强度` : option.label;
      const text = document.createElement('span');
      text.className = 'menu-item-text';
      text.textContent = option.label;
      item.appendChild(text);
      if (hasChildren) item.insertAdjacentHTML('beforeend', SUBMENU_ICON);
      item.insertAdjacentHTML('beforeend', CHECK_ICON);
      item.addEventListener('click', () => {
        if (hasChildren) enterEffort(option, index);
        else pick(option);
      });
      item.addEventListener('mousemove', () => setActive(index, false));
      node.appendChild(item);
    });
  };

  /** 贴着触发器放；下面放不下就翻到上面。 */
  const position = () => {
    const node = ensureMenu();
    const rect = trigger.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    node.style.minWidth = `${rect.width}px`;
    const height = node.offsetHeight;
    const below = rect.bottom + gap;
    const fitsBelow = below + height <= window.innerHeight - margin;
    const fitsAbove = rect.top - gap - height >= margin;
    const flip = !fitsBelow && fitsAbove;
    node.dataset.side = flip ? 'top' : 'bottom';
    node.style.top = `${flip ? rect.top - gap - height : below}px`;
    const left = Math.min(rect.left, window.innerWidth - node.offsetWidth - margin);
    node.style.left = `${Math.max(margin, left)}px`;
  };

  const enterEffort = (option, modelIndex) => {
    parentActive = modelIndex;
    paneOption = option;
    render();
    ensureMenu().scrollTop = 0;
    position();
    const index = (paneOption.children ?? []).findIndex((child) => child.selected === true);
    setActive(index < 0 ? 0 : index);
  };

  const backToModels = () => {
    paneOption = null;
    render();
    ensureMenu().scrollTop = 0;
    position();
    setActive(parentActive < 0 ? 0 : parentActive);
  };

  const openMenu = () => {
    if (open || trigger.disabled) return;
    paneOption = null;
    parentActive = -1;
    render();
    open = true;
    trigger.setAttribute('aria-expanded', 'true');
    ensureMenu().hidden = false;
    position();
    // 先按收起态算一次样式，再切到展开态，这样才有过渡（不依赖 rAF）。
    void ensureMenu().offsetWidth;
    ensureMenu().setAttribute('data-open', 'true');
    const index = options().findIndex((option) => option.value === value());
    setActive(index < 0 ? 0 : index);
  };

  trigger.addEventListener('click', () => {
    // 键盘的 Enter / 空格在 keydown 里已经 preventDefault，不会再合成点击
    if (open) close();
    else openMenu();
  });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) openMenu();
      else setActive(active + (event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (!open) return;
      event.preventDefault();
      const list = currentChoices();
      if (list.length > 0) setActive(event.key === 'Home' ? 0 : list.length - 1);
      return;
    }
    if (event.key === 'ArrowRight') {
      if (!open || paneOption) return;
      const option = options()[active];
      if (option?.children?.length) {
        event.preventDefault();
        enterEffort(option, active);
      }
      return;
    }
    if ((event.key === 'ArrowLeft' || event.key === 'Backspace') && open && paneOption) {
      event.preventDefault();
      backToModels();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const list = currentChoices();
      if (paneOption) {
        const child = list[active];
        if (child) pick(paneOption, child.value);
        return;
      }
      const option = list[active];
      if (!option) return;
      if (option.children?.length) enterEffort(option, active);
      else pick(option);
      return;
    }
    if (event.key === 'Escape') {
      if (!open) return;
      // 菜单开着时 Esc 只关菜单（或从二级返回一级），不连带关掉外层弹框
      event.preventDefault();
      event.stopPropagation();
      if (paneOption) backToModels();
      else close();
      return;
    }
    if (event.key === 'Tab') close();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!open) return;
    if (ensureMenu().contains(event.target) || trigger.contains(event.target)) return;
    close();
  });
  // 容器滚动或窗口变化时跟着触发器走，不让它悬在半空
  window.addEventListener('scroll', () => open && position(), true);
  window.addEventListener('resize', () => open && position());

  return {
    close,
    isOpen: () => open,
    /** 菜单开着时数据变了就重画一次；二级列表对应的模型消失时收起菜单。 */
    refresh: () => {
      if (!open) return;
      if (paneOption) {
        const nextOption = options().find((option) => option.value === paneOption.value);
        if (!nextOption?.children?.length) {
          close();
          return;
        }
        paneOption = nextOption;
        render();
        position();
        const index = nextOption.children.findIndex((child) => child.selected === true);
        setActive(index < 0 ? 0 : index);
        return;
      }
      render();
      position();
      const list = options();
      const currentIndex = list.findIndex((option) => option.value === value());
      if (list.length > 0) setActive(currentIndex < 0 ? 0 : currentIndex);
    },
  };
}

/* ---------------- 设置里的模型下拉 ---------------- */

function modelOptions() {
  return buildModelOptions(modelCatalog, state.settings.model);
}

function currentModelValue() {
  const current = state.settings.model;
  return current ? `${current.provider}/${current.id}` : '';
}

function syncModelTrigger() {
  const trigger = $('model-select');
  const options = modelOptions();
  const current = options.find((option) => option.value === currentModelValue());
  const description = current ? describeModelSelection(current, state.settings.model) : null;
  let text;
  if (modelCatalog === null) text = '加载中…';
  else if (options.length === 0) text = modelCatalogError ? '读取失败' : '暂无模型';
  else text = description?.text ?? '选择模型';
  trigger.querySelector('.select-value').textContent = text;
  trigger.disabled = options.length === 0;
  trigger.title = description?.title ?? '';
  trigger.setAttribute('aria-label', description ? `模型：${description.text}` : '模型');
}

/** 读模型目录：成功就填下拉，失败就把原因写在「检查连接」那一行。 */
async function loadModelCatalog() {
  try {
    const { providers } = await api('/api/models');
    modelCatalog = providers;
    modelCatalogError = '';
    $('check-result').textContent = `${modelOptions().length} 个模型`;
  } catch (error) {
    modelCatalog = [];
    modelCatalogError = error.message;
    $('check-result').textContent = `失败：${error.message}`;
  }
  syncModelTrigger();
  modelDropdown?.refresh();
}

let modelRefreshing = false;

/** 刷新模型：先把 DSH Desktop 的模型提供商同步到当前 DSH profile，再重读目录。 */
async function refreshModelConfig() {
  if (modelRefreshing) return;
  modelRefreshing = true;
  const button = $('refresh-models');
  const original = button.textContent;
  const status = $('check-result');
  button.disabled = true;
  button.textContent = '同步中…';
  status.textContent = '正在同步 DSH 模型配置…';
  try {
    const result = await api('/api/models/refresh', { method: 'POST', body: '{}' });
    modelCatalog = result.providers ?? [];
    modelCatalogError = '';
    if (result.model) state.settings.model = result.model;
    const count = modelOptions().length;
    const sync = result.sync ?? {};
    if (sync.mock) {
      status.textContent = `已刷新 · ${count} 个模型`;
    } else if (!sync.sourceFound) {
      status.textContent = `未找到 DSH Desktop 模型配置 · ${count} 个模型`;
    } else if (sync.changed) {
      const names = Array.isArray(sync.providers) ? sync.providers : [];
      status.textContent = `已同步 DSH 模型 · ${count} 个模型`;
      notify(names.length > 0 ? `已从 DSH 同步模型提供商：${names.join('、')}` : '已同步 DSH 模型配置', { tone: 'ok' });
    } else if ((sync.modelEntries ?? 0) === 0) {
      status.textContent = `DSH Desktop 未配置模型提供商 · ${count} 个模型`;
    } else {
      status.textContent = `已是最新 · ${count} 个模型`;
    }
  } catch (error) {
    modelCatalogError = error.message;
    status.textContent = `刷新失败：${error.message}`;
    notify(`刷新模型失败：${error.message}`, { tone: 'fail' });
  } finally {
    modelRefreshing = false;
    button.disabled = false;
    button.textContent = original;
    syncModelTrigger();
    modelDropdown?.refresh();
  }
}

async function chooseModel(value, effort) {
  const [provider, id] = value.split('/');
  const next = {
    provider,
    id,
    ...(typeof effort === 'string' && effort !== '' ? { reasoningEffort: effort } : {}),
  };
  const previous = state.settings.model;
  const unchanged = previous
    && previous.provider === next.provider
    && previous.id === next.id
    && (previous.reasoningEffort ?? null) === (next.reasoningEffort ?? null);
  if (unchanged) return;
  state.settings.model = next;
  syncModelTrigger();
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ model: next }) });
  } catch (error) {
    state.settings.model = previous;
    syncModelTrigger();
    notify(`切换模型失败：${error.message}`, { tone: 'fail' });
  }
}

function activatePane(name) {
  for (const item of document.querySelectorAll('.settings-sidebar .nav-item')) {
    item.classList.toggle('is-active', item.dataset.pane === name);
  }
  for (const pane of document.querySelectorAll('.settings-content .pane')) {
    pane.hidden = pane.dataset.pane !== name;
  }
  if (name === 'about') void refreshUpdateState();
}

function applyTheme(theme) {
  state.settings.theme = theme;
  $('app').dataset.theme = theme;
  $('settings-modal').dataset.theme = theme;
  for (const button of document.querySelectorAll('#theme-seg .seg-item')) {
    button.setAttribute('aria-checked', String(button.dataset.theme === theme));
  }
  // 流式输出中途重建 stream 会丢控制器，等这一轮结束再换。
  if (activeTurn) {
    pendingTheme = theme;
    notify('本轮结束后切换主题');
  } else {
    resetStreamForTheme(theme);
  }
}

/** 打开设置：弹框淡入，焦点落到当前页签上。 */
function openSettings(pane = 'general') {
  const view = $('settings-modal');
  clearTimeout(settingsTimer);
  view.classList.remove('is-entering', 'is-leaving');
  view.hidden = false;
  void view.offsetWidth; // 每次打开都重新播一遍入场
  view.classList.add('is-entering');
  view.dataset.theme = state.settings.theme;
  activatePane(pane);
  renderAvatarPicker();
  void loadModelCatalog();
  document.querySelector('.settings-sidebar .nav-item.is-active')?.focus();
}

/** 关闭设置：淡出后再真正隐藏，焦点还给入口。 */
function closeSettings() {
  const view = $('settings-modal');
  if (view.hidden) return;
  modelDropdown?.close();
  view.classList.remove('is-entering');
  view.classList.add('is-leaving');
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    view.hidden = true;
    view.classList.remove('is-leaving');
    // 用户已经把焦点放到别处（比如输入框）就不抢
    const active = document.activeElement;
    if (!active || active === document.body || view.contains(active)) $('open-settings').focus();
  }, 160);
}

function wireSettings() {
  $('open-settings').addEventListener('click', () => openSettings());
  $('close-settings').addEventListener('click', closeSettings);
  // 点遮罩空白处关闭；按下和松开都在遮罩上才算，在弹框里拖出来的不算
  const modal = $('settings-modal');
  let pressOnBackdrop = false;
  modal.addEventListener('pointerdown', (event) => {
    pressOnBackdrop = event.target === modal;
  });
  modal.addEventListener('pointerup', (event) => {
    if (pressOnBackdrop && event.target === modal) closeSettings();
    pressOnBackdrop = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('settings-modal').hidden) return;
    // 焦点不在触发器上时（点了菜单空白处），Esc 也要能关掉菜单
    if (modelDropdown?.isOpen()) modelDropdown.close();
    else closeSettings();
  });
  for (const nav of document.querySelectorAll('.settings-sidebar .nav-item')) {
    nav.addEventListener('click', () => {
      activatePane(nav.dataset.pane);
      nav.focus();
    });
  }
  for (const button of document.querySelectorAll('#theme-seg .seg-item')) {
    button.addEventListener('click', async () => {
      const theme = button.dataset.theme;
      applyTheme(theme);
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ theme }) });
    });
  }
  $('update-action').addEventListener('click', () => void handleUpdateAction());
  $('pet-mode').addEventListener('click', async () => {
    const button = $('pet-mode');
    const next = button.getAttribute('aria-checked') !== 'true';
    const previous = state.settings.petMode?.enabled !== false;
    button.setAttribute('aria-checked', String(next));
    button.disabled = true;
    try {
      const result = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ petMode: { enabled: next } }) });
      state.settings.petMode = result.settings?.petMode ?? { enabled: next };
      syncSettingsControls();
      notify(next ? '桌宠模式已开启：关闭工作台后进入桌宠' : '桌宠模式已关闭：关闭工作台将退出应用', { tone: next ? 'ok' : 'warn' });
    } catch (error) {
      state.settings.petMode = { enabled: previous };
      syncSettingsControls();
      notify(`切换桌宠模式失败：${error.message}`, { tone: 'fail' });
    } finally {
      button.disabled = false;
    }
  });
  for (const button of document.querySelectorAll('#permission-seg .seg-item')) {
    button.addEventListener('click', async () => {
      const permission = button.dataset.permission;
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ permission }) });
      state.settings.permission = permission;
      syncSettingsControls();
    });
  }
  modelDropdown = createDropdown({
    trigger: $('model-select'),
    container: $('settings-modal'),
    id: 'model-menu',
    label: '模型',
    options: modelOptions,
    value: currentModelValue,
    choose: (value, effort) => void chooseModel(value, effort),
  });
  $('check-connection').addEventListener('click', async () => {
    $('check-result').textContent = '检查中…';
    await loadModelCatalog();
    if (!modelCatalogError) $('check-result').textContent = `正常 · ${modelOptions().length} 个模型`;
  });
  $('refresh-models').addEventListener('click', () => void refreshModelConfig());
  $('workspace-change').addEventListener('click', async () => {
    if (!window.clawShell?.chooseDirectory) {
      notify('当前环境不支持选择目录', { tone: 'warn' });
      return;
    }
    const picked = await window.clawShell.chooseDirectory({
      title: '选择工作区目录',
      defaultPath: state.workspace || undefined,
    });
    if (!picked) return;
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ workspace: picked }) });
      state.workspace = picked;
      $('workspace-path').textContent = picked;
      // 已有会话和创建时的目录绑定，改工作区必须新开一个才真正生效。
      closeSettings();
      await newConversation();
      notify('工作区已切换，并在新目录开了对话');
    } catch (error) {
      notify(`切换工作区失败：${error.message}`, { tone: 'fail' });
    }
  });
  $('scan-orphan-uploads').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const status = $('orphan-uploads-status');
    button.disabled = true;
    try {
      const { count } = await api('/api/data/orphan-uploads');
      if (!count) {
        status.textContent = '没有可清理的未引用附件。';
        return;
      }
      status.textContent = `找到 ${count} 个未引用附件。`;
      if (!window.confirm(`永久删除这 ${count} 个未引用附件？`)) return;
      const removed = await api('/api/data/orphan-uploads', { method: 'POST' });
      status.textContent = `已清理 ${removed.count} 个未引用附件。`;
    } catch (error) {
      status.textContent = `附件检查或清理失败：${error.message}`;
    } finally {
      button.disabled = false;
    }
  });

  $('rerun-setup').addEventListener('click', async () => {
    if (!window.confirm('重新运行初始化配置？历史对话与记忆会保留。')) return;
    try {
      if (window.clawShell?.openSetup) {
        const result = await window.clawShell.openSetup();
        if (result && result.ok === false) throw new Error(result.error || '无法打开初始化窗口');
        return;
      }
      await api('/api/setup/reset', { method: 'POST' });
      closeSettings();
      location.reload();
    } catch (error) {
      notify(`无法重新初始化：${error.message}`, { tone: 'fail' });
    }
  });
}

function syncSettingsControls() {
  $('app').dataset.theme = state.settings.theme;
  $('settings-modal').dataset.theme = state.settings.theme;
  for (const button of document.querySelectorAll('#theme-seg .seg-item')) {
    button.setAttribute('aria-checked', String(button.dataset.theme === state.settings.theme));
  }
  for (const button of document.querySelectorAll('#permission-seg .seg-item')) {
    button.setAttribute('aria-checked', String(button.dataset.permission === state.settings.permission));
  }
  $('pet-mode').setAttribute('aria-checked', String(state.settings.petMode?.enabled !== false));
  $('workspace-path').textContent = state.workspace ?? '—';
  $('about-version').textContent = state.version ?? '—';
  $('about-runtime').textContent = state.mock ? 'mock runtime' : 'DeepSeek Harness';
  const dshRoot = state.runtime?.installRoot || state.settings?.dsh?.installRoot || '';
  const dshProfile = state.runtime?.profile || state.settings?.dsh?.profile || '';
  $('about-dsh-root').textContent = state.mock && !dshRoot ? 'mock runtime（未使用）' : (dshRoot || '—');
  $('about-dsh-root').title = dshRoot;
  $('about-dsh-profile').textContent = dshProfile || '—';
  $('about-data-dir').textContent = state.setup?.dataDir ?? '—';
  $('about-data-dir').title = state.setup?.dataDir ?? '';
  // 账号凭据归 DSH 管：能读到模型目录就是已登录，读不到就是没配好。
  $('account-status').textContent = state.mock ? '模拟运行时' : state.settings.model ? '已登录' : '未配置';
}

/* ---------------- 自动更新 ---------------- */

function renderUpdateState(next) {
  updateState = next ?? null;
  const row = $('update-row');
  const status = $('update-status');
  const action = $('update-action');
  if (!row || !status || !action) return;
  if (!window.clawShell?.getUpdateState) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const current = updateState;
  if (!current) {
    status.textContent = '更新模块不可用';
    status.title = '';
    action.textContent = '检查更新';
    action.disabled = true;
    return;
  }

  let text = '未检查';
  let label = '检查更新';
  let disabled = false;
  switch (current.status) {
    case 'disabled':
      text = current.packaged === false ? '开发模式不检查更新' : '更新已禁用';
      disabled = true;
      break;
    case 'idle':
      text = '未检查';
      break;
    case 'checking':
      text = '正在检查…';
      label = '检查中…';
      disabled = true;
      break;
    case 'available':
      text = current.version ? `发现新版本 v${current.version}` : '发现新版本';
      label = '下载中…';
      disabled = true;
      break;
    case 'downloading':
      text = current.percent == null ? '正在下载…' : `正在下载 ${current.percent}%`;
      label = '下载中…';
      disabled = true;
      break;
    case 'downloaded':
      text = current.version ? `v${current.version} 已就绪` : '更新已就绪';
      label = '重启安装';
      break;
    case 'not-available':
      text = '已是最新版本';
      label = '重新检查';
      break;
    case 'error':
      text = '检查更新失败';
      label = '重试';
      break;
    case 'installing':
      text = '正在重启安装…';
      label = '安装中…';
      disabled = true;
      break;
    default:
      break;
  }
  status.textContent = text;
  status.title = current.status === 'error' ? (current.error ?? '') : '';
  action.textContent = label;
  action.disabled = disabled;
}

async function refreshUpdateState() {
  if (!window.clawShell?.getUpdateState) {
    renderUpdateState(null);
    return null;
  }
  try {
    const next = await window.clawShell.getUpdateState();
    renderUpdateState(next);
    return next;
  } catch (error) {
    renderUpdateState({ status: 'error', error: error.message, packaged: true });
    return null;
  }
}

async function handleUpdateAction() {
  if (!window.clawShell?.checkForUpdates || !window.clawShell?.installUpdate) return;
  if (updateState?.status === 'downloaded') {
    const message = activeTurn
      ? '当前有一轮对话正在运行，重启安装会中断它。确定现在重启并安装更新吗？'
      : '现在重启应用并安装更新吗？';
    if (!window.confirm(message)) return;
    updateState = { ...updateState, status: 'installing', error: null };
    renderUpdateState(updateState);
    let result;
    try {
      result = await window.clawShell.installUpdate();
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (!result?.ok) {
      notify(`安装更新失败：${result?.error ?? '未知错误'}`, { tone: 'fail' });
      await refreshUpdateState();
    }
    return;
  }
  if (updateState?.status === 'checking' || updateState?.status === 'downloading' || updateState?.status === 'installing' || updateState?.status === 'available') return;

  updateState = { ...(updateState ?? {}), status: 'checking', error: null, version: null, percent: null };
  renderUpdateState(updateState);
  let result;
  try {
    result = await window.clawShell.checkForUpdates();
  } catch (error) {
    notify(`检查更新失败：${error.message}`, { tone: 'fail' });
    await refreshUpdateState();
    return;
  }
  const latest = await refreshUpdateState();
  const outcome = result ?? latest;
  if (!outcome) {
    notify('当前环境不支持自动更新', { tone: 'warn' });
  } else if (outcome.status === 'error') {
    notify(`检查更新失败：${outcome.error ?? '未知错误'}`, { tone: 'fail' });
  } else if (outcome.status === 'not-available') {
    notify('当前已是最新版本');
  }
}

/* ---------------- 输入框（contenteditable，文件标签可嵌在文字中） ---------------- */

const FILE_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/><path d="M14 3v5h5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/></svg>';
const X_ICON =
  '<svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d="m2.4 2.4 5.2 5.2M7.6 2.4 2.4 7.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/></svg>';

/** 已插入输入区（正文中间）的文件标签：id → {file,name,size} */
const fileChips = new Map();

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** FileReader → data URL → 逗号后面的 base64（服务端只收裸 base64）。 */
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

/** 输入区里的文件标签，按 DOM 顺序（就是它们在正文里的顺序）。 */
function inlineFiles() {
  return [...$('input').querySelectorAll('.composer-inline-file')]
    .map((node) => fileChips.get(node.dataset.fileId))
    .filter(Boolean);
}

function composerIsEmpty() {
  return $('input').textContent.trim() === '' && $('input').querySelector('.composer-inline-file') === null;
}

function syncSendState() {
  $('send').disabled = Boolean(timelineLoad && !timelineLoad.refresh) || (activeTurn
    ? stopping
    : composerIsEmpty() && pendingAttachments.length === 0);
}

/** 运行中：发送键换成「停止」，输入区只读（保留焦点，轮次结束后可以直接接着打字）。 */
function setRunning(running) {
  activeTurn = running;
  stopping = false;
  if (running) setAttachMenu(false);
  const input = $('input');
  input.contentEditable = running ? 'false' : 'true';
  input.setAttribute('data-placeholder', running ? '正在回复…' : '说点什么…');
  $('composer').dataset.running = String(running);
  $('composer').dataset.stopping = 'false';
  $('send').setAttribute('aria-label', running ? '停止' : '发送');
  syncSendState();
}

/** 随内容长高；最高 5 行，再往上内部滚动。 */
function autoGrow() {
  const input = $('input');
  const style = getComputedStyle(input);
  const lineHeight = parseFloat(style.lineHeight) || 20.8;
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  // +2px：避免第 5 行被行高取整裁掉半像素。
  const max = Math.ceil(lineHeight * 5 + padding) + 2;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, max)}px`;
  input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
}

function createFileChip(entry) {
  const chip = document.createElement('span');
  chip.className = 'composer-inline-file';
  chip.contentEditable = 'false';
  chip.dataset.fileId = entry.id;
  chip.innerHTML = `<span class="att-ico">${FILE_ICON}</span><span class="att-name"></span><span class="att-size"></span><button type="button" class="att-x" aria-label="移除"></button>`;
  chip.querySelector('.att-name').textContent = entry.name;
  chip.querySelector('.att-size').textContent = formatBytes(entry.size);
  const remove = chip.querySelector('.att-x');
  remove.innerHTML = X_ICON;
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    fileChips.delete(entry.id);
    chip.remove();
    syncSendState();
    autoGrow();
    $('input').focus();
  });
  return chip;
}

/** 插到光标处（没有光标就追加到末尾）；后面补一个空格，方便接着打字。 */
function insertInlineFile(entry) {
  const chip = createFileChip(entry);
  const input = $('input');
  input.focus();
  const selection = window.getSelection();
  const inInput = selection && selection.rangeCount > 0 && input.contains(selection.anchorNode);
  if (!inInput) {
    input.appendChild(chip);
    input.appendChild(document.createTextNode(' '));
    syncSendState();
    autoGrow();
    return;
  }
  const range = selection.getRangeAt(0);
  range.deleteContents();
  range.insertNode(chip);
  const space = document.createTextNode(' ');
  chip.after(space);
  range.setStartAfter(space);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  syncSendState();
  autoGrow();
}

function addFiles(fileList) {
  for (const file of fileList) {
    if (file.size > MAX_ATTACH_BYTES) {
      notify(`「${file.name}」超过 8MB，已跳过`, { tone: 'warn' });
      continue;
    }
    if (IMAGE_TYPES.has(file.type)) {
      pendingAttachments.push({
        id: `att-${++attachSeq}`,
        kind: 'image',
        name: file.name || '图片',
        size: file.size,
        file,
        url: URL.createObjectURL(file),
      });
      continue;
    }
    // 非图片文件：嵌进正文（光标位置），不是单独一行
    const id = `file-${++attachSeq}`;
    const entry = { id, file, name: file.name || '附件', size: file.size };
    fileChips.set(id, entry);
    insertInlineFile(entry);
  }
  renderAttachments();
  syncSendState();
  autoGrow();
}

function removeAttachment(id) {
  const item = pendingAttachments.find((entry) => entry.id === id);
  if (item?.url) URL.revokeObjectURL(item.url);
  pendingAttachments = pendingAttachments.filter((entry) => entry.id !== id);
  renderAttachments();
  syncSendState();
  autoGrow();
}

function clearAttachments() {
  for (const item of pendingAttachments) if (item.url) URL.revokeObjectURL(item.url);
  pendingAttachments = [];
  for (const chip of $('input').querySelectorAll('.composer-inline-file')) chip.remove();
  fileChips.clear();
  renderAttachments();
  syncSendState();
  autoGrow();
}

function renderAttachments() {
  const images = $('composer-atts');
  images.textContent = '';
  for (const item of pendingAttachments) {
    const chip = document.createElement('div');
    chip.className = 'att att--image';
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.name;
    chip.appendChild(img);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'att-x';
    remove.setAttribute('aria-label', `移除 ${item.name}`);
    remove.innerHTML = X_ICON;
    remove.addEventListener('click', () => removeAttachment(item.id));
    chip.appendChild(remove);
    images.appendChild(chip);
  }
  images.hidden = pendingAttachments.length === 0;
}

/** 抽取输入区内容：文本原样，文件标签变成位置标记 [[att:N]]（N 是文件在附件数组里的下标）。 */
function extractPrompt() {
  const files = inlineFiles();
  const indexById = new Map(files.map((entry, index) => [entry.id, index]));
  const walk = (node) => {
    let out = '';
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.textContent;
        continue;
      }
      if (child.nodeName === 'BR') {
        out += '\n';
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (child.classList.contains('composer-inline-file')) {
        const index = indexById.get(child.dataset.fileId);
        out += `[[att:${index ?? 0}]]`;
        continue;
      }
      out += walk(child);
    }
    return out;
  };
  // 标签前后可能有连续空格（插标签时补的空格 + 用户自己敲的），合并成一个
  return walk($('input'))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

/** 附件数组：文件按正文顺序在前，图片在后（token 下标就是文件下标）。 */
async function attachmentsPayload(files = inlineFiles(), images = pendingAttachments) {
  const items = [
    ...files.map((entry) => ({ kind: 'file', name: entry.name, file: entry.file })),
    ...images.map((item) => ({ kind: 'image', name: item.name, file: item.file })),
  ];
  return Promise.all(
    items.map(async (item) => ({
      kind: item.kind,
      name: item.name,
      mediaType: item.file.type,
      data: await readBase64(item.file),
    })),
  );
}

function setAttachMenu(open) {
  attachMenuOpen = open;
  $('attach-menu').hidden = !open;
  $('attach-btn').setAttribute('aria-expanded', String(open));
}

function wireAttach() {
  const button = $('attach-btn');
  const menu = $('attach-menu');
  button.addEventListener('click', () => {
    if (activeTurn) return;
    setAttachMenu(!attachMenuOpen);
  });
  for (const item of menu.querySelectorAll('[data-attach]')) {
    item.addEventListener('click', () => {
      setAttachMenu(false);
      $(item.dataset.attach === 'image' ? 'image-input' : 'file-input').click();
    });
  }
  $('image-input').addEventListener('change', (event) => {
    addFiles(event.target.files);
    event.target.value = '';
  });
  $('file-input').addEventListener('change', (event) => {
    addFiles(event.target.files);
    event.target.value = '';
  });
  document.addEventListener('pointerdown', (event) => {
    if (!attachMenuOpen) return;
    if (menu.contains(event.target) || button.contains(event.target)) return;
    setAttachMenu(false);
  });

  // 拖进来、或者直接粘贴截图
  const composer = $('composer');
  composer.addEventListener('dragover', (event) => {
    event.preventDefault();
    composer.dataset.drag = 'true';
  });
  composer.addEventListener('dragleave', () => delete composer.dataset.drag);
  composer.addEventListener('drop', (event) => {
    event.preventDefault();
    delete composer.dataset.drag;
    if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files);
  });
  $('input').addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length > 0) {
      event.preventDefault();
      addFiles(files);
      return;
    }
    // 粘贴纯文本：不要带 HTML 样式进来
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (text === '') return;
    event.preventDefault();
    document.execCommand('insertText', false, text);
  });
}

/* ---------------- 滚动：底部渐隐 + 回到底部 ---------------- */

function updateScrollAffordance() {
  const away = scrollerEl.scrollHeight - scrollerEl.scrollTop - scrollerEl.clientHeight > 140;
  $('stream-wrap').classList.toggle('is-scrolled', away);
  $('jump-bottom').hidden = !away;
}

/* ---------------- 右侧历史输入线 ---------------- */

/** 20 字截断；换行压成空格，避免悬停气泡变成多行。 */
function previewPrompt(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean === '') return '（附件）';
  return clean.length > 20 ? `${clean.slice(0, 20)}…` : clean;
}

function rebuildPromptRail() {
  const rail = $('prompt-rail');
  const users = timeline.recentPrompts;
  rail.textContent = '';
  rail.hidden = users.length === 0;
  for (const message of users) {
    const line = document.createElement('button');
    line.type = 'button';
    line.className = 'prompt-line';
    line.setAttribute('aria-label', `跳到：${previewPrompt(message.text)}`);
    const label = document.createElement('span');
    label.className = 'prompt-label';
    label.textContent = previewPrompt(message.text);
    line.appendChild(label);
    line.addEventListener('click', () => {
      if (!entryNodes.has(message.id)) loadOlderMessages(message.id);
      entryNodes.get(message.id)?.node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    rail.appendChild(line);
  }
}

/* ---------------- 首次启动引导 ---------------- */

function setupTone(id, text, tone = '') {
  const node = $(id);
  if (!node) return;
  const changed = node.textContent !== text;
  node.textContent = text;
  node.classList.remove('is-ok', 'is-warn', 'is-fail');
  if (tone) node.classList.add(`is-${tone}`);
  // 文案变了就重播一次淡入，状态切换时不至于生硬跳字。
  if (changed && text) {
    node.classList.remove('is-fresh');
    void node.offsetWidth;
    node.classList.add('is-fresh');
  }
}

function setupError(message = '') {
  const node = $('setup-error');
  if (!node) return;
  node.hidden = !message;
  node.textContent = message;
}

function setupModelRows(providers) {
  const rows = [];
  for (const provider of providers ?? []) {
    for (const entry of provider.models ?? []) {
      rows.push({
        provider: provider.provider,
        id: entry.id,
        label: entry.name ?? entry.id,
        group: provider.name ?? provider.provider,
      });
    }
  }
  return rows;
}

/** 下拉选项：第一项永远是「自动选择」，其余按 provider 分组。 */
function setupModelOptions() {
  return [
    { value: '', label: '自动选择（推荐）' },
    ...setupModels.map((row) => ({
      value: JSON.stringify({ provider: row.provider, id: row.id }),
      label: row.label,
      group: row.group,
    })),
  ];
}

function syncSetupModelTrigger(label) {
  const trigger = $('setup-model');
  const current = setupModelOptions().find((option) => option.value === setupModelValue);
  trigger.querySelector('.select-value').textContent = label ?? current?.label ?? '自动选择（推荐）';
  trigger.disabled = setupModels.length === 0;
  trigger.title = current?.group && current.group !== current.label ? `${current.group} · ${current.label}` : '';
}

/** 填入读到的模型；保留仍存在的旧选择，否则用已保存的默认模型。返回选中值。 */
function setupFillModelSelect(rows, current) {
  const previous = setupModelValue;
  setupModels = rows;
  const saved = current ? JSON.stringify({ provider: current.provider, id: current.id }) : '';
  const values = setupModelOptions().map((option) => option.value);
  setupModelValue = [previous, saved].find((value) => value && values.includes(value)) ?? '';
  syncSetupModelTrigger();
  return setupModelValue;
}

function setupResetModelSelect(label = '自动选择（推荐）') {
  setupModels = [];
  setupModelValue = '';
  setupDropdown?.close();
  syncSetupModelTrigger(label);
}

async function wireSetup(initialState) {
  const settings = initialState.settings ?? {};
  const setupInfo = initialState.setup ?? {};
  document.querySelector('.workspace').hidden = true;
  $('setup-screen').hidden = false;
  $('setup-workspace').value = settings.workspace ?? '';

  let theme = settings.theme === 'light' ? 'light' : 'dark';
  let permission = settings.permission === 'never' ? 'never' : 'ask';
  let detection = null;
  let probeSeq = 0;
  let setupBusy = false;
  let profileInstalling = false;
  let detectBusy = false;
  let probeBusy = false;
  let envReady = false;
  let envCanInstall = false;

  const paintSeg = (selector, key, value) => {
    for (const button of document.querySelectorAll(`${selector} .seg-item`)) {
      button.setAttribute('aria-checked', String(button.dataset[key] === value));
    }
  };
  const applyTheme = (next) => {
    if (next !== 'light' && next !== 'dark') return;
    theme = next;
    $('app').dataset.theme = theme;
    paintSeg('#setup-theme-seg', 'theme', theme);
  };
  const applyPermission = (next) => {
    if (next !== 'ask' && next !== 'never') return;
    permission = next;
    paintSeg('#setup-permission-seg', 'permission', permission);
  };
  applyTheme(theme);
  applyPermission(permission);

  const canBrowse = Boolean(window.clawShell?.chooseDirectory);
  $('setup-dsh-browse').hidden = !canBrowse;
  $('setup-workspace-browse').hidden = !canBrowse;

  const populateProfiles = (profiles) => {
    const datalist = $('setup-profile-list');
    datalist.replaceChildren();
    for (const profile of profiles ?? []) {
      const option = document.createElement('option');
      option.value = profile.name;
      option.label = profile.ready ? '已就绪' : '未就绪';
      datalist.appendChild(option);
    }
  };

  // 默认模型：和设置里的模型下拉用同一个组件（触发器 + 浮层菜单）。
  setupDropdown = createDropdown({
    trigger: $('setup-model'),
    container: $('setup-screen'),
    id: 'setup-model-menu',
    label: '默认模型',
    options: setupModelOptions,
    value: () => setupModelValue,
    choose: (value) => {
      setupModelValue = value;
      syncSetupModelTrigger();
    },
  });
  syncSetupModelTrigger();

  // 「手动设置」展开/收起：接管 <details> 的开关，用高度过渡代替瞬时跳变。
  // 展开态记在 data-open 上：收起时内容先收到 0 再真正关掉，箭头和底色立即响应。
  const setupDetails = $('setup-advanced');
  const setupDetailsBody = setupDetails?.querySelector('.setup-more-body');
  const detailsMotionOk = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    && !document.documentElement.classList.contains('still');
  let detailsTimer = 0;

  const settleDetails = (open) => {
    clearTimeout(detailsTimer);
    if (!setupDetails) return;
    if (setupDetailsBody) {
      setupDetailsBody.style.height = '';
      setupDetailsBody.style.overflow = '';
    }
    setupDetails.open = open;
    setupDetails.dataset.open = String(open);
  };

  const toggleDetails = (open = setupDetails?.dataset.open !== 'true') => {
    if (!setupDetails || !setupDetailsBody) return;
    if (!detailsMotionOk()) {
      settleDetails(open);
      return;
    }
    clearTimeout(detailsTimer);
    const from = open ? 0 : setupDetailsBody.getBoundingClientRect().height;
    if (open) setupDetails.open = true; // 先渲染出来才量得到内容高度
    setupDetails.dataset.open = String(open);
    setupDetailsBody.style.overflow = 'hidden';
    setupDetailsBody.style.height = `${from}px`;
    void setupDetailsBody.offsetHeight; // 让起始高度先落地，再开始过渡
    setupDetailsBody.style.height = `${open ? setupDetailsBody.scrollHeight : 0}px`;
    detailsTimer = setTimeout(() => settleDetails(open), 240);
  };

  const openManualSetup = () => {
    if (!setupDetails || setupDetails.dataset.open === 'true') return;
    toggleDetails(true);
  };

  const setEnvPill = (text, tone = 'idle') => {
    const node = $('setup-env-state');
    if (node) {
      node.textContent = text;
      node.dataset.tone = tone;
    }
    const card = $('setup-env-card');
    if (card) card.dataset.state = tone;
  };

  const syncEnvUi = () => {
    const installButton = $('setup-install-profile');
    const rootValue = $('setup-dsh-root')?.value.trim() ?? '';
    const profileName = $('setup-profile')?.value.trim() ?? '';
    const canTryInstall = envCanInstall && Boolean(rootValue && profileName && profileName.toLowerCase() !== 'desktop');
    if (installButton) {
      installButton.hidden = !canTryInstall && !profileInstalling;
      if (profileInstalling) {
        installButton.textContent = '正在配置…';
      } else {
        installButton.textContent = envReady ? '重新配置' : '一键配置运行环境';
        installButton.className = envReady ? 'btn btn--secondary btn--compact' : 'btn btn--primary btn--compact';
      }
    }
    const probeButton = $('setup-probe');
    if (probeButton) probeButton.hidden = !envReady;
    const completeButton = $('setup-complete');
    if (completeButton) {
      completeButton.disabled = setupBusy || profileInstalling || detectBusy || probeBusy || !envReady;
    }
    const footNote = $('setup-foot-note');
    if (footNote) {
      footNote.textContent = envReady ? '' : '完成运行环境配置后即可开始';
    }
  };

  const applyEnvState = ({ ready = false, canInstall = true, pill = '', pillTone = 'idle', tone = '', message = '', openAdvanced = false } = {}) => {
    envReady = Boolean(ready);
    envCanInstall = Boolean(canInstall);
    setEnvPill(pill, pillTone);
    setupTone('setup-probe-status', message, tone);
    if (openAdvanced) openManualSetup();
    syncEnvUi();
  };

  function setupProfileHint(payload, profileName) {
    const name = String(profileName ?? '').trim();
    const rootValue = $('setup-dsh-root')?.value.trim() ?? '';
    if (!rootValue) {
      applyEnvState({
        canInstall: false,
        pill: '未找到',
        pillTone: 'warn',
        tone: 'warn',
        message: '请手动选择安装位置',
        openAdvanced: true,
      });
      return;
    }
    if (!name) {
      applyEnvState({
        canInstall: false,
        pill: '待配置',
        pillTone: 'warn',
        tone: 'warn',
        message: '请填写配置名称',
        openAdvanced: true,
      });
      return;
    }
    if (name.toLowerCase() === 'desktop') {
      applyEnvState({
        canInstall: false,
        pill: '不可用',
        pillTone: 'warn',
        tone: 'warn',
        message: 'desktop 是保留名称，请更换',
        openAdvanced: true,
      });
      return;
    }
    const profile = (payload?.profiles ?? []).find((item) => item.name === name);
    if (!profile) {
      applyEnvState({
        pill: '待配置',
        pillTone: 'idle',
        tone: '',
        message: '尚未配置运行环境',
      });
      return;
    }
    if (!profile.ready) {
      if (profile.hasRuntime) {
        applyEnvState({
          pill: '需要修复',
          pillTone: 'warn',
          tone: 'warn',
          message: '运行环境需要修复',
        });
      } else {
        applyEnvState({
          canInstall: false,
          pill: '待修改',
          pillTone: 'warn',
          tone: 'warn',
          message: '该配置名称已存在，请更换',
          openAdvanced: true,
        });
      }
      return;
    }
    applyEnvState({
      ready: true,
      canInstall: true,
      pill: '已就绪',
      pillTone: 'ok',
      tone: 'ok',
      message: '运行环境已就绪',
    });
  }

  const invalidateProbe = () => {
    probeSeq += 1;
    setupResetModelSelect('自动选择（推荐）');
    $('setup-probe').disabled = false;
    $('setup-probe').textContent = '测试连接';
    setupTone('setup-model-status', '环境有变化，重新测试连接后可更新模型。');
  };

  const applyDetection = (payload, { initial = false, preserveSelection = false } = {}) => {
    detection = payload;
    populateProfiles(payload.profiles);
    if (!preserveSelection) {
      const root = payload.defaults?.installRoot ?? '';
      if (root) $('setup-dsh-root').value = root;
      else if (initial) $('setup-dsh-root').value = '';
      if (payload.defaults?.profile) $('setup-profile').value = payload.defaults.profile;
      if ((initial || !$('setup-workspace').value.trim()) && payload.defaults?.workspace) {
        $('setup-workspace').value = payload.defaults.workspace;
      }
    }
    const detected = payload.detected ?? [];
    const root = payload.defaults?.installRoot ?? detected[0]?.root ?? '';
    if (detected.length > 0) {
      const extra = detected.length > 1 ? `（另有 ${detected.length - 1} 处）` : '';
      setupTone('setup-detect-status', `已找到：${root}${extra}`, 'ok');
    } else if (root) {
      setupTone('setup-detect-status', `当前使用：${root}`, 'ok');
    } else {
      setupTone('setup-detect-status', '未找到 DeepSeek Harness', 'warn');
    }
    $('setup-detect-status').title = root;
    setupResetModelSelect('自动选择（推荐）');
    setupTone('setup-model-status', '连接后可选择具体模型。');
    setupProfileHint(payload, $('setup-profile').value.trim());
  };

  const detect = async ({ initial = false } = {}) => {
    if (profileInstalling || setupBusy || detectBusy || probeBusy) return;
    detectBusy = true;
    $('setup-detect').disabled = true;
    $('setup-install-profile').disabled = true;
    setEnvPill('检测中', 'idle');
    if (!initial) setupTone('setup-detect-status', '正在检测…');
    setupError('');
    syncEnvUi();
    try {
      const payload = await api('/api/setup/detect');
      applyDetection(payload, { initial });
    } catch (error) {
      envReady = false;
      envCanInstall = false;
      setEnvPill('检测失败', 'fail');
      setupTone('setup-detect-status', '未找到 DeepSeek Harness', 'warn');
      setupTone('setup-probe-status', '无法读取初始化配置，请稍后重试', 'fail');
      setupError(`无法读取初始化配置：${error.message}`);
      openManualSetup();
    } finally {
      detectBusy = false;
      $('setup-detect').disabled = false;
      $('setup-install-profile').disabled = false;
      syncEnvUi();
    }
  };

  const probe = async () => {
    if (profileInstalling || setupBusy || detectBusy || probeBusy) return;
    const installRoot = $('setup-dsh-root').value.trim();
    const profile = $('setup-profile').value.trim();
    if (!installRoot) {
      openManualSetup();
      $('setup-dsh-root').focus();
      setupTone('setup-probe-status', '请先选择安装位置', 'warn');
      return;
    }
    if (!profile) {
      openManualSetup();
      $('setup-profile').focus();
      setupTone('setup-probe-status', '请先填写配置名称', 'warn');
      return;
    }
    probeBusy = true;
    const seq = ++probeSeq;
    setupError('');
    $('setup-probe').disabled = true;
    $('setup-probe').textContent = '测试中…';
    $('setup-install-profile').disabled = true;
      setupTone('setup-probe-status', '正在测试连接…');
    $('setup-model').disabled = true;
    syncEnvUi();
    try {
      const result = await api('/api/setup/probe', {
        method: 'POST',
        body: JSON.stringify({ installRoot, profile }),
      });
      if (seq !== probeSeq) return;
      const rows = setupModelRows(result.providers);
      const selected = setupFillModelSelect(rows, settings.model);
      if (rows.length > 0) {
        setupTone('setup-probe-status', `连接成功，发现 ${rows.length} 个可用模型`, 'ok');
        setupTone('setup-model-status', selected ? '已读取模型，可修改默认值。' : '');
      } else {
        setupTone('setup-probe-status', '连接成功，但没有可用模型', 'warn');
        setupTone('setup-model-status', '将使用自动选择。', 'warn');
      }
    } catch (error) {
      if (seq !== probeSeq) return;
      setupResetModelSelect('自动选择（推荐）');
      setupTone('setup-model-status', '仍可使用自动选择。', 'warn');
      setupError(`连接失败：${error.message}`);
        setupTone('setup-probe-status', '连接失败，请重试', 'fail');
    } finally {
      probeBusy = false;
      $('setup-probe').disabled = false;
      $('setup-probe').textContent = '测试连接';
      $('setup-install-profile').disabled = false;
      syncEnvUi();
    }
  };

  const installProfile = async () => {
    if (profileInstalling || setupBusy || detectBusy || probeBusy) return;
    const installRoot = $('setup-dsh-root').value.trim();
    const profile = $('setup-profile').value.trim();
    if (!installRoot) {
      openManualSetup();
      $('setup-dsh-root').focus();
      setupTone('setup-probe-status', '请先选择安装位置', 'warn');
      return;
    }
    if (!profile) {
      openManualSetup();
      $('setup-profile').focus();
      setupTone('setup-probe-status', '请先填写配置名称', 'warn');
      return;
    }
    profileInstalling = true;
    setupError('');
    const button = $('setup-install-profile');
    button.disabled = true;
    $('setup-probe').disabled = true;
    $('setup-detect').disabled = true;
    $('setup-dsh-root').disabled = true;
    $('setup-profile').disabled = true;
    setEnvPill('配置中', 'idle');
    setupTone('setup-probe-status', '正在配置运行环境…');
    syncEnvUi();
    try {
      const result = await api('/api/setup/install-profile', {
        method: 'POST',
        body: JSON.stringify({ installRoot, profile }),
      });
      if (result.detection) applyDetection(result.detection, { preserveSelection: true });
      setEnvPill('已就绪', 'ok');
      setupTone('setup-probe-status', result.alreadyReady
        ? '运行环境已就绪'
        : '运行环境配置完成，可以开始使用了', 'ok');
    } catch (error) {
      setupProfileHint(detection, $('setup-profile').value.trim());
      setupTone('setup-probe-status', '配置失败，请重试或手动设置', 'fail');
      setupError(`配置运行环境失败：${error.message}`);
      openManualSetup();
    } finally {
      profileInstalling = false;
      button.disabled = false;
      $('setup-probe').disabled = false;
      $('setup-detect').disabled = false;
      $('setup-dsh-root').disabled = false;
      $('setup-profile').disabled = false;
      syncEnvUi();
    }
  };

  const complete = async () => {
    if (setupBusy || profileInstalling || detectBusy || probeBusy) return;
    const installRoot = $('setup-dsh-root').value.trim();
    const profile = $('setup-profile').value.trim();
    const workspace = $('setup-workspace').value.trim();
    if (!installRoot || !profile) {
      setupError('请先完成运行环境配置');
      openManualSetup();
      return;
    }
    if (!workspace) {
      setupError('请选择工作区文件夹');
      return;
    }
    const payload = {
      installRoot,
      profile,
      workspace,
      theme,
      permission,
    };
    if (setupModelValue) {
      try {
        payload.model = JSON.parse(setupModelValue);
      } catch {
        // 模型值来自本页选项；解析失败就交给服务端自动选择。
      }
    }
    setupBusy = true;
    setupError('');
    const button = $('setup-complete');
    button.disabled = true;
    $('setup-install-profile').disabled = true;
    $('setup-probe').disabled = true;
    button.textContent = '正在启动…';
    syncEnvUi();
    try {
      await api('/api/setup/complete', { method: 'POST', body: JSON.stringify(payload) });
      if (window.clawShell?.finishSetup) {
        const result = await window.clawShell.finishSetup();
        if (result && result.ok === false) throw new Error(result.error || '无法打开工作台');
        return;
      }
      location.reload();
    } catch (error) {
      setupBusy = false;
      button.textContent = '开始使用';
      $('setup-install-profile').disabled = false;
      $('setup-probe').disabled = false;
      setupError(`启动失败：${error.message}`);
      syncEnvUi();
    }
  };

  // 左侧步骤：点击平滑滚到对应区块；滚动面板时高亮跟着当前区块走。
  const stepButtons = [...document.querySelectorAll('[data-setup-step]')];
  const stepSections = stepButtons.map((button) => document.getElementById(`setup-step-${button.dataset.setupStep}`));
  const stepScroller = $('setup-scroll');
  const setActiveStep = (index) => {
    stepButtons.forEach((button, i) => button.classList.toggle('is-active', i === index));
  };
  let stepRaf = 0;
  let stepLocked = false;
  const syncActiveStep = () => {
    stepRaf = 0;
    if (stepLocked) return;
    const anchor = stepScroller.getBoundingClientRect().top + 40;
    let active = 0;
    stepSections.forEach((section, index) => {
      if (section && section.getBoundingClientRect().top <= anchor) active = index;
    });
    // 最后一段滚不到顶：滚到底就直接点亮最后一步。
    if (stepScroller.scrollTop > 0
      && stepScroller.scrollTop + stepScroller.clientHeight >= stepScroller.scrollHeight - 2) {
      active = stepSections.length - 1;
    }
    setActiveStep(active);
  };
  stepScroller?.addEventListener('scroll', () => {
    if (!stepRaf) stepRaf = requestAnimationFrame(syncActiveStep);
  }, { passive: true });
  stepButtons.forEach((button, index) => {
    button.addEventListener('click', () => {
      setActiveStep(index);
      const target = stepSections[index];
      if (!target) return;
      // 滚动动画期间不让滚动监听抢高亮，滚完再交还给监听。
      stepLocked = true;
      const unlock = () => {
        stepLocked = false;
        stepScroller?.removeEventListener('scrollend', unlock);
      };
      stepScroller?.addEventListener('scrollend', unlock, { once: true });
      setTimeout(unlock, 900);
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  for (const button of document.querySelectorAll('#setup-theme-seg .seg-item')) {
    button.addEventListener('click', () => applyTheme(button.dataset.theme));
  }
  for (const button of document.querySelectorAll('#setup-permission-seg .seg-item')) {
    button.addEventListener('click', () => applyPermission(button.dataset.permission));
  }
  $('setup-dsh-browse').addEventListener('click', async () => {
    const picked = await window.clawShell.chooseDirectory({
      title: '选择 DeepSeek Harness 文件夹',
      defaultPath: $('setup-dsh-root').value.trim() || undefined,
    });
    if (!picked) return;
    $('setup-dsh-root').value = picked;
    invalidateProbe();
    setupTone('setup-detect-status', '位置已修改，点击“重新检测”确认', '');
    setupProfileHint(detection, $('setup-profile').value.trim());
  });
  $('setup-workspace-browse').addEventListener('click', async () => {
    const picked = await window.clawShell.chooseDirectory({
      title: '选择工作区文件夹',
      defaultPath: $('setup-workspace').value.trim() || undefined,
    });
    if (picked) $('setup-workspace').value = picked;
  });
  $('setup-dsh-root').addEventListener('input', () => {
    invalidateProbe();
    setupTone('setup-detect-status', '位置已修改，点击“重新检测”确认');
    setupProfileHint(detection, $('setup-profile').value.trim());
  });
  $('setup-profile').addEventListener('input', () => {
    invalidateProbe();
    setupProfileHint(detection, $('setup-profile').value.trim());
  });
  $('setup-detect').addEventListener('click', () => void detect());
  $('setup-probe').addEventListener('click', () => void probe());
  $('setup-install-profile').addEventListener('click', () => void installProfile());
  $('setup-complete').addEventListener('click', () => void complete());
  setupDetails?.querySelector('summary')?.addEventListener('click', (event) => {
    event.preventDefault();
    toggleDetails();
  });

  await detect({ initial: true });
  if (setupInfo.startupError) setupError(`上次启动失败：${setupInfo.startupError}`);
}

/* ---------------- 启动 ---------------- */

async function boot() {
  if (new URLSearchParams(location.search).has('still')) document.documentElement.classList.add('still');
  state = await api('/api/state');
  if (state.setup?.required) {
    document.title = 'DSH Desktop Bot · 开始使用';
    $('app').dataset.theme = state.settings?.theme === 'light' ? 'light' : 'dark';
    wireShell();
    await wireSetup(state);
    return;
  }
  syncSettingsControls();
  mountAvatar();
  wireSettings();
  wireShell();
  ensureStream();
  syncEmpty();
  const first = sortConversations(state.conversations)[0];
  mainConversationId = first?.id ?? null;
  const noEvents = new URLSearchParams(location.search).has('noevents');
  if (!noEvents) connectEvents();
  if (first) await openConversation(first.id);
  if (noEvents) await refreshSubBots();
  $('avatar').addEventListener('click', () => {
    avatar?.poke('bounce');
    if (selectedBotId || timelineLoad?.botId) {
      void openConversation(mainConversationId).catch((error) => notify(error.message, { tone: 'fail' }));
    }
  });

  if (new URLSearchParams(location.search).has('settings')) {
    openSettings(new URLSearchParams(location.search).get('pane') ?? 'general');
  }

  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    if (selectedBotId || (timelineLoad && !timelineLoad.refresh)) return;
    if (activeTurn) {
      void stop();
      return;
    }
    const text = extractPrompt().trim();
    // 必须在清空输入区之前把附件快照下来：文件标签是 DOM 节点，
    // 清空之后 inlineFiles() 就拿不到了（曾经因此漏传文件、消息里露出 [[att:0]]）。
    const filesSnapshot = inlineFiles();
    const imagesSnapshot = pendingAttachments.slice();
    const hasAttachments = filesSnapshot.length > 0 || imagesSnapshot.length > 0;
    if (!text && !hasAttachments) return;
    $('input').textContent = '';
    autoGrow();
    setRunning(true);
    setAttachMenu(false);
    void (async () => {
      const attachments = hasAttachments ? await attachmentsPayload(filesSnapshot, imagesSnapshot) : null;
      lastSend = { text, attachments };
      await send(text, attachments);
      clearAttachments();
    })().catch((error) => {
      setRunning(false);
      notify(`发送失败：${error.message}`, { tone: 'fail' });
    });
  });
  $('input').addEventListener('input', () => {
    autoGrow();
    syncSendState();
  });
  $('input').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // 输入法选字时的回车是「上屏」，不是发送。
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!activeTurn) $('composer').requestSubmit();
  });
  window.addEventListener('resize', autoGrow);
  wireAttach();
  scrollerEl.addEventListener('scroll', updateScrollAffordance, { passive: true });
  loadOlderButton.addEventListener('click', () => loadOlderMessages());
  window.addEventListener('resize', updateScrollAffordance);
  $('jump-bottom').addEventListener('click', () => {
    scrollerEl.scrollTo({ top: scrollerEl.scrollHeight, behavior: 'smooth' });
  });
  autoGrow();
  updateScrollAffordance();
  syncSendState();
}

boot().catch((error) => {
  console.error(error);
  notify(`启动失败：${error.message}`, { tone: 'fail', duration: 0 });
  document.title = `启动失败：${error.message}`;
});
