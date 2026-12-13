/**
 * 轮次总结：把一轮的事件折叠成 claw-messages 的 summary 卡片。
 * 纯函数，便于单测。
 */

/**
 * @param {{turnId:string, conversationId:string, events:Array<object>, startedAt:number, endedAt:number}} input
 * @returns {{kind:'turn.summary', turnId:string, conversationId:string, title:string, stats:string[], files:Array<{path:string,delta:string}>}}
 */
export function buildTurnSummary({ turnId, conversationId, events, startedAt, endedAt }) {
  const tools = events.filter((event) => event.kind === 'tool.started').length;
  const usage = [...events].reverse().find((event) => event.kind === 'usage.reported')?.usage ?? null;
  const artifacts = events.filter((event) => event.kind === 'artifact.created');

  const seen = new Set();
  const files = [];
  for (const artifact of artifacts) {
    if (!artifact.path || seen.has(artifact.path)) continue;
    seen.add(artifact.path);
    files.push({ path: artifact.path, delta: artifact.action === 'edit' ? '编辑' : '写入' });
  }

  const seconds = Math.max(0.1, (endedAt - startedAt) / 1000);
  const stats = [`耗时 ${seconds.toFixed(1)}s`];
  if (tools > 0) stats.push(`工具 ${tools} 次`);
  if (usage) stats.push(`token ${usage.inputTokens}/${usage.outputTokens}`);

  return {
    kind: 'turn.summary',
    turnId,
    conversationId,
    title: '本轮总结',
    stats,
    files,
  };
}
