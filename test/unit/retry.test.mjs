import assert from 'node:assert/strict';
import test from 'node:test';
import { retryPayload } from '../../src/ui/retry.js';

test('有原始发送记录：原样重发 prompt + 附件', () => {
  const attachments = [{ kind: 'image', name: 'a.png', mediaType: 'image/png', data: 'AAAA' }];
  const payload = retryPayload({ lastSend: { text: '这个图片是什么？', attachments } });
  assert.equal(payload.text, '这个图片是什么？');
  assert.deepEqual(payload.attachments, attachments);
});

test('没有原始记录：退回最后一条用户消息，且不带附件', () => {
  const payload = retryPayload({
    lastSend: null,
    messages: [
      { kind: 'text', role: 'user', text: '第一条' },
      { kind: 'text', role: 'bot', text: '回复' },
      { kind: 'text', role: 'user', text: '第二条' },
    ],
  });
  assert.equal(payload.text, '第二条');
  assert.equal(payload.attachments, null);
});

test('空 payload：什么都不发', () => {
  assert.deepEqual(retryPayload({ lastSend: null, messages: [] }), { text: '', attachments: null });
  assert.deepEqual(retryPayload({ lastSend: { text: '', attachments: null } }), { text: '', attachments: null });
});
