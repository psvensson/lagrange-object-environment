import test from 'node:test';
import assert from 'node:assert/strict';
import {assertLiveDelta} from './native-cluster/live-gtk-journey.js';

import {nativeLiveSnapshots as snapshots} from './support/native-live-snapshots.js';

const text = value => ({kind: 'text', value});
const ref = objectId => ({kind: 'ref', imageId: 'native-cluster-demo', objectId});

test('live acceptance oracle independently requires all four writes, their payloads and the untouched graph', () => {
  assert.doesNotThrow(() => assertLiveDelta(...snapshots()));
  for (const perturb of [
    after => { after.records.find(record => record.id === 'denied').slots.title = text('leaked'); },
    after => { after.history.at(-2).object.slots.value = text('#29704c'); },
    after => { after.history.at(-1).objectVersion--; },
    after => { after.history.shift(); },
    after => { after.history.push(after.history.at(-1)); },
    after => { after.descriptor.members[0].target = ref('denied'); },
  ]) {
    const [before, after] = snapshots();
    perturb(after);
    assert.throws(() => assertLiveDelta(before, after), assert.AssertionError);
  }
});
