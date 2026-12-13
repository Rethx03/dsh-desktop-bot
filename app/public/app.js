import { createStream } from 'claw-messages';
import 'claw-messages/styles.css';
import { mountBlobMark, AVATAR_PRESETS } from 'blobmark/vanilla';
import 'blobmark/style.css';
import { ChatModel } from '../../src/ui/chat-model.js';

const $ = (id) => document.getElementById(id);
const streamEl = $('stream');
const entryNodes = new Map();

let model = new ChatModel();
let avatar = null;
let stream = null;
let state = null;
let activeConversationId = null;
let activeTurn = false;
let pendingTheme = null;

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

function setStatus(text) {
  $('status').textContent = text;
}

/* ---------------- 消息流 ---------------- */

function ensureStream(theme = state?.settings?.theme ?? 'dark') {
  if (stream) return stream;
  stream = createStream(streamEl, {
    theme,
    markdown: true,
    onAction(action) {
      if (action.type === 'ask.answer') {
        void api('/api/approvals', {
          method: 'POST',
          body: JSON.stringify({ approvalId: action.item.id, decision: action.value }),
        }).catch((error) => setStatus(`审批失败：${error.message}`));
        return;
      }
      if (action.type === 'choice.pick') {
        void api('/api/questions', {
          method: 'POST',
          body: JSON.stringify({
            askId: action.item.id,
            answers: [{ id: action.item.questionId, selected: [action.value] }],
          }),
        }).catch((error) => setStatus(`提交选择失败：${error.message}`));
        return;
      }
      if (action.type === 'action' && action.label === '新开会话') {
        void newConversation();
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
  stickToBottom(true);
}

function applyActions(actions) {
  const s = ensureStream();
  for (const action of actions) {
    if (action.op === 'append') {
      const message = action.message;
      if (message.kind === 'text' && message.role === 'bot') {
        const controller = s.beginText({ role: 'bot' });
        if (message.text) controller.push(message.text);
        entryNodes.set(message.id, { controller });
        continue;
      }
      if (message.kind === 'thinking') {
        const controller = s.beginThinking();
        if (message.text) controller.push(message.text);
        entryNodes.set(message.id, { controller });
        continue;
      }
      const node = s.append(message);
      entryNodes.set(message.id, { node });
      continue;
    }
    if (action.op === 'push') {
      entryNodes.get(action.id)?.controller?.push(action.text);
      continue;
    }
    if (action.op === 'finish') {
      const entry = entryNodes.get(action.id);
      if (entry?.controller) {
        entry.controller.finish();
        entry.controller = null;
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
  if (actions.length > 0) stickToBottom();
}

/** 贴底跟随；用户主动往上翻时不打扰。 */
function stickToBottom(force = false) {
  const element = streamEl;
  const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
  if (!force && !nearBottom) return;
  requestAnimationFrame(() => {
    element.scrollTop = element.scrollHeight;
  });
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

async function refreshConversations() {
  const body = await api('/api/conversations');
  const list = $('conv-list');
  list.innerHTML = '';
  const conversations = sortConversations(body.conversations);
  for (const conversation of conversations) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `conv${conversation.id === activeConversationId ? ' is-active' : ''}`;
    button.textContent = conversation.title;
    button.title = `工作区：${conversation.cwd}`;
    button.addEventListener('click', () => void openConversation(conversation.id));
    list.appendChild(button);
  }
  if (body.conversations.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'row-hint';
    empty.textContent = '还没有对话';
    list.appendChild(empty);
  }
}

/** 最近的会话在前；列表和默认打开都用这个顺序。 */
function sortConversations(conversations) {
  return [...conversations].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

async function openConversation(id) {
  activeConversationId = id;
  const conversation = state.conversations.find((item) => item.id === id);
  $('topbar-title').textContent = conversation?.title ?? '对话';
  const { events } = await api(`/api/conversations/${id}/events`);
  model = new ChatModel();
  entryNodes.clear();
  ensureStream();
  stream.clear();
  for (const event of events) model.apply(event);
  stream.render(model.messages);
  stickToBottom(true);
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

async function send(text) {
  if (!activeConversationId) await newConversation();
  setStatus('思考中…');
  stickToBottom(true);
  await api('/api/turn', {
    method: 'POST',
    body: JSON.stringify({ conversationId: activeConversationId, text }),
  });
}

/* ---------------- 事件流 ---------------- */

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onmessage = (message) => {
    const event = JSON.parse(message.data);
    if (event.conversationId !== activeConversationId) return;
    if (event.kind === 'turn.started') activeTurn = true;
    applyActions(model.apply(event));
    renderAvatarState(event.kind);
    if (event.kind === 'turn.started') setStatus('思考中…');
    if (event.kind === 'turn.ended') {
      activeTurn = false;
      const afterText = event.afterTurn?.status === 'completed' ? String(event.afterTurn.output ?? '').trim() : '';
      if (event.ok && afterText && !/^无[\s。.!！]*$/.test(afterText)) {
        // 自发反馈是后台动作，不占消息卡：只在状态栏短暂显示。
        setStatus(`小动作：${afterText}`);
        setTimeout(() => setStatus('就绪'), 5000);
      } else {
        setStatus(event.ok ? '就绪' : '出错');
      }
      if (pendingTheme) {
        const theme = pendingTheme;
        pendingTheme = null;
        resetStreamForTheme(theme);
      }
    }
  };
  source.onerror = () => setStatus('与本地服务的连接断开，重试中…');
}

/* ---------------- 设置 ---------------- */

function mountAvatar(presetId) {
  if (avatar) avatar.destroy();
  $('avatar').innerHTML = '';
  avatar = mountBlobMark($('avatar'), { preset: presetId in AVATAR_PRESETS ? presetId : 'classic', size: 56 });
}

function renderPresetGrid() {
  const grid = $('preset-grid');
  grid.innerHTML = '';
  for (const [id, preset] of Object.entries(AVATAR_PRESETS)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `preset${id === state.settings.avatar?.preset ? ' is-active' : ''}`;
    button.textContent = preset.labelZh;
    button.title = preset.descriptionZh;
    button.addEventListener('click', async () => {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ avatar: { preset: id } }) });
      state.settings.avatar = { preset: id };
      mountAvatar(id);
      renderPresetGrid();
    });
    grid.appendChild(button);
  }
}

async function renderModelSelect() {
  const { providers } = await api('/api/models');
  const select = $('model-select');
  select.innerHTML = '';
  for (const provider of providers) {
    const group = document.createElement('optgroup');
    group.label = provider.name ?? provider.provider;
    for (const entry of provider.models) {
      const option = document.createElement('option');
      option.value = `${provider.provider}/${entry.id}`;
      option.textContent = entry.name ?? entry.id;
      if (state.settings.model && state.settings.model.provider === provider.provider && state.settings.model.id === entry.id) {
        option.selected = true;
      }
      group.appendChild(option);
    }
    select.appendChild(group);
  }
  $('check-result').textContent = `${providers.reduce((sum, item) => sum + item.models.length, 0)} 个模型`;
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
    setStatus('本轮结束后切换主题');
  } else {
    resetStreamForTheme(theme);
  }
}

function wireSettings() {
  $('open-settings').addEventListener('click', () => {
    $('settings-modal').hidden = false;
    $('settings-modal').dataset.theme = state.settings.theme;
    activatePane('general');
    renderPresetGrid();
    void renderModelSelect();
  });
  $('close-settings').addEventListener('click', () => {
    $('settings-modal').hidden = true;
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
  $('model-select').addEventListener('change', async () => {
    const [provider, id] = $('model-select').value.split('/');
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ model: { provider, id } }) });
    state.settings.model = { provider, id };
  });
  $('check-connection').addEventListener('click', async () => {
    $('check-result').textContent = '检查中…';
    try {
      const { providers } = await api('/api/models');
      $('check-result').textContent = `正常 · ${providers.reduce((sum, item) => sum + item.models.length, 0)} 个模型`;
    } catch (error) {
      $('check-result').textContent = `失败：${error.message}`;
    }
  });
  $('workspace-change').addEventListener('click', async () => {
    if (!window.clawShell?.chooseDirectory) {
      setStatus('当前环境不支持选择目录');
      return;
    }
    const picked = await window.clawShell.chooseDirectory();
    if (!picked) return;
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ workspace: picked }) });
      state.workspace = picked;
      $('workspace-path').textContent = picked;
      // 已有会话和创建时的目录绑定，改工作区必须新开一个才真正生效。
      $('settings-modal').hidden = true;
      await newConversation();
      setStatus('工作区已切换，并在新目录开了对话');
    } catch (error) {
      setStatus(`切换工作区失败：${error.message}`);
    }
  });
  for (const button of document.querySelectorAll('[data-avatar-state]')) {
    button.addEventListener('click', () => avatar?.setState(button.dataset.avatarState));
  }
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
  $('account-status').textContent = state.mock
    ? '模拟运行时'
    : state.settings.model
      ? `由 Harness 管理 · ${state.settings.model.provider}`
      : '未配置';
}

/* ---------------- 输入框 ---------------- */

function syncSendState() {
  $('send').disabled = $('input').value.trim() === '';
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
  await refreshConversations();
  const first = sortConversations(state.conversations)[0];
  if (first) await openConversation(first.id);
  if (!new URLSearchParams(location.search).has('noevents')) connectEvents();

  if (new URLSearchParams(location.search).has('settings')) {
    $('settings-modal').hidden = false;
    renderPresetGrid();
    void renderModelSelect();
    const pane = new URLSearchParams(location.search).get('pane');
    activatePane(pane ?? 'general');
  }

  $('new-chat').addEventListener('click', () => void newConversation());
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('input').value.trim();
    if (!text) return;
    $('input').value = '';
    syncSendState();
    void send(text).catch((error) => setStatus(`发送失败：${error.message}`));
  });
  $('input').addEventListener('input', syncSendState);
  $('input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      $('composer').requestSubmit();
    }
  });
  syncSendState();
}

boot().catch((error) => {
  console.error(error);
  setStatus(`启动失败：${error.message}`);
  document.title = `启动失败：${error.message}`;
});
