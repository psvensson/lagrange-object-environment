// Controllable lease for selected-object lifecycle tests. Ending changes and
// settling done independently exercises both receipts of the adapter contract.
export function selectedObservation() {
  const events = [];
  const retirement = Promise.withResolvers();
  let next, ended = false, stops = 0;
  retirement.promise.catch(() => {});
  function finish() { ended = true; next?.resolve({done: true}); }
  const changes = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (ended) return Promise.resolve({done: true});
      if (events.length) return Promise.resolve({done: false, value: events.shift()});
      next = Promise.withResolvers();
      return next.promise;
    },
  };
  return {
    openObservation: async () => ({cursor: 'anchor', changes, done: retirement.promise,
      stop() { stops++; finish(); retirement.resolve(); }}),
    push(value) {
      if (next) { next.resolve({done: false, value}); next = null; }
      else events.push(value);
    },
    fail(error) { retirement.reject(error); },
    retire() { retirement.resolve(); },
    exhaust: finish,
    get stops() { return stops; },
  };
}
