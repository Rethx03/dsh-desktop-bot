import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUserContent, stripAttachmentTokens } from '../../runtime/user-content.js';

function fakeService() {
  const calls = [];
  return {
    calls,
    async saveImage(input) {
      calls.push({ method: 'saveImage', input });
      return { attachmentId: 'img-1', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 };
    },
    async admitEncodedFile(input) {
      calls.push({ method: 'admitEncodedFile', input });
      return { attachmentId: 'file-1', name: input.name, bytes: 3 };
    },
  };
}

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');

test('纯文本：只有一个 text 块，不碰 attachments 服务', async () => {
  const service = fakeService();
  const content = await buildUserContent({ prompt: '你好' }, service);
  assert.deepEqual(content, [{ type: 'text', text: '你好' }]);
  assert.equal(service.calls.length, 0);
});

test('图片：base64 解码后交给 saveImage，产出 image 内容块', async () => {
  const service = fakeService();
  const content = await buildUserContent(
    {
      prompt: '看图',
      attachments: [{ kind: 'image', name: 'a.png', mediaType: 'image/png', data: PNG_BASE64 }],
    },
    service,
  );
  assert.equal(content.length, 2);
  assert.deepEqual(content[0], { type: 'text', text: '看图' });
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].attachment.attachmentId, 'img-1');
  const call = service.calls[0];
  assert.equal(call.method, 'saveImage');
  assert.deepEqual([...call.input.data], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(call.input.mediaType, 'image/png');
  assert.equal(call.input.name, 'a.png');
});

test('文件：原始 base64 交给 admitEncodedFile，产出 file 内容块', async () => {
  const service = fakeService();
  const content = await buildUserContent(
    { prompt: '读一下', attachments: [{ kind: 'file', name: 'notes.md', data: Buffer.from('hi').toString('base64') }] },
    service,
  );
  assert.equal(content[1].type, 'file');
  assert.equal(content[1].attachment.attachmentId, 'file-1');
  assert.equal(service.calls[0].method, 'admitEncodedFile');
  assert.equal(service.calls[0].input.name, 'notes.md');
});

test('缺服务 / 未知类型 / 不支持的图片格式都要明确报错', async () => {
  await assert.rejects(
    buildUserContent({ prompt: 'x', attachments: [{ kind: 'image', mediaType: 'image/png', data: PNG_BASE64 }] }, undefined),
    (error) => error.code === 'ATTACHMENTS_UNAVAILABLE',
  );
  const service = fakeService();
  await assert.rejects(
    buildUserContent({ prompt: 'x', attachments: [{ kind: 'video', data: 'AA' }] }, service),
    (error) => error.code === 'CLAW_ATTACHMENT_KIND',
  );
  await assert.rejects(
    buildUserContent({ prompt: 'x', attachments: [{ kind: 'image', mediaType: 'image/tiff', data: PNG_BASE64 }] }, service),
    (error) => error.code === 'CLAW_ATTACHMENT_MEDIA_TYPE',
  );
});

test('发给模型前剥掉 [[att:N]] 位置标记', () => {
  assert.equal(stripAttachmentTokens('文件[[att:0]]明白了吗'), '文件 明白了吗');
  assert.equal(stripAttachmentTokens('[[att:0]] [[att:1]]'), '');
  assert.equal(stripAttachmentTokens('没有标记'), '没有标记');
});
