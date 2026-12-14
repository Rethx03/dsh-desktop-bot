import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContextRegistry,
  composeInjectedContext,
  normalizeContext,
  sessionIdOfAssembly,
} from '../../runtime/context-injection.js';

test('normalizeContext 只接受字符串字段，并丢弃空包', () => {
  assert.equal(normalizeContext(null), null);
  assert.equal(normalizeContext('x'), null);
  assert.equal(normalizeContext({ identity: '   ', state: '' }), null);
  assert.deepEqual(normalizeContext({ identity: ' ID ', state: ' 状态 ', handoff: undefined, recall: '记忆' }), {
    identity: 'ID',
    state: '状态',
    handoff: '',
    recall: '记忆',
    version: '',
  });
});

test('composeInjectedContext：交接摘要在前，本轮召回在后', () => {
  assert.equal(composeInjectedContext(null), '');
  assert.equal(composeInjectedContext({ handoff: '', recall: '' }), '');
  assert.equal(
    composeInjectedContext({ handoff: '<claw-handoff>交接</claw-handoff>', recall: '<claw-memory>回忆</claw-memory>' }),
    '<claw-handoff>交接</claw-handoff>\n\n<claw-memory>回忆</claw-memory>',
  );
});

test('ContextRegistry 按 session 隔离身份、状态和本轮注入文本', () => {
  const registry = new ContextRegistry();
  registry.set('s-1', { identity: '身份1', state: '状态1', handoff: '交接', recall: '回忆', version: 'v1' });
  registry.set('s-2', { identity: '身份2', state: '状态2' });

  const assembly = { session: { id: 's-1' } };
  assert.equal(registry.identityFor(assembly), '身份1');
  assert.equal(registry.stateFor(assembly), '状态1');
  assert.equal(registry.injectedFor('s-1'), '交接\n\n回忆');
  assert.equal(registry.stateFor({ agent: { session: { id: 's-2' } } }), '状态2');
  assert.equal(registry.stateFor({ session: { id: 'missing' } }), '');
  assert.equal(sessionIdOfAssembly({ agent: { session: { id: 's-9' } } }), 's-9');
});
