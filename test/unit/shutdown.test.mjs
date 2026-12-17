import assert from 'node:assert/strict';
import test from 'node:test';
import shutdownModule from '../../electron/shutdown.cjs';

test('Electron 首次退出被拦截，重复退出共享清理，完成后允许退出', async () => {
  const pending = Promise.withResolvers();
  let cleanups = 0;
  let quits = 0;
  let blocked = 0;
  const event = { preventDefault() { blocked += 1; } };
  const shutdown = shutdownModule.createShutdown({
    cleanup() {
      cleanups += 1;
      return pending.promise;
    },
    quit() {
      quits += 1;
      shutdown.beforeQuit(event);
    },
  });
  shutdown.beforeQuit(event);
  shutdown.beforeQuit(event);
  const closing = shutdown.requestQuit();
  await Promise.resolve();
  assert.equal(cleanups, 1);
  assert.equal(quits, 0);
  assert.equal(blocked, 2);
  pending.resolve();
  await closing;
  assert.equal(quits, 1);
  assert.equal(blocked, 2);
});
