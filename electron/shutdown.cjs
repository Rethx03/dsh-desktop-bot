function createShutdown({ cleanup, quit, onError }) {
  let cleanupPromise = null;
  let quitPromise = null;
  let complete = false;

  function prepare() {
    cleanupPromise ??= Promise.resolve().then(cleanup).finally(() => { complete = true; });
    return cleanupPromise;
  }

  function requestQuit() {
    quitPromise ??= prepare().catch(onError).then(quit);
    return quitPromise;
  }

  return {
    prepare,
    requestQuit,
    beforeQuit(event) {
      if (complete) return;
      event.preventDefault();
      void requestQuit();
    },
  };
}

module.exports = { createShutdown };
