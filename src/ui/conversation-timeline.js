import { ChatModel } from './chat-model.js';

const PAGE_MESSAGES = 72;
const MAX_PROMPTS = 20;

/** View metadata follows the same incremental actions as the rendered conversation. */
export class ConversationTimeline {
  model = new ChatModel();
  turn = 0;
  running = false;
  endedTurns = new Set();
  recentPrompts = [];
  #turnByMessage = new Map();
  #pendingIds = new Set();
  #pendingByTurn = new Map();

  turnOf(id) {
    return this.#turnByMessage.get(id) ?? this.turn;
  }

  hasPending(turn) {
    return (this.#pendingByTurn.get(turn) ?? 0) > 0;
  }

  apply(event) {
    if (event.kind === 'turn.started') {
      this.turn += 1;
      this.running = true;
    }
    const actions = this.model.apply(event);
    for (const { op, id, message } of actions) {
      if (op === 'append') {
        this.#turnByMessage.set(message.id, this.turn);
        if (message.kind === 'text' && message.role === 'user') {
          this.recentPrompts.push(message);
          if (this.recentPrompts.length > MAX_PROMPTS) this.recentPrompts.shift();
        }
        this.#syncPending(message.id, message);
      } else if (op === 'update') {
        this.#syncPending(id, this.model.getMessage(id));
      } else if (op === 'remove') {
        this.#syncPending(id);
        this.#turnByMessage.delete(id);
      }
    }
    if (event.kind === 'turn.ended') {
      this.endedTurns.add(this.turn);
      this.running = false;
    }
    return actions;
  }

  #syncPending(id, message) {
    const pending = (message?.kind === 'ask' || message?.kind === 'question') && message.status === 'pending';
    const wasPending = this.#pendingIds.has(id);
    if (pending === wasPending) return;
    const turn = this.turnOf(id);
    if (pending) {
      this.#pendingIds.add(id);
      this.#pendingByTurn.set(turn, (this.#pendingByTurn.get(turn) ?? 0) + 1);
    } else {
      this.#pendingIds.delete(id);
      const count = this.#pendingByTurn.get(turn) - 1;
      if (count === 0) this.#pendingByTurn.delete(turn);
      else this.#pendingByTurn.set(turn, count);
    }
  }

  /** Keep each turn together so the process group and its messages have one position. */
  pageStart(end = this.model.messages.length, pageMessages = PAGE_MESSAGES) {
    const messages = this.model.messages;
    let start = Math.max(0, end - pageMessages);
    if (start > 0) {
      const turn = this.turnOf(messages[start].id);
      while (start > 0 && this.turnOf(messages[start - 1].id) === turn) start -= 1;
    }
    return start;
  }
}

/** Yield during large histories so a newer conversation selection can abort the replay. */
export async function replayConversation(events, pending, { signal } = {}) {
  const timeline = new ConversationTimeline();
  const persisted = new Set();
  let frameStart = performance.now();
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event.eventId) persisted.add(event.eventId);
    timeline.apply(event);
    if (i % 256 === 255 && performance.now() - frameStart > 8) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      frameStart = performance.now();
    }
  }
  signal?.throwIfAborted();
  for (const event of pending) {
    if (event.eventId && persisted.has(event.eventId)) continue;
    if (event.eventId) persisted.add(event.eventId);
    timeline.apply(event);
  }
  return timeline;
}
