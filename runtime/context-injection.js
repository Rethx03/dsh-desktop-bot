/**
 * Claw 上下文的运行时侧纯逻辑。
 *
 * Claw 在 execute 里下发 { identity, state, handoff, recall }；这里只做：
 *   - 规范化；
 *   - 按 sessionId 保存；
 *   - 拼出需要注入到下一轮的用户角色消息文本。
 *
 * 真正注册到 DSH systemPrompt 的代码在 index.js。
 */

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const context = {
    identity: clean(raw.identity),
    state: clean(raw.state),
    handoff: clean(raw.handoff),
    recall: clean(raw.recall),
    version: clean(raw.version),
  };
  if (!context.identity && !context.state && !context.handoff && !context.recall) return null;
  return context;
}

/** 下一轮开始前注入的 sourced 上下文消息：先交接摘要，再本轮召回。 */
export function composeInjectedContext(context) {
  if (!context) return '';
  return [context.handoff, context.recall].filter(Boolean).join('\n\n');
}

export function sessionIdOfAssembly(assembly) {
  return String(assembly?.session?.id ?? assembly?.agent?.session?.id ?? '');
}

export class ContextRegistry {
  #sessions = new Map();

  set(sessionId, raw) {
    if (!sessionId) return null;
    const context = normalizeContext(raw);
    if (!context) return null;
    this.#sessions.set(String(sessionId), context);
    return context;
  }

  get(sessionId) {
    if (!sessionId) return null;
    return this.#sessions.get(String(sessionId)) ?? null;
  }

  identityFor(assembly) {
    return this.get(sessionIdOfAssembly(assembly))?.identity ?? '';
  }

  stateFor(assembly) {
    return this.get(sessionIdOfAssembly(assembly))?.state ?? '';
  }

  injectedFor(sessionId) {
    return composeInjectedContext(this.get(sessionId));
  }

  delete(sessionId) {
    return this.#sessions.delete(String(sessionId));
  }
}
