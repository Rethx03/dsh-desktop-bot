import { createStream } from 'claw-messages';
import 'claw-messages/styles.css';
import { createMarkdownTextRenderer } from 'claw-messages/markdown';
import { mountBlobMark, AVATAR_PRESETS } from 'blobmark/vanilla';
import 'blobmark/style.css';
import { ChatModel } from '../../src/ui/chat-model.js';
import { retryPayload } from '../../src/ui/retry.js';
import { createTextRenderer } from '../../src/ui/text-renderer.js';

const $ = (id) => document.getElementById(id);
/** 用户消息气泡里的附件排版（图片一行、文件跟正文同行）；其余文本仍走默认 Markdown。 */
const textRenderer = createTextRenderer(createMarkdownTextRenderer());
const streamEl = $('stream');
const scrollerEl = $('scroller');
const entryNodes = new Map();
const convButtons = new Map();
const CHECK_ICON =
  '<svg class="menu-check" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 7.4 5.8 10 11 4.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let model = new ChatModel();
let avatar = null;
let stream = null;
let state = null;
let activeConversationId = null;
let activeTurn = false;
let stopping = false;
let pendingTheme = null;
let toastTimer = null;
let eventsDown = false;
let settingsTimer = null;
let modelCatalog = null; // null = 还没读过目录
let modelCatalogError = '';
let modelMenu = null;
let menuOpen = false;
let menuActive = -1;
let menuTimer = null;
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

function ensureStream(theme = state?.settings?.theme ?? 'dark') {
  if (stream) return stream;
  stream = createStream(streamEl, {
    theme,
    markdown: true,
    textRenderer,
    onAction(action) {
      if (action.type === 'ask.answer') {
        void api('/api/approvals', {
          method: 'POST',
          body: JSON.stringify({ approvalId: action.item.id, decision: action.value }),
        }).catch((error) => notify(`审批失败：${error.message}`, { tone: 'fail' }));
        return;
      }
      if (action.type === 'choice.pick') {
        void api('/api/questions', {
          method: 'POST',
          body: JSON.stringify({
            askId: action.item.id,
            answers: [{ id: action.item.questionId, selected: [action.value] }],
          }),
        }).catch((error) => notify(`提交选择失败：${error.message}`, { tone: 'fail' }));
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
    },
  });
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
  entryNodes.clear();
  streamEl.innerHTML = '';
  streamEl.removeAttribute('data-theme');
  const next = ensureStream(theme);
  next.render(model.messages);
  syncEmpty();
  rebuildPromptRail();
  stickToBottom(true);
}

function applyActions(actions) {
  const s = ensureStream();
  let userAppended = false;
  for (const action of actions) {
    if (action.op === 'append') {
      const message = action.message;
      if (message.kind === 'text' && message.role === 'bot') {
        // bot 回复：不用 beginText（它流式阶段只写纯文本、结束才渲染 markdown），
        // 而是维护 DOM 节点，边流边按节流重绘 markdown。
        const node = s.append(message);
        entryNodes.set(message.id, { node, streamingMarkdown: true, messageId: message.id, timer: null, dirty: null });
        continue;
      }
      if (message.kind === 'thinking') {
        const controller = s.beginThinking();
        if (message.text) controller.push(message.text);
        entryNodes.set(message.id, { controller });
        continue;
      }
      if (message.kind === 'text' && message.role === 'user') userAppended = true;
      const node = s.append(message);
      entryNodes.set(message.id, { node });
      continue;
    }
    if (action.op === 'push') {
      const entry = entryNodes.get(action.id);
      if (entry?.controller) {
        entry.controller.push(action.text);
        continue;
      }
      if (entry?.streamingMarkdown) {
        const message = model.messages.find((item) => item.id === action.id);
        if (message) scheduleMarkdownRedraw(entry, message);
      }
      continue;
    }
    if (action.op === 'finish') {
      const entry = entryNodes.get(action.id);
      if (entry?.controller) {
        entry.controller.finish();
        entry.controller = null;
        continue;
      }
      if (entry?.streamingMarkdown) {
        flushMarkdownRedraw(entry);
        entry.streamingMarkdown = false;
      }
      continue;
    }
    if (action.op === 'update') {
      const entry = entryNodes.get(action.id);
      const message = model.messages.find((item) => item.id === action.id);
      if (!entry || !message) continue;
      if (entry.node) entry.node = s.update(entry.node, message);
      continue;
    }
    if (action.op === 'remove') {
      const entry = entryNodes.get(action.id);
      if (entry?.node) s.remove(entry.node);
      entryNodes.delete(action.id);
      continue;
    }
  }
  if (actions.length > 0) {
    syncEmpty();
    stickToBottom();
    if (userAppended) rebuildPromptRail();
  }
}

/** 没有消息时给一句开场白，有消息就收起来。 */
function syncEmpty() {
  $('stream-empty').hidden = model.messages.length > 0;
}

/** 贴底跟随；用户主动往上翻时不打扰。 */
function stickToBottom(force = false) {
  const element = scrollerEl;
  const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
  if (!force && !nearBottom) return;
  requestAnimationFrame(() => {
    element.scrollTop = element.scrollHeight;
    updateScrollAffordance();
  });
}

/* 流式 Markdown：按节流重绘，别每个 token 都跑一遍 marked。 */
const MARKDOWN_REDRAW_MS = 70;

function scheduleMarkdownRedraw(entry, message) {
  entry.dirty = message;
  if (entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const target = entry.dirty;
    entry.dirty = null;
    if (!target || !stream) return;
    entry.node = stream.update(entry.node, target);
    stickToBottom();
  }, MARKDOWN_REDRAW_MS);
}

