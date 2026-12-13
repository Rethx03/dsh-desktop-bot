/**
 * 协议附件（base64）→ DSH 用户消息内容块。
 *
 * 这是 DSH 自己的内容块契约，不是 Claw 自造的：
 *   image → { type:'image', attachment: ImageAttachmentRef }
 *   file  → { type:'file',  attachment: FileAttachmentRef }
 * 抽成纯函数是为了不启 DSH 也能单测（注入 attachments 服务）。
 */

export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * 去掉 prompt 里的附件位置标记（`[[att:N]]`）。
 * 标记只用于 UI 把文件标签排在正文里的正确位置；发给模型的正文本不该看到它。
 */
export function stripAttachmentTokens(text) {
  return String(text ?? '')
    .replace(/\[\[att:\d+\]\]/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function attachmentError(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {{prompt?:string, attachments?:Array<{kind:string,name?:string,mediaType?:string,data?:string}>}} command
 * @param {{saveImage:Function, admitEncodedFile:Function}|undefined} service ctx.attachments
 * @returns {Promise<Array<object>>} 内容块
 */
export async function buildUserContent(command, service) {
  const content = [];
  if (command.prompt) content.push({ type: 'text', text: command.prompt });

  const attachments = Array.isArray(command.attachments) ? command.attachments : [];
  if (attachments.length === 0) return content;
  if (!service) {
    throw attachmentError('attachments service is unavailable in this profile', 'ATTACHMENTS_UNAVAILABLE');
  }

  for (const item of attachments) {
    if (item.kind === 'image') {
      if (!IMAGE_MEDIA_TYPES.has(item.mediaType)) {
        throw attachmentError(`unsupported image media type: ${String(item.mediaType)}`, 'CLAW_ATTACHMENT_MEDIA_TYPE');
      }
      const ref = await service.saveImage({
        data: new Uint8Array(Buffer.from(String(item.data ?? ''), 'base64')),
        mediaType: item.mediaType,
        ...(item.name ? { name: item.name } : {}),
      });
      content.push({ type: 'image', attachment: ref });
      continue;
    }
    if (item.kind === 'file') {
      const ref = await service.admitEncodedFile({
        data: String(item.data ?? ''),
        ...(item.name ? { name: item.name } : {}),
      });
      content.push({ type: 'file', attachment: ref });
      continue;
    }
    throw attachmentError(`unknown attachment kind: ${String(item.kind)}`, 'CLAW_ATTACHMENT_KIND');
  }
  return content;
}
