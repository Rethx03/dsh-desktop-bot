import './pet-input.css';

const $ = (id) => document.getElementById(id);
const PET_CHANNEL = 'dsh-desktop-bot:pet';
const THEME_KEY = 'dsh-desktop-bot:theme';
const CLOSE_MS = 130;

const gateRoot = $('gate-root');
const gate = $('gate');
const form = gate;
const input = $('prompt');
const sendButton = $('send');
const statusEl = $('status');
const pendingChip = $('pending-chip');
const pendingLabel = $('pending-label');

let petState = { pendingCount: 0, pendingNames: [], busy: false };
let submitting = false;
let pendingRequest = null;
let ackTimer = null;
let helloRetry = null;
let stateHeard = false;
let channel = null;
let closing = false;
let closeTimer = 0;

function readCachedTheme() {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  gateRoot.dataset.theme = value;
  document.documentElement.dataset.theme = value;
  try {
    localStorage.setItem(THEME_KEY, value);
  } catch {
    // 缓存写不进去不影响使用，下次显示仍会重新拉设置。
  }
}

async function loadState() {
  try {
    const response = await fetch('/api/state', { headers: { 'content-type': 'application/json' } });
    if (!response.ok) return;
    const state = await response.json();
    applyTheme(state?.settings?.theme);
  } catch {
    // 读不到设置时用默认深色，不影响输入。
  }
}

function setStatus(text, tone = '') {
  statusEl.textContent = text ?? '';
  statusEl.dataset.tone = tone;
}

function render() {
  const busy = submitting || petState.busy;
  gate.dataset.busy = String(busy);
  input.disabled = submitting;
  sendButton.disabled = busy || input.value.trim() === '';
  input.placeholder = submitting
    ? '正在发送…'
    : petState.busy
      ? 'Bot 正在处理上一条消息…'
      : '告诉 Bot 要做什么…';

  if (petState.pendingCount > 0) {
    pendingChip.hidden = false;
    pendingLabel.textContent = `${petState.pendingCount} 个文件`;
  } else {
    pendingChip.hidden = true;
    pendingLabel.textContent = '';
  }
}

/** 入场：窗口是瞬时显示的，这里负责把观感补成一次短促的展开。 */
function openGate() {
  closing = false;
  clearTimeout(closeTimer);
  closeTimer = 0;
  gateRoot.classList.remove('is-leaving');
  if (gateRoot.classList.contains('is-open')) return;
  void gateRoot.offsetWidth;
  gateRoot.classList.add('is-open');
}

/** 退场：先播完动画再让主进程隐藏窗口。 */
function closeGate() {
  if (closing) return;
  closing = true;
  gateRoot.classList.remove('is-open');
  gateRoot.classList.add('is-leaving');
  closeTimer = setTimeout(() => {
    closeTimer = 0;
    window.clawPet?.hideInput();
  }, CLOSE_MS);
}

function sendHello() {
  if (!channel || stateHeard) return;
  channel.postMessage({ type: 'input:hello' });
}

function focusInput(select = false) {
  input.focus({ preventScroll: true });
  if (select) input.select();
}

function clearAckTimer() {
  clearTimeout(ackTimer);
  ackTimer = null;
}

function submitPrompt() {
  if (submitting || closing) return;
  const text = input.value.trim();
  if (!text) {
    setStatus('先告诉 Bot 要做什么', 'warn');
    focusInput();
    return;
  }
  if (petState.busy) {
    setStatus('Bot 正在处理上一条消息…', 'warn');
    return;
  }
  if (!channel) {
    setStatus('输入通道还没准备好，请稍后再试', 'fail');
    return;
  }

  submitting = true;
  pendingRequest = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  channel.postMessage({ type: 'pet:submit', requestId: pendingRequest, text });
  setStatus('正在交给 Bot…');
  render();
  clearAckTimer();
  ackTimer = setTimeout(() => {
    if (!pendingRequest) return;
    pendingRequest = null;
    submitting = false;
    setStatus('桌宠没有响应，请重试', 'fail');
    render();
    if (document.hasFocus()) focusInput();
  }, 10_000);
}

function handlePetState(message) {
  petState = {
    pendingCount: Number(message.pendingCount) || 0,
    pendingNames: Array.isArray(message.pendingNames) ? message.pendingNames.map(String) : [],
    busy: message.busy === true,
  };
  if (message.theme === 'light' || message.theme === 'dark') applyTheme(message.theme);
  stateHeard = true;
  clearInterval(helloRetry);
  helloRetry = null;
  render();
}

function handleSubmitResult(message) {
  if (!pendingRequest || message.requestId !== pendingRequest) return;
  pendingRequest = null;
  clearAckTimer();
  submitting = false;
  if (message.ok) {
    input.value = '';
    setStatus('');
    render();
    closeGate();
    return;
  }
  setStatus(message.error || '发送失败', 'fail');
  render();
  if (document.hasFocus()) focusInput();
}

function initChannel() {
  channel = new BroadcastChannel(PET_CHANNEL);
  channel.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'pet:state') handlePetState(message);
    else if (message.type === 'pet:submit-result') handleSubmitResult(message);
  });
  sendHello();
  helloRetry = setInterval(sendHello, 350);
  setTimeout(() => {
    if (!stateHeard) console.warn('[pet-input] desktop pet did not answer');
  }, 6000);
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  submitPrompt();
});

input.addEventListener('input', () => {
  if (statusEl.dataset.tone === 'warn' && input.value.trim() !== '') setStatus('');
  render();
});

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeGate();
});

window.addEventListener('focus', () => {
  if (!submitting && !closing) focusInput();
});

window.addEventListener('dragover', (event) => {
  if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) event.preventDefault();
});

window.addEventListener('drop', (event) => {
  event.preventDefault();
  setStatus('把文件拖到 Bot 身上，才会喂给它', 'warn');
});

window.clawPet?.onInputShown(() => {
  setStatus('');
  void loadState();
  openGate();
  focusInput(true);
  if (!stateHeard) sendHello();
});

window.clawPet?.onInputClosing?.(() => closeGate());

window.addEventListener('beforeunload', () => {
  clearAckTimer();
  clearTimeout(closeTimer);
  if (helloRetry) clearInterval(helloRetry);
  channel?.close();
});

applyTheme(readCachedTheme());
void loadState();
render();
initChannel();
focusInput();
