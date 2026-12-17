/**
 * 事件投影 → 会话视图。
 *
 * Claw 落盘的是事件流；UI 重开时需要一个稳定的、按轮次组织的结构。
 * 这个模块是纯函数：同一份事件永远得到同一份视图，便于测试与回放。
 */

/**
 * @param {Array<object>} events store.readEvents() 的结果（按时间顺序）
 * @returns {{turns: Array<object>}}
 */
export function buildTranscript(events) {
  const turns = [];
  let current = null;

  for (const event of events) {
    switch (event.kind) {
      case 'turn.started':
        current = {
          turnId: event.turnId,
          prompt: event.prompt ?? '',
          sessionId: event.sessionId ?? null,
          startedAt: event.at ?? null,
          endedAt: null,
          status: 'running',
          assistantText: '',
          tools: [],
          usage: null,
          error: null,
        };
        turns.push(current);
        break;
      case 'assistant.delta':
        if (current && event.afterTurn !== true) current.assistantText += event.text ?? '';
        break;
      case 'tool.started':
        if (current) {
          current.tools.push({
            callId: event.callId ?? null,
            tool: event.tool ?? 'tool',
            input: event.input ?? null,
            status: 'running',
            output: null,
          });
        }
        break;
      case 'tool.finished':
        if (current) {
          const tool = current.tools.find((item) => item.callId === event.callId);
          if (tool) {
            tool.status = event.isError ? 'error' : 'ok';
            tool.output = event.output ?? '';
          }
        }
        break;
      case 'usage.reported':
        if (current) current.usage = event.usage ?? null;
        break;
      case 'turn.ended':
        if (current) {
          if (typeof event.text === 'string' && event.text !== '') current.assistantText = event.text;
          current.status = event.status ?? 'failed';
          current.error = event.error ?? null;
          current.endedAt = event.at ?? null;
          current = null;
        }
        break;
      case 'session.lost':
        if (current) current.status = 'lost';
        break;
      default:
        break;
    }
  }
  return { turns };
}

/** 只取最近 N 轮，UI 首屏用。 */
export function recentTurns(transcript, limit = 20) {
  return { turns: transcript.turns.slice(-limit) };
}

/** 汇总一个会话的用量。 */
export function totalUsage(transcript) {
  return transcript.turns.reduce(
    (sum, turn) => ({
      inputTokens: sum.inputTokens + (turn.usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (turn.usage?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}
