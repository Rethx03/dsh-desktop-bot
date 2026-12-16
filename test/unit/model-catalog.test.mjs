import assert from 'node:assert/strict';
import test from 'node:test';
import { flattenModelProviders, normalizeModelSelection } from '../../src/core/model-catalog.js';

const providers = [
  {
    provider: 'deepseek-account',
    name: 'DeepSeek Account',
    models: [
      {
        id: 'deepseek-flash',
        name: 'DeepSeek-V4.1-Flash',
        reasoning_options: [
          { id: 'off', name: 'Off' },
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High', default: true },
        ],
      },
      { id: 'deepseek-plain', name: 'Plain' },
    ],
  },
];

test('模型目录：flatten 保留思考强度选项', () => {
  const all = flattenModelProviders(providers);
  assert.equal(all.length, 2);
  assert.deepEqual(all[0].reasoning_options.map((option) => option.id), ['off', 'low', 'high']);
  assert.deepEqual(all[1].reasoning_options, []);
  assert.deepEqual(flattenModelProviders(null), []);
});

test('模型选择归一化：合法路由与档位保留，非法档位清空', () => {
  assert.deepEqual(
    normalizeModelSelection({ provider: 'deepseek-account', id: 'deepseek-flash', reasoningEffort: 'high' }, providers),
    { provider: 'deepseek-account', id: 'deepseek-flash', reasoningEffort: 'high' },
  );
  assert.deepEqual(
    normalizeModelSelection({ provider: 'deepseek-account', id: 'deepseek-flash', reasoningEffort: 'ultra' }, providers),
    { provider: 'deepseek-account', id: 'deepseek-flash' },
  );
  assert.deepEqual(
    normalizeModelSelection({ provider: 'deepseek-account', id: 'deepseek-plain', reasoningEffort: 'low' }, providers),
    { provider: 'deepseek-account', id: 'deepseek-plain' },
  );
});

test('模型选择归一化：未知路由或残缺输入返回 null', () => {
  assert.equal(normalizeModelSelection({ provider: 'deepseek-account', id: 'missing' }, providers), null);
  assert.equal(normalizeModelSelection({ provider: 'missing', id: 'deepseek-flash' }, providers), null);
  assert.equal(normalizeModelSelection(null, providers), null);
  assert.equal(normalizeModelSelection({ provider: 'deepseek-account' }, providers), null);
  assert.equal(normalizeModelSelection({ provider: 'deepseek-account', id: 'deepseek-plain' }, []), null);
});
