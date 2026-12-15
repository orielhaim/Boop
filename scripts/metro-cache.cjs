// Metro reads its transform cache outside the worker pool. Concurrent warm
// bundles can otherwise exhaust the Windows file descriptor limit.
module.exports = function limitCacheIO(store) {
  const waiting = [];
  let active = 0;

  async function run(operation) {
    if (active < 128) active++;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await operation();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  return {
    name: store.name ?? store.constructor.name,
    get: (key) => run(() => store.get(key)),
    set: (key, value) => run(() => store.set(key, value)),
    clear: () => store.clear(),
  };
};
