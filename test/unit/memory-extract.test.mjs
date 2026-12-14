import assert from 'node:assert/strict';
import test from 'node:test';
import { extractAutoMemories, extractExplicitMemory } from '../../src/core/memory-extract.js';

test('显式记住：带标点、礼貌前缀、省略标点都能识别', () => {
  assert.equal(extractExplicitMemory('记住：我喜欢喝乌龙茶').text, '我喜欢喝乌龙茶');
  assert.equal(extractExplicitMemory('请帮我记住我住在杭州').text, '我住在杭州');
  assert.equal(extractExplicitMemory('你要记住 我的生日是 5 月 3 日').text, '我的生日是 5 月 3 日');
  assert.equal(extractExplicitMemory('please remember that I like tea').text, 'I like tea');
  assert.equal(extractExplicitMemory('我记住了'), null, '不是指令');
  assert.equal(extractExplicitMemory('今天天气不错'), null);
});

test('自动捕获：自我介绍、偏好、居住地、工作地与生日', () => {
  const candidates = extractAutoMemories('我喜欢喝乌龙茶。我住在杭州。我讨厌香菜。');
  assert.deepEqual(candidates.map((item) => item.text), [
    '用户喜欢 喝乌龙茶',
    '用户住在 杭州',
    '用户不喜欢 香菜',
  ]);
  assert.ok(candidates.every((item) => item.tags.includes('auto')));
  assert.equal(candidates[0].kind, 'preference');

  const more = extractAutoMemories('我叫小明。我在一家公司工作。我的生日是 5 月 3 日。');
  assert.deepEqual(more.map((item) => item.text), [
    '用户的名字是 小明',
    '用户在 一家公司 工作',
    '用户的生日是 5 月 3 日',
  ]);
  assert.deepEqual(extractAutoMemories('我在一家公司工作').map((item) => item.text), ['用户在 一家公司 工作']);
  assert.deepEqual(extractAutoMemories('我的生日是 5 月 3 日').map((item) => item.text), ['用户的生日是 5 月 3 日']);
});

test('自动捕获：跳过疑问句、否定指令和无关注释，并限制最多三条', () => {
  assert.deepEqual(extractAutoMemories('我喜欢什么？'), []);
  assert.deepEqual(extractAutoMemories('我喜欢喝茶吗'), []);
  assert.deepEqual(extractAutoMemories('你喜欢什么？'), []);
  assert.deepEqual(extractAutoMemories('今天天气不错'), []);
  assert.deepEqual(extractAutoMemories('我喜欢北京，尤其是冬天').map((item) => item.text), ['用户喜欢 北京']);
  const many = extractAutoMemories('我喜欢一。我喜欢二。我喜欢三。我喜欢四。');
  assert.equal(many.length, 3);
});
