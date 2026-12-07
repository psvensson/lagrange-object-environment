import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeTextEditor} from '../hosts/linux/src/native_viewer/text-edit.js';

function harness() {
  let n = 0, admitted = true, writes = 0, outcome = 'ack', read = 'ok';
  const descriptor = (objectId = 'text', slot = 'caption', value = 'Ada') => ({kind:'inspector',
    subject:{kind:'ref', imageId:'image', objectId}, parameters:{writable:[slot], fields:{[slot]:{kind:'text', value}}}, epoch:String(++n)});
  let shown = descriptor(), afterCommand = () => {};
  const reread = async () => {
    if (read === 'error') throw Error('failed read after dispatch');
    if (read === 'denied') return shown = {...shown, kind:'unauthorized-reference'};
    return shown = descriptor(shown.subject.objectId, shown.parameters.writable[0]);
  };
  const shell = {inspectorViewId:'inspector', navigationState:() => ({current:shown.subject}),
    async handleEditField({onEditError, onEdited, key}) {
      if (key !== 0) return null;
      writes++;
      if (outcome === 'noop') return onEdited(null);
      if (outcome !== 'ack') {
        await onEditError({name:outcome}, {reread});
        afterCommand();
        return;
      }
      const ack = {objectId:shown.subject.objectId};
      await onEdited(ack);
      afterCommand();
      return ack;
    }, inspectSelected:reread};
  const editor = createNativeTextEditor({shell, commandRouter:{}, compositor:{
    viewForSurfaceHandle:handle => handle === 'i' ? {viewId:'inspector', presentationDescriptor:shown} : null},
    epochFor:(_h, d) => d.epoch, canAct:() => admitted});
  return {editor, act:(handle='i', epoch=shown.epoch, key=0) => editor.activate(handle, {kind:'edit-field', key, text:'Ada'}, epoch),
    status:() => editor.status(), setOutcome:x=>{outcome=x;}, setRead:x=>{read=x;}, setAdmitted:x=>{admitted=x;},
    restrict:() => shown = {...shown, kind:'unauthorized-reference'},
    afterCommand:callback => { afterCommand = callback; }, move:(...args)=>shown=descriptor(...args), reread, writes:()=>writes};
}

test('the native editor accepts the current inspector epoch only and requires a routed acknowledgement', async () => {
  const h = harness();
  await h.act('p'); await h.act('i','obsolete'); await h.act('i',undefined,2);
  assert.equal(h.writes(),0);
  h.setOutcome('noop'); await h.act(); assert.equal(h.status(),'available');
  h.setOutcome('ack'); await h.act(); assert.equal(h.status(),'confirmed');
  h.move('twin'); h.move('text'); h.restrict(); assert.equal(h.status(),'available');
  h.move(); await h.act(); assert.equal(h.status(),'confirmed');
  h.move('text', 'caption', 'Later'); assert.equal(h.status(),'available');
});

test('confirmation and conflict each wait for an independent authorized reread', async () => {
  const h = harness();
  h.setRead('error'); await h.act(); assert.equal(h.status(),'confirmed-read-failed');
  await h.act(); assert.equal(h.writes(),1);
  h.setRead('ok'); h.editor.refreshed(await h.reread()); assert.equal(h.status(),'available');
  h.setOutcome('CommandConflictError'); await h.act(); assert.equal(h.status(),'conflict');
  h.setRead('denied'); await h.act(); assert.equal(h.status(),'conflict-read-failed');
});

test('denial and ambiguous transport stay distinct; only explicit fresh same-subject same-slot refresh re-arms', async () => {
  const h = harness();
  h.setOutcome('CommandAuthorizationError'); await h.act(); assert.equal(h.status(),'denied');
  h.setOutcome('CommandExecutionError'); await h.act(); assert.equal(h.status(),'uncertain');
  const stale = await h.reread(); await h.act();
  h.editor.refreshed(h.move('twin')); await h.act(); assert.equal(h.status(),'refresh-original');
  h.editor.refreshed(h.move('text','other')); await h.act();
  h.move(); h.editor.refreshed(stale); await h.act();
  assert.equal(h.writes(),2);
  h.setAdmitted(false); h.editor.refreshed(await h.reread()); await h.act(); h.setAdmitted(true);
  await h.act(); assert.equal(h.writes(),2);
  h.editor.refreshed(await h.reread());
  h.setOutcome('ack'); await h.act(); assert.equal(h.writes(),3); assert.equal(h.status(),'confirmed');
});

for (const [outcome, status] of [['ack', 'confirmed'], ['CommandConflictError', 'conflict'], ['CommandAuthorizationError', 'denied']]) {
  test(`a passive equivalent realization before the first GTK projection retains ${status}`, async () => {
    const h = harness();
    h.setOutcome(outcome);
    await h.act();
    const previousEpoch = h.move().epoch;
    h.move(); // replacement before GTK samples the outcome
    assert.equal(h.status(), status);
    await h.act('i', previousEpoch);
    assert.equal(h.writes(), 1);

    // The follow callback can also land before the shell returns the command.
    h.afterCommand(() => h.editor.observed(h.move()));
    await h.act();
    assert.equal(h.status(), status);
    h.editor.observed(h.move('text', 'caption', 'Another value'));
    h.editor.observed(h.move());
    assert.equal(h.status(), 'available');
  });
}

test('intervening admitted reads and navigation permanently withdraw previous edit feedback', async () => {
  const h = harness();
  for (const replace of [() => h.move('twin'), () => h.move('text', 'other'), h.restrict]) {
    h.afterCommand(() => {
      h.editor.observed(replace());
      h.editor.observed(h.move());
    });
    await h.act();
    assert.equal(h.status(), 'available');
  }
  h.afterCommand(() => {});
  await h.act();
  h.editor.navigated();
  h.editor.observed(h.move());
  assert.equal(h.status(), 'available');
  await h.act();
  h.editor.refreshed(await h.reread());
  assert.equal(h.status(), 'available');
});
