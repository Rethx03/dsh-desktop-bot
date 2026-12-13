/**
 * 审批桥 —— 把 DSH 的 `approval/request` 瀑布转成 Claw 的帧与回复。
 *
 * 设计要点：
 *   - 不依赖 DSH：纯状态机，便于确定性测试；
 *   - 返回 DSH 的封闭词表：allowed-once / rejected / cancelled / unavailable；
 *   - allow_session 只在**本会话**内记住，不跨会话；
 *   - 超时、宿主断开一律 fail closed（rejected）。
 */
import { randomUUID } from 'node:crypto';

export const APPROVAL_OUTCOMES = Object.freeze({
  ALLOWED: 'allowed-once',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  UNAVAILABLE: 'unavailable',
});

export function createApprovalBridge({
  sendFrame,
  timeoutMs = 300_000,
  newId = () => `ap-${randomUUID()}`,
}) {
  const pending = new Map();
  const sessionAllowed = new Set();

  function decide({ requestId, sessionId, callId, tool, summary, signal }) {
    if (sessionId && sessionAllowed.has(sessionId)) return Promise.resolve(APPROVAL_OUTCOMES.ALLOWED);
    if (signal?.aborted) return Promise.resolve(APPROVAL_OUTCOMES.CANCELLED);

    const approvalId = newId();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(approvalId);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = () => finish(APPROVAL_OUTCOMES.CANCELLED);
      const timer = setTimeout(() => finish(APPROVAL_OUTCOMES.REJECTED), timeoutMs);
      timer.unref?.();
      signal?.addEventListener?.('abort', onAbort, { once: true });

      pending.set(approvalId, { finish, remember: () => sessionId && sessionAllowed.add(sessionId) });
      sendFrame({
        type: 'approval',
        request_id: requestId,
        approval_id: approvalId,
        ...(callId === undefined ? {} : { call_id: callId }),
        tool,
        summary,
        options: ['allow', 'allow_session', 'deny'],
      });
    });
  }

  function reply(approvalId, decision) {
    const entry = pending.get(approvalId);
    if (!entry) return false;
    if (decision === 'allow_session') entry.remember();
    entry.finish(decision === 'allow' || decision === 'allow_session'
      ? APPROVAL_OUTCOMES.ALLOWED
      : APPROVAL_OUTCOMES.REJECTED);
    return true;
  }

  return {
    decide,
    reply,
    isSessionAllowed: (sessionId) => sessionAllowed.has(sessionId),
    pendingCount: () => pending.size,
    /** 宿主断开/进程退出时，把所有等待中的审批收敛成 rejected。 */
    rejectAll: () => {
      for (const entry of [...pending.values()]) entry.finish(APPROVAL_OUTCOMES.REJECTED);
    },
  };
}
