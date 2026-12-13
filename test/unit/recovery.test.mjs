import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRetryRuntimeExit } from '../../src/core/recovery.js';

const failed = (events) => ({
  ok: false,
  status: 'failed',
  events,
  error: { code: 'CLAW_RUNTIME_EXIT', message: 'runtime stdin is not writable' },
});

test('会话还没建立就退出：可以安全重发', () => {
  assert.equal(shouldRetryRuntimeExit(failed([])), true);
  assert.equal(shouldRetryRuntimeExit(failed([{ kind: 'turn.started' }])), true);
});

test('会话已建立（真正跑过内容）：不自动重发', () => {
  assert.equal(shouldRetryRuntimeExit(failed([{ kind: 'session.bound' }])), false);
  assert.equal(shouldRetryRuntimeExit(failed([{ kind: 'session.bound' }, { kind: 'tool.started' }])), false);
});

test('其它失败原因不触发重发', () => {
  assert.equal(shouldRetryRuntimeExit({ ok: false, events: [], error: { code: 'CLAW_TURN_TIMEOUT' } }), false);
  assert.equal(shouldRetryRuntimeExit({ ok: true, events: [] }), false);
  assert.equal(shouldRetryRuntimeExit(null), false);
});