function flushMarkdownRedraw(entry) {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const target = entry.dirty ?? model.messages.find((item) => item.id === entry.messageId);
  entry.dirty = null;
  if (!target || !stream) return;
  entry.node = stream.update(entry.node, target);
  stickToBottom();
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
  if (kind === 'turn.ended') setTimeout(() => avatar?.setState('idle'), 1200);
}

/* ---------------- 窗口壳 ---------------- */

function wireShell() {
  const controls = $('window-controls');
  if (!window.clawShell) {
    controls.hidden = true;
    return;
  }
  controls.hidden = false;
  for (const button of controls.querySelectorAll('[data-win]')) {
    button.addEventListener('click', () => {
      const action = button.dataset.win;
      if (action === 'minimize') window.clawShell.minimize();
      if (action === 'maximize') window.clawShell.maximize();
      if (action === 'close') window.clawShell.close();
    });
  }
}

/* ---------------- 会话 ---------------- */

/** 就地刷新会话列表：按钮不重建，选中态才能平滑过渡，鼠标悬停也不闪。 */
async function refreshConversations() {
  const body = await api('/api/conversations');
  const list = $('conv-list');
  const conversations = sortConversations(body.conversations);
  const seen = new Set();
  conversations.forEach((conversation, index) => {
    let button = convButtons.get(conversation.id);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'conv';
      button.addEventListener('click', () => void openConversation(conversation.id));
      convButtons.set(conversation.id, button);
    }
    if (button.textContent !== conversation.title) button.textContent = conversation.title;
    button.title = `工作区：${conversation.cwd}`;
    button.classList.toggle('is-active', conversation.id === activeConversationId);
    seen.add(conversation.id);
    if (list.children[index] !== button) list.insertBefore(button, list.children[index] ?? null);
  });
  for (const [id, button] of convButtons) {
    if (seen.has(id)) continue;
    button.remove();
    convButtons.delete(id);
  }
  const hint = list.querySelector('.conv-empty');
  if (conversations.length > 0) hint?.remove();
  if (conversations.length === 0 && !hint) {
    const empty = document.createElement('p');
    empty.className = 'conv-empty';
    empty.textContent = '还没有对话';
    list.appendChild(empty);
  }
}

