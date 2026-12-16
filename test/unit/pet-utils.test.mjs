import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PET_ANSWER_MAX,
  clipPetAnswer,
  computePetGaze,
  extensionOf,
  formatPetFileSize,
  latestTurnEvents,
  petFileKind,
  pickPetFiles,
  selectPetDisplay,
} from '../../src/ui/pet-utils.js';

test('最新一轮事件：按最后一个 turn.started 截取，并判断是否仍在运行', () => {
  const events = [
    { kind: 'turn.started', turnId: 'old' },
    { kind: 'assistant.delta', text: '旧回复' },
    { kind: 'turn.ended', turnId: 'old', status: 'completed' },
    { kind: 'turn.started', turnId: 'new' },
    { kind: 'tool.started', callId: 'c1', tool: 'read' },
  ];
  const latest = latestTurnEvents(events);
  assert.equal(latest.started, true);
  assert.equal(latest.running, true);
  assert.equal(latest.events.length, 2);
  assert.equal(latest.events[0].turnId, 'new');

  const closed = latestTurnEvents([
    ...latest.events,
    { kind: 'turn.ended', turnId: 'new', status: 'completed' },
  ]);
  assert.equal(closed.running, false);
  assert.equal(latestTurnEvents([]).started, false);
  assert.deepEqual(latestTurnEvents(null).events, []);
});

test('桌宠汇总回答：原文交给 Markdown 渲染，这里只兜长度', () => {
  assert.deepEqual(clipPetAnswer('已经完成，文件写好了。'), { text: '已经完成，文件写好了。', capped: false });
  assert.deepEqual(clipPetAnswer(''), { text: '', capped: false });
  // Markdown 原样保留，交给渲染器处理。
  const md = '## 完成\n\n- 写入 `notes.md`\n\n> 全部通过 ✅';
  assert.deepEqual(clipPetAnswer(md), { text: md, capped: false });

  const huge = '字'.repeat(PET_ANSWER_MAX + 120);
  const clipped = clipPetAnswer(huge);
  assert.equal(clipped.capped, true);
  assert.equal(Array.from(clipped.text).length, PET_ANSWER_MAX);
  assert.ok(clipped.text.endsWith('…'));
  assert.equal(clipPetAnswer('一二三四五六七八九十'.repeat(3), 8).text, '一二三四五六七…');

  // 代理对（emoji）按一个字符计算，不会被截成半个。
  const emoji = `${'😀'.repeat(30)}尾巴`;
  assert.deepEqual(clipPetAnswer(emoji), { text: emoji, capped: false });
  const cut = clipPetAnswer(emoji, 30);
  assert.equal(cut.capped, true);
  assert.equal(Array.from(cut.text).length, 30);
});

test('单组件展示：运行中只返回最新组件，没有组件时显示打字点', () => {
  const messages = [
    { id: 'a', kind: 'thinking', text: '想一下' },
    { id: 'b', kind: 'tool', action: '读取文件', status: 'ok' },
    { id: 'c', kind: 'plan', title: '计划', steps: ['一'] },
    { id: 'd', kind: 'text', role: 'bot', text: '中间文本不参与组件' },
  ];
  const picked = selectPetDisplay(messages, { busy: true });
  assert.equal(picked.component?.id, 'c');
  assert.equal(picked.answer, false);
  assert.equal(picked.typing, false);

  const empty = selectPetDisplay([], { busy: true });
  assert.equal(empty.component, null);
  assert.equal(empty.typing, true);
  assert.equal(empty.answer, false);
});

test('单组件展示：未处理的确认/提问优先，不被后续过程组件盖住', () => {
  const ask = { id: 'ask', kind: 'ask', status: 'pending', title: '需要确认' };
  const later = { id: 'later', kind: 'tool', action: '运行命令', status: 'run' };
  const picked = selectPetDisplay([ask, later], { busy: true });
  assert.equal(picked.component?.id, 'ask');

  const answered = selectPetDisplay([{ ...ask, status: 'allowed' }, later], { busy: true });
  assert.equal(answered.component?.id, 'later');
});

test('单组件展示：结束后只显示汇总回答，到期后不显示任何组件', () => {
  const messages = [{ id: 'n', kind: 'notice', title: '运行出错', detail: 'x' }];
  const finished = selectPetDisplay(messages, { busy: false, finalText: '已整理完。' });
  assert.equal(finished.component, null);
  assert.equal(finished.answer, true);
  assert.equal(finished.typing, false);

  const expired = selectPetDisplay(messages, { busy: false, finalText: '已整理完。', answerExpired: true });
  assert.equal(expired.component, null);
  assert.equal(expired.answer, false);
  assert.equal(expired.typing, false);

  const failure = selectPetDisplay(messages, { busy: false, finalText: '' });
  assert.equal(failure.component?.id, 'n');
  assert.equal(failure.answer, false);
});

test('全屏视觉追踪：按头像到屏幕边界归一化视线方向', () => {
  const bounds = { x: 0, y: 0, width: 1536, height: 960 };
  const center = { x: 1328, y: 782 };

  assert.deepEqual(computePetGaze(center, center, bounds), [0, 0]);
  assert.deepEqual(computePetGaze({ x: 0, y: 0 }, center, bounds), [-1, 1]);

  const farRight = computePetGaze({ x: 1536, y: 960 }, center, bounds);
  assert.ok(farRight[0] > 0 && farRight[0] < 1);
  assert.ok(farRight[1] < 0 && farRight[1] > -1);

  // 超出屏幕范围也夹在 [-1, 1]。
  assert.deepEqual(computePetGaze({ x: -500, y: -500 }, center, bounds), [-1, 1]);
});

test('全屏视觉追踪：坐标或屏幕范围无效时返回 null', () => {
  assert.equal(computePetGaze(null, { x: 0, y: 0 }, { x: 0, y: 0, width: 100, height: 100 }), null);
  assert.equal(computePetGaze({ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0, width: 0, height: 100 }), null);
});

test('待命文件：超过 3 个仍可加入，最多 8 个并按大小过滤', () => {
  const files = Array.from({ length: 10 }, (_, index) => ({ name: `f${index}.txt`, size: 100 }));
  const picked = pickPetFiles(files, { existing: 1 });
  assert.equal(picked.accepted.length, 7, '已有 1 个，最多还能加 7 个');
  assert.equal(picked.rejectedLimit, 3);

  const big = pickPetFiles([
    { name: 'ok.txt', size: 10 },
    { name: 'huge.bin', size: 9 * 1024 * 1024 },
    { name: '', size: 1 },
  ]);
  assert.deepEqual(big.accepted.map((file) => file.name), ['ok.txt']);
  assert.equal(big.rejectedSize, 1);
  assert.equal(big.rejectedEmpty, 1);
});

test('文件图标分类与扩展名、大小文案', () => {
  assert.equal(extensionOf('C:\\Users\\a\\report.PDF'), 'PDF');
  assert.equal(extensionOf('README'), '');
  assert.equal(petFileKind('shot.png'), 'image');
  assert.equal(petFileKind('no-extension', 'image/webp'), 'image');
  assert.equal(petFileKind('src/app.ts'), 'code');
  assert.equal(petFileKind('demo.pptx'), 'slides');
  assert.equal(petFileKind('archive.tar.gz'), 'archive');
  assert.equal(petFileKind('unknown.bin'), 'file');
  assert.equal(formatPetFileSize(512), '512 B');
  assert.equal(formatPetFileSize(2048), '2.0 KB');
  assert.equal(formatPetFileSize(3 * 1024 * 1024), '3.0 MB');
});
