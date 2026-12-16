import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildModelOptions,
  describeModelSelection,
  effectiveReasoningChoice,
  reasoningChoices,
} from '../../src/ui/model-options.js';

test('思考强度选项：有默认档位时不加默认项，无默认档位时补「默认」', () => {
  const withDefault = reasoningChoices({
    reasoning_options: [
      { id: 'off', name: 'Off' },
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High', default: true },
      { id: 'max', name: 'Max' },
    ],
  });
  assert.deepEqual(withDefault.map((choice) => choice.value), ['off', 'low', 'high', 'max']);
  assert.equal(withDefault.find((choice) => choice.default)?.value, 'high');

  const withoutDefault = reasoningChoices({
    reasoning_options: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
  });
  assert.deepEqual(withoutDefault.map((choice) => choice.value), [null, 'low', 'high']);
  assert.equal(withoutDefault[0].auto, true);
  assert.equal(withoutDefault[0].label, '默认');
});

test('思考强度选项：空目录和重复 id 做降级处理', () => {
  assert.deepEqual(reasoningChoices({ reasoning_options: [] }), []);
  assert.deepEqual(reasoningChoices({}), []);
  const deduped = reasoningChoices({
    reasoning_options: [
      { id: 'low', name: 'Low' },
      { id: 'low', name: 'Low Again' },
      { id: '', name: 'bad' },
      null,
    ],
  });
  assert.deepEqual(deduped.map((choice) => choice.value), [null, 'low']);
});

test('生效档位：已保存值优先，无效值回退到默认档位/默认项', () => {
  const defaultChoices = reasoningChoices({
    reasoning_options: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High', default: true },
    ],
  });
  assert.equal(effectiveReasoningChoice(defaultChoices, 'low').value, 'low');
  assert.equal(effectiveReasoningChoice(defaultChoices, null).value, 'high');
  assert.equal(effectiveReasoningChoice(defaultChoices, 'nope').value, 'high');

  const autoChoices = reasoningChoices({
    reasoning_options: [{ id: 'low', name: 'Low' }],
  });
  assert.equal(effectiveReasoningChoice(autoChoices, undefined).value, null);
  assert.equal(effectiveReasoningChoice(autoChoices, 'low').value, 'low');
  assert.equal(effectiveReasoningChoice([], 'low'), null);
});

test('模型选项：二级档位随当前模型选中，其它模型按默认项高亮', () => {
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
      ],
    },
    {
      provider: 'nairos',
      name: 'Nairos',
      models: [
        {
          id: 'nairos-std',
          name: 'nairos-std',
          reasoning_options: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
        },
      ],
    },
  ];
  const options = buildModelOptions(providers, {
    provider: 'deepseek-account',
    id: 'deepseek-flash',
    reasoningEffort: 'low',
  });
  assert.deepEqual(options.map((option) => option.value), [
    'deepseek-account/deepseek-flash',
    'nairos/nairos-std',
  ]);
  assert.equal(options[0].group, 'DeepSeek Account');
  assert.equal(options[0].children.find((child) => child.selected)?.value, 'low');
  assert.equal(options[1].children.find((child) => child.selected)?.value, null);

  const description = describeModelSelection(options[0], {
    provider: 'deepseek-account',
    id: 'deepseek-flash',
    reasoningEffort: 'low',
  });
  assert.equal(description.text, 'DeepSeek-V4.1-Flash · Low');
  assert.equal(description.title, 'DeepSeek Account · DeepSeek-V4.1-Flash · 思考强度 Low');

  const noReasoning = buildModelOptions([
    { provider: 'plain', name: 'Plain', models: [{ id: 'm', name: 'Model' }] },
  ], null)[0];
  assert.deepEqual(noReasoning.children, []);
  assert.equal(describeModelSelection(noReasoning, null).text, 'Model');
});
