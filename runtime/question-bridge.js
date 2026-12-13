/**
 * 问答桥：把 DSH 的 `user-questions/request` 瀑布转成 question 帧。
 *
 * 与审批桥同构，但应答是「答案批次」而不是单一决策；没有答案时返回 null，
 * 由调用方决定回退（runtime 会交给下一个 answerer → NO_PROVIDER）。
 */
import { randomUUID } from 'node:crypto';

export function createQuestionBridge({ sendFrame, timeoutMs = 300_000, newId = () => `q-${randomUUID()}` }) {
  const pending = new Map();

  function decide({ requestId, questions, signal }) {
    if (signal?.aborted) return Promise.resolve(null);
    const askId = newId();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(askId);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      signal?.addEventListener?.('abort', onAbort, { once: true });

      pending.set(askId, { finish });
      sendFrame({
        type: 'question',
        request_id: requestId,
        ask_id: askId,
        questions: questions.map((question) => ({
          id: question.id,
          question: question.question ?? question.text ?? '',
          ...(question.detail === undefined ? {} : { detail: question.detail }),
          ...(question.header === undefined ? {} : { header: question.header }),
          ...(question.options === undefined
            ? {}
            : {
                options: question.options.map((option) =>
                  typeof option === 'string' ? { label: option } : { label: option.label, ...(option.description ? { description: option.description } : {}) },
                ),
              }),
          ...(question.multiSelect === true || question.multi_select === true ? { multi_select: true } : {}),
        })),
      });
    });
  }

  function reply(askId, answers) {
    const entry = pending.get(askId);
    if (!entry) return false;
    entry.finish(Array.isArray(answers) && answers.length > 0 ? answers : null);
    return true;
  }

  return {
    decide,
    reply,
    pendingCount: () => pending.size,
    rejectAll: () => {
      for (const entry of [...pending.values()]) entry.finish(null);
    },
  };
}
