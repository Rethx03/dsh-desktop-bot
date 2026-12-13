/**
 * 「重试」要重发的是**原始请求**（prompt + 附件），不是消息区渲染出来的文本。
 *
 * 消息区文本可能包含「附件：xxx」这类显示用后缀；拿它当 prompt 重发，
 * 模型会看到一段伪文本、却拿不到附件本身。
 */

/**
 * @param {{ lastSend?: {text?:string, attachments?:Array<object>|null} | null,
 *           messages?: Array<{kind:string, role?:string, text?:string}> }} input
 * @returns {{ text: string, attachments: Array<object> | null }}
 */
export function retryPayload({ lastSend = null, messages = [] } = {}) {
  if (lastSend && (lastSend.text || (lastSend.attachments?.length ?? 0) > 0)) {
    return { text: lastSend.text ?? '', attachments: lastSend.attachments ?? null };
  }
  const lastUser = [...messages].reverse().find((message) => message.kind === 'text' && message.role === 'user');
  return { text: lastUser?.text ?? '', attachments: null };
}
