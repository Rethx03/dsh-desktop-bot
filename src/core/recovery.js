/**
 * 运行时退出后的恢复判断。
 *
 * 只要这一轮还没真正建立会话（没有 session.bound），就说明失败发生在
 * 「进程握手 / 写入命令」阶段——重启 runtime 再发一次是安全的，不会重复执行工具。
 */
export function shouldRetryRuntimeExit(outcome) {
  if (!outcome || outcome.ok) return false;
  if (outcome.error?.code !== 'CLAW_RUNTIME_EXIT') return false;
  const events = Array.isArray(outcome.events) ? outcome.events : [];
  return !events.some((event) => event.kind === 'session.bound');
}
