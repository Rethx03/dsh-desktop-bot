import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentEntry,
  filePathOf,
  isFileTool,
  isSubagentTool,
  isTodoTool,
  parseTodoSteps,
} from '../../runtime/tool-events.js';

test('工具分类', () => {
  assert.equal(isTodoTool('todo_write'), true);
  assert.equal(isTodoTool('update_plan'), true);
  assert.equal(isTodoTool('write'), false);
  assert.equal(isSubagentTool('subagent'), true);
  assert.equal(isSubagentTool('task'), true);
  assert.equal(isSubagentTool('write'), false);
  assert.equal(isFileTool('write'), true);
  assert.equal(isFileTool('read'), false);
});

test('todos 数组 → 步骤与状态', () => {
  const parsed = parseTodoSteps(
    JSON.stringify({
      title: '发布准备',
      todos: [
        { content: '写测试', status: 'completed' },
        { content: '跑测试', status: 'in_progress' },
        { content: '发版', status: 'pending' },
      ],
    }),
  );
  assert.equal(parsed.title, '发布准备');
  assert.deepEqual(parsed.steps.map((step) => step.state), ['done', 'run', 'todo']);
  assert.equal(parsed.steps[0].text, '写测试');
});

test('兼容 steps/items/字符串数组与 done 布尔', () => {
  assert.deepEqual(parseTodoSteps('{"steps":["a","b"]}').steps.map((s) => s.state), ['todo', 'todo']);
  const withDone = parseTodoSteps('{"items":[{"text":"x","done":true}]}');
  assert.equal(withDone.steps[0].state, 'done');
  assert.equal(withDone.title, '任务计划');
});

test('非法入参返回 null', () => {
  assert.equal(parseTodoSteps('not json'), null);
  assert.equal(parseTodoSteps('{"todos":[]}'), null);
  assert.equal(parseTodoSteps('{"todos":[{"foo":1}]}'), null);
  assert.equal(parseTodoSteps(null), null);
});

test('文件路径提取', () => {
  assert.equal(filePathOf('{"file_path":"a.md"}'), 'a.md');
  assert.equal(filePathOf('{"path":"b/c.ts"}'), 'b/c.ts');
  assert.equal(filePathOf('{}'), null);
  assert.equal(filePathOf('bad'), null);
});

test('子代理条目', () => {
  const entry = agentEntry('subagent', 'call-1', '{"task":"整理日志","name":"logger"}');
  assert.equal(entry.id, 'call-1');
  assert.equal(entry.name, 'logger');
  assert.equal(entry.task, '整理日志');
  assert.equal(entry.state, 'running');

  const fallback = agentEntry('subagent', 'call-2', '{}');
  assert.equal(fallback.name, 'subagent');
  assert.equal(fallback.task, '');
});
