// A manually driven lease for semantic-owner tests. Tests can settle the
// retirement receipt independently of iteration and of the stop request.
export function controlledObservation(onStop) {
  const queue = [];
  let waiting, stopped = false, acknowledge, fail;
  const done = new Promise((resolve, reject) => { acknowledge = resolve; fail = reject; });
  done.catch(() => {});
  const changes = Object.freeze({
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (stopped) return Promise.resolve({done: true});
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise(resolve => { waiting = resolve; });
    },
  });
  function deliver(item) {
    if (stopped) return;
    if (!waiting) { queue.push(item); return; }
    const resolve = waiting;
    waiting = undefined;
    resolve(item);
  }
  const lease = Object.freeze({cursor: 'opaque:anchor', changes, done, stop() {
    if (stopped) return;
    deliver({done: true});
    stopped = true;
    queue.length = 0;
    Promise.resolve().then(onStop).then(acknowledge, fail);
  }});
  return {lease, emit: value => deliver({value, done: false}), end: () => deliver({done: true}),
    fail, waiting: () => Boolean(waiting), stopped: () => stopped};
}