/** 切换会话时标题淡入。 */
function setTitle(text) {
  const title = $('topbar-title');
  if (title.textContent === text) return;
  title.textContent = text;
  title.classList.remove('is-swapping');
  void title.offsetWidth; // 强制重排，让动画重新播一遍
  title.classList.add('is-swapping');
}

/** 最近的会话在前；列表和默认打开都用这个顺序。 */
function sortConversations(conversations) {
  return [...conversations].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

async function openConversation(id) {
  activeConversationId = id;
  lastSend = null;
  const conversation = state.conversations.find((item) => item.id === id);
  setTitle(conversation?.title ?? '对话');
  const { events } = await api(`/api/conversations/${id}/events`);
  // 连点两个会话时，慢的那个响应不该盖掉后点的那个。
  if (activeConversationId !== id) return;
  model = new ChatModel();
  entryNodes.clear();
  ensureStream();
  stream.clear();
  for (const event of events) model.apply(event);
  stream.render(model.messages);
  syncEmpty();
  rebuildPromptRail();
  stickToBottom(true);
  updateScrollAffordance();
  // 回放里最后一轮还没收尾（刷新时正在跑）：恢复运行态。
  const started = events.findLastIndex((event) => event.kind === 'turn.started');
  const ended = events.findLastIndex((event) => event.kind === 'turn.ended');
  setRunning(started > ended);
  await refreshConversations();
}

async function newConversation() {
  const body = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: `对话 ${new Date().toLocaleTimeString()}` }),
  });
  state = await api('/api/state');
  activeConversationId = body.conversation.id;
  await openConversation(body.conversation.id);
  $('input').focus();
}

async function send(text, attachments = null) {
  if (!activeConversationId) await newConversation();
  stickToBottom(true);
  await api('/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: activeConversationId, text, ...(attachments?.length ? { attachments } : {}) }),
  });
}

/** 重试：把这一轮的用户消息原样再发一次。 */
function retryLastPrompt() {
  if (activeTurn) return;
  const payload = retryPayload({ lastSend, messages: model.messages });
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

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onopen = () => {
    if (!eventsDown) return;
    eventsDown = false;
    hideToast();
  };
  source.onmessage = (message) => {
    const event = JSON.parse(message.data);
    if (event.conversationId !== activeConversationId) return;
    if (event.kind === 'turn.started') setRunning(true);
    applyActions(model.apply(event));
    renderAvatarState(event.kind);
    if (event.kind === 'turn.ended') {
      setRunning(false);
      const afterText = event.afterTurn?.status === 'completed' ? String(event.afterTurn.output ?? '').trim() : '';
      if (event.ok && afterText && !/^无[\s。.!！]*$/.test(afterText)) {
        // 自发反馈是后台动作，不占消息卡：只在输入框上方短暂提示。
        notify(`小动作：${afterText}`, { duration: 5000 });
      }
      if (pendingTheme) {
        const theme = pendingTheme;
        pendingTheme = null;
        resetStreamForTheme(theme);
      }
    }
  };
  source.onerror = () => {
    if (eventsDown) return;
    eventsDown = true;
    notify('与本地服务的连接断开，重试中…', { tone: 'warn', duration: 0 });
  };
}

/* ---------------- 设置 ---------------- */

function mountAvatar(presetId) {
  if (avatar) avatar.destroy();
  $('avatar').innerHTML = '';
  avatar = mountBlobMark($('avatar'), { preset: presetId in AVATAR_PRESETS ? presetId : 'classic', size: 56 });
}

/** 预设网格只建一次，之后就地切换选中态：边框颜色能过渡，键盘焦点也不会丢。 */
function renderPresetGrid() {
  const grid = $('preset-grid');
  if (grid.childElementCount === 0) {
    for (const [id, preset] of Object.entries(AVATAR_PRESETS)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset';
      button.dataset.preset = id;
      button.textContent = preset.labelZh;
      button.title = preset.descriptionZh;
      button.addEventListener('click', () => void choosePreset(id));
      grid.appendChild(button);
    }
  }
  for (const button of grid.children) {
    button.classList.toggle('is-active', button.dataset.preset === state.settings.avatar?.preset);
  }
}

/** 先换形象再落库；落库失败就换回去，不让界面和设置分家。 */
async function choosePreset(id) {
  if (id === state.settings.avatar?.preset) return;
  const previous = state.settings.avatar?.preset ?? 'classic';
  state.settings.avatar = { preset: id };
  renderPresetGrid();
  mountAvatar(id);
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ avatar: { preset: id } }) });
  } catch (error) {
    state.settings.avatar = { preset: previous };
    renderPresetGrid();
    mountAvatar(previous);
    notify(`切换形象失败：${error.message}`, { tone: 'fail' });
  }
}

/* ---------------- 模型下拉 ---------------- */

function modelOptions() {
  const options = [];
  for (const provider of modelCatalog ?? []) {
    for (const entry of provider.models) {
      options.push({
        value: `${provider.provider}/${entry.id}`,
        label: entry.name ?? entry.id,
        group: provider.name ?? provider.provider,
      });
    }
  }
  return options;
}

function currentModelValue() {
  const current = state.settings.model;
  return current ? `${current.provider}/${current.id}` : '';
}

function syncModelTrigger() {
  const trigger = $('model-select');
  const options = modelOptions();
  const current = options.find((option) => option.value === currentModelValue());
  let text;
  if (modelCatalog === null) text = '加载中…';
  else if (options.length === 0) text = modelCatalogError ? '读取失败' : '暂无模型';
  else text = current?.label ?? '选择模型';
  trigger.querySelector('.select-value').textContent = text;
  trigger.disabled = options.length === 0;
  trigger.title = current ? `${current.group} · ${current.label}` : '';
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
  if (menuOpen) renderModelMenu();
}

function ensureModelMenu() {
  if (modelMenu) return modelMenu;
  modelMenu = document.createElement('div');
  modelMenu.className = 'menu';
  modelMenu.id = 'model-menu';
  modelMenu.setAttribute('role', 'listbox');
  modelMenu.setAttribute('aria-label', '模型');
  modelMenu.hidden = true;
  $('settings-modal').appendChild(modelMenu);
  return modelMenu;
}

function renderModelMenu() {
  const menu = ensureModelMenu();
  const options = modelOptions();
  menu.textContent = '';
  let group = null;
  options.forEach((option, index) => {
    if (option.group !== group) {
      group = option.group;
      const heading = document.createElement('div');
      heading.className = 'menu-group';
      heading.textContent = group;
      menu.appendChild(heading);
    }
    const item = document.createElement('div');
    item.className = 'menu-item';
    item.id = `model-option-${index}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(option.value === currentModelValue()));
    const text = document.createElement('span');
    text.className = 'menu-item-text';
    text.textContent = option.label;
    item.appendChild(text);
    item.insertAdjacentHTML('beforeend', CHECK_ICON);
    item.addEventListener('click', () => void chooseModel(option.value));
    item.addEventListener('mousemove', () => setMenuActive(index, false));
    menu.appendChild(item);
  });
}

function setMenuActive(index, scroll = true) {
  const items = modelMenu.querySelectorAll('.menu-item');
  if (items.length === 0) return;
  menuActive = (index + items.length) % items.length;
  items.forEach((item, i) => item.classList.toggle('is-active', i === menuActive));
  const active = items[menuActive];
  $('model-select').setAttribute('aria-activedescendant', active.id);
  if (scroll) active.scrollIntoView({ block: 'nearest' });
}

/** 贴着触发器放；下面放不下就翻到上面。 */
function positionModelMenu() {
  const menu = modelMenu;
  const rect = $('model-select').getBoundingClientRect();
  const gap = 6;
  const margin = 8;
  menu.style.minWidth = `${rect.width}px`;
  const height = menu.offsetHeight;
  const below = rect.bottom + gap;
  const fitsBelow = below + height <= window.innerHeight - margin;
  const fitsAbove = rect.top - gap - height >= margin;
  const flip = !fitsBelow && fitsAbove;
  menu.dataset.side = flip ? 'top' : 'bottom';
  menu.style.top = `${flip ? rect.top - gap - height : below}px`;
  const left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - margin);
  menu.style.left = `${Math.max(margin, left)}px`;
}

function openModelMenu() {
  const trigger = $('model-select');
  if (menuOpen || trigger.disabled) return;
  renderModelMenu();
  menuOpen = true;
  trigger.setAttribute('aria-expanded', 'true');
  modelMenu.hidden = false;
  positionModelMenu();
  // 先按收起态算一次样式，再切到展开态，这样才有过渡（不依赖 rAF）。
  void modelMenu.offsetWidth;
  modelMenu.setAttribute('data-open', 'true');
  const index = modelOptions().findIndex((option) => option.value === currentModelValue());
  setMenuActive(index < 0 ? 0 : index);
}

function closeModelMenu() {
  if (!menuOpen) return;
  menuOpen = false;
  const trigger = $('model-select');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.removeAttribute('aria-activedescendant');
  modelMenu.setAttribute('data-open', 'false');
  clearTimeout(menuTimer);
  menuTimer = setTimeout(() => {
    if (!menuOpen) modelMenu.hidden = true;
  }, 180);
}

async function chooseModel(value) {
  closeModelMenu();
  if (value === currentModelValue()) return;
  const previous = state.settings.model;
  const [provider, id] = value.split('/');
  state.settings.model = { provider, id };
  syncModelTrigger();
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ model: { provider, id } }) });
  } catch (error) {
    state.settings.model = previous;
    syncModelTrigger();
    notify(`切换模型失败：${error.message}`, { tone: 'fail' });
  }
}

function wireModelMenu() {
  const trigger = $('model-select');
  const menu = ensureModelMenu();
  // 点菜单里的空白处不抢焦点：键盘导航要一直挂在触发器上
  menu.addEventListener('mousedown', (event) => event.preventDefault());
  trigger.addEventListener('click', () => {
    // 键盘的 Enter / 空格在 keydown 里已经 preventDefault，不会再合成点击
    if (menuOpen) closeModelMenu();
    else openModelMenu();
  });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!menuOpen) openModelMenu();
      else setMenuActive(menuActive + (event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (!menuOpen) return;
      event.preventDefault();
      setMenuActive(event.key === 'Home' ? 0 : modelOptions().length - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!menuOpen) {
        openModelMenu();
        return;
      }
      const option = modelOptions()[menuActive];
      if (option) void chooseModel(option.value);
      return;
    }
    if (event.key === 'Escape') {
      if (!menuOpen) return;
      // 菜单开着时 Esc 只关菜单，不连带关掉设置
      event.preventDefault();
      event.stopPropagation();
      closeModelMenu();
      return;
    }
    if (event.key === 'Tab') closeModelMenu();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menuOpen) return;
    if (menu.contains(event.target) || trigger.contains(event.target)) return;
    closeModelMenu();
  });
  // 容器滚动或窗口变化时跟着触发器走，不让它悬在半空
  window.addEventListener('scroll', () => menuOpen && positionModelMenu(), true);
  window.addEventListener('resize', () => menuOpen && positionModelMenu());
}

function activatePane(name) {
  for (const item of document.querySelectorAll('.settings-sidebar .nav-item')) {
    item.classList.toggle('is-active', item.dataset.pane === name);
  }
  for (const pane of document.querySelectorAll('.settings-content .pane')) {
    pane.hidden = pane.dataset.pane !== name;
  }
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

/** 打开设置：整窗淡入，焦点落到当前页签上。 */
function openSettings(pane = 'general') {
  const view = $('settings-modal');
  clearTimeout(settingsTimer);
  view.classList.remove('is-entering', 'is-leaving');
  view.hidden = false;
  void view.offsetWidth; // 每次打开都重新播一遍入场
  view.classList.add('is-entering');
  view.dataset.theme = state.settings.theme;
  activatePane(pane);
  renderPresetGrid();
  void loadModelCatalog();
  document.querySelector('.settings-sidebar .nav-item.is-active')?.focus();
}

/** 关闭设置：淡出后再真正隐藏，焦点还给入口。 */
function closeSettings() {
  const view = $('settings-modal');
  if (view.hidden) return;
  closeModelMenu();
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
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('settings-modal').hidden) return;
    // 焦点不在触发器上时（点了菜单空白处），Esc 也要能关掉菜单
    if (menuOpen) closeModelMenu();
    else closeSettings();
  });
  for (const nav of document.querySelectorAll('.settings-sidebar .nav-item')) {
    nav.addEventListener('click', () => activatePane(nav.dataset.pane));
  }
  for (const button of document.querySelectorAll('#theme-seg .seg-item')) {
    button.addEventListener('click', async () => {
      const theme = button.dataset.theme;
      applyTheme(theme);
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ theme }) });
    });
  }
  $('self-feedback').addEventListener('click', async () => {
    const next = $('self-feedback').getAttribute('aria-checked') !== 'true';
    $('self-feedback').setAttribute('aria-checked', String(next));
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ selfFeedback: { enabled: next } }) });
  });
  for (const button of document.querySelectorAll('#permission-seg .seg-item')) {
    button.addEventListener('click', async () => {
      const permission = button.dataset.permission;
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ permission }) });
      state.settings.permission = permission;
      syncSettingsControls();
    });
  }
  wireModelMenu();
  $('check-connection').addEventListener('click', async () => {
    $('check-result').textContent = '检查中…';
    await loadModelCatalog();
    if (!modelCatalogError) $('check-result').textContent = `正常 · ${modelOptions().length} 个模型`;
  });
  $('workspace-change').addEventListener('click', async () => {
    if (!window.clawShell?.chooseDirectory) {
      notify('当前环境不支持选择目录', { tone: 'warn' });
      return;
    }
    const picked = await window.clawShell.chooseDirectory();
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
  $('self-feedback').setAttribute('aria-checked', String(state.settings.selfFeedback.enabled));
  $('workspace-path').textContent = state.workspace ?? '—';
  $('about-version').textContent = state.version ?? '—';
  $('about-runtime').textContent = state.mock ? 'mock runtime' : 'DeepSeek Harness';
  // 账号凭据归 DSH 管：能读到模型目录就是已登录，读不到就是没配好。
  $('account-status').textContent = state.mock ? '模拟运行时' : state.settings.model ? '已登录' : '未配置';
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
  $('send').disabled = activeTurn
    ? stopping
    : composerIsEmpty() && pendingAttachments.length === 0;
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
  const users = model.messages.filter((message) => message.kind === 'text' && message.role === 'user');
  rail.textContent = '';
  rail.hidden = users.length === 0;
  for (const message of users.slice(-20)) {
    const line = document.createElement('button');
    line.type = 'button';
    line.className = 'prompt-line';
    line.setAttribute('aria-label', `跳到：${previewPrompt(message.text)}`);
    const label = document.createElement('span');
    label.className = 'prompt-label';
    label.textContent = previewPrompt(message.text);
    line.appendChild(label);
    line.addEventListener('click', () => {
      // 主题重建后 entryNodes 会清空，按 DOM 顺序兜底。
      const nodes = streamEl.querySelectorAll('.cm-msg--user');
      const index = users.indexOf(message);
      nodes[index]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    rail.appendChild(line);
  }
}

/* ---------------- 启动 ---------------- */

async function boot() {
  if (new URLSearchParams(location.search).has('still')) document.documentElement.classList.add('still');
  state = await api('/api/state');
  syncSettingsControls();
  mountAvatar(state.settings.avatar?.preset ?? 'classic');
  wireSettings();
  wireShell();
  ensureStream();
  syncEmpty();
  await refreshConversations();
  const first = sortConversations(state.conversations)[0];
  if (first) await openConversation(first.id);
  if (!new URLSearchParams(location.search).has('noevents')) connectEvents();

  if (new URLSearchParams(location.search).has('settings')) {
    openSettings(new URLSearchParams(location.search).get('pane') ?? 'general');
  }

  $('new-chat').addEventListener('click', () => void newConversation());
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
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
