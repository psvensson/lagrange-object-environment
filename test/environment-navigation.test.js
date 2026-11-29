import test from 'node:test';
import assert from 'node:assert/strict';
import {createEnvironmentShell, UnsupportedNavigationTargetError} from '../src/environment-shell.js';
import {createSelectionModel} from '../src/selection-model.js';
import {createCompositor} from '../src/compositor.js';
import {createFakeRendererAdapter} from '../src/fake-renderer-adapter.js';
import {createObjectNavigator} from '../src/object-navigator.js';
import {createPresentationRegistry} from '../src/presentation-registry.js';
import {createCommandRegistry} from '../src/command-registry.js';
import {createCommandRouter} from '../src/command-router.js';
import {Command, Perspective, Presentation} from '../src/model.js';
import {encodePresentations, encodePerspectiveRecord} from '../src/perspective-projection.js';
import {semanticUiForPresentation} from '../src/semantic-ui.js';
import {createProjectBrowser, createProjectSubject, createProjectPresentationProvider} from '../src/project-browser.js';
import {RendererResourceLostError} from '../src/renderer-errors.js';
import {createObjectInspectorProvider, createUnavailableRefProvider, createUnauthorizedRefProvider} from '../src/object-presentation-providers.js';

const ref = (objectId, imageId = 'img') => ({kind: 'ref', imageId, objectId});
const identity = ({imageId, objectId}) => JSON.stringify([imageId ?? null, objectId]);
const turn = () => new Promise(resolve => setImmediate(resolve));
const bounded = {timeout: 5000};

// Real shared owners, with controlled lower reads and renderer suspensions.
// There is no fake history implementation or private ledger inspection.
function harness(t, {afterPresent = null} = {}) {
  const records = new Map();
  const reads = [];
  const dispatches = [];
  const releases = [];
  const follows = [];
  const registry = createPresentationRegistry();
  registry.register(createObjectInspectorProvider());
  registry.register(createUnavailableRefProvider());
  registry.register(createUnauthorizedRefProvider());
  registry.register(createProjectPresentationProvider());
  const commands = createCommandRegistry();
  let edit = async () => 'edited';
  commands.register(new Command({id: 'edit-title', title: 'Edit title',
    invoke: async (subject, context) => {
      dispatches.push({subject, context});
      return edit(context);
    }}));
  const normalRead = request => records.get(identity(request)) ?? null;
  let read = normalRead;
  const navigator = createObjectNavigator({
    adapter: {async readObject(request) { reads.push(request); return read(request); }},
    presentationRegistry: registry, commandRegistry: commands,
    referencesOfValue: value => value?.kind === 'ref' || value?.kind === 'pinned-ref' ? [value] : [],
  });
  const fake = createFakeRendererAdapter({projector: semanticUiForPresentation});
  let beforeAttach = null;
  const rendererAdapter = {...fake, async attachPresentation(handle, descriptor) {
    if (beforeAttach) await beforeAttach(handle, descriptor);
    return fake.attachPresentation(handle, descriptor);
  }};
  const actualCompositor = createCompositor({rendererAdapter});
  const compositor = afterPresent ? Object.freeze({...actualCompositor,
    async presentOn(...args) {
      const result = await actualCompositor.presentOn(...args);
      await afterPresent(...args);
      return result;
    },
  }) : actualCompositor;
  const selectionModel = createSelectionModel();
  const shell = createEnvironmentShell({navigator, compositor, selectionModel, writableSlots: ['title']});
  const router = createCommandRouter({compositor, commandRegistry: commands,
    authorityProvider: () => ({principal: 'test-editor'}),
    dispatch: (command, subject, {context}) => command.run(subject, context),
  });
  t.after(async () => {
    for (const follow of follows) follow.stop();
    for (const release of releases) release();
    await compositor.destroy();
  });
  return {
    shell, compositor, actualCompositor, selectionModel, fake, registry, reads, dispatches, normalRead, router,
    put(target, title = target.objectId, token = `token-${identity(target)}`, references = []) {
      records.set(identity(target), {slots: {title: {kind: 'text', value: title}}, indexed: references, versionToken: token});
      return target;
    },
    readWith(fn) { read = fn; },
    attachWith(fn) { beforeAttach = fn; },
    editWith(fn) { edit = fn; },
    descriptor: () => compositor.liveView(shell.inspectorViewId)?.presentationDescriptor,
    gate() {
      const gate = Promise.withResolvers();
      releases.push(gate.resolve);
      return gate;
    },
    follow(options) {
      const follow = shell.followSelected({imageId: 'img', ...options});
      follows.push(follow);
      return follow;
    },
    edit(options = {}) {
      return shell.handleEditField({key: 0, text: 'changed', commandId: 'edit-title', commandRouter: router,
        surfaceHandle: compositor.surfaceHandleForView(shell.inspectorViewId), ...options});
    },
  };
}

function feed() {
  const changes = [];
  let wake = null;
  function notify() { const current = wake; wake = null; current?.(); }
  return {
    push(change) { changes.push(change); notify(); },
    async *observe(_imageId, {signal}) {
      signal.addEventListener('abort', notify, {once: true});
      try {
        while (!signal.aborted) {
          if (changes.length) yield changes.shift();
          else await new Promise(resolve => { wake = resolve; });
        }
      } finally { signal.removeEventListener('abort', notify); }
    },
  };
}

test('navigation: root, target, Back and Forward use fresh reads and ref-only current state', bounded, async t => {
  const h = harness(t);
  const root = h.put(ref('root'), 'Root');
  const target = h.put(ref('target'), 'Old target', 'opaque-target-token');
  await h.shell.openWorkspace(root);
  assert.equal(h.selectionModel.selectedSubject(), null, 'initial root display is not implicit selection');
  assert.equal(h.reads.length, 1, 'both initial panes share the root read');
  assert.deepEqual(h.shell.navigationState(), {current: root, canBack: false, canForward: false});
  const supplied = {...target, authority: 'must-not-be-retained', versionToken: 'caller-token', title: 'caller-label'};
  await h.shell.selectObject(supplied);
  supplied.objectId = 'changed-after-call';
  assert.equal(h.compositor.focusedView(), h.shell.navigatorViewId);
  const backAuthority = {principal: 'back'};
  const forwardAuthority = {principal: 'forward'};
  assert.equal((await h.shell.goBack({authority: backAuthority, readBlockId: 'back-read'})).parameters.fields.title.value, 'Root');
  assert.equal(h.compositor.focusedView(), h.shell.inspectorViewId);
  h.put(target, 'New target never displayed', 'new-target-token', [ref('new-edge')]);
  const forward = await h.shell.goForward({authority: forwardAuthority, readBlockId: 'forward-read'});
  assert.equal(forward.parameters.fields.title.value, 'New target never displayed');
  assert.deepEqual(forward.parameters.references, [ref('new-edge')]);
  assert.deepEqual(h.selectionModel.selectedSubject(), target);
  assert.deepEqual(h.reads.slice(-2).map(({authority, blockId}) => ({authority, blockId})), [
    {authority: backAuthority, blockId: 'back-read'}, {authority: forwardAuthority, blockId: 'forward-read'},
  ]);
  const state = h.shell.navigationState();
  assert.deepEqual(state, {current: target, canBack: true, canForward: false});
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.current), true);
  assert.throws(() => { state.current.objectId = 'mutated'; }, TypeError);
  const descriptors = h.compositor.durableIntent().map(view => view.presentationDescriptor);
  const perspective = new Perspective({id: 'saved-workspace', subject: root,
    presentations: descriptors.map((descriptor, index) => new Presentation({
      id: `view-${index}`, kind: descriptor.kind, subject: descriptor.subject,
      context: {fields: descriptor.parameters.fields},
    })),
  });
  const sinks = [state, descriptors, descriptors.map(semanticUiForPresentation), h.compositor.durableIntent(),
    encodePresentations(perspective), encodePerspectiveRecord(perspective, descriptors.map((_, i) => ref(`saved-${i}`)))];
  for (const sink of sinks) {
    const json = JSON.stringify(sink);
    for (const forbidden of ['must-not-be-retained', 'caller-token', 'opaque-target-token', 'new-target-token', 'back-read', 'forward-read']) {
      assert.equal(json.includes(forbidden), false, `private context leaked: ${forbidden}`);
    }
    assert.equal(/"(?:visits|cursor|canBack|canForward)":/.test(json), sink === state, 'only the public snapshot has direction flags');
  }
});

test('navigation: empty inspector has no implicit visit; external selection starts a fresh ledger', bounded, async t => {
  const h = harness(t);
  const first = h.put(ref('first'));
  const second = h.put(ref('second'));
  await h.compositor.openView({viewId: h.shell.inspectorViewId,
    viewDescriptor: {kind: 'canvas', width: 10, height: 10},
    presentationDescriptor: {kind: 'inspector', subject: null, parameters: {fields: {}, references: []}}});
  assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false});
  await h.shell.selectObject(first, {sourceViewId: h.shell.inspectorViewId});
  assert.equal(h.shell.navigationState().canBack, false);
  h.selectionModel.select(second);
  await h.shell.inspectSelected();
  assert.deepEqual(h.shell.navigationState(), {current: second, canBack: false, canForward: false});
  assert.equal(await h.shell.goBack(), null);
});

test('navigation: same-current rereads preserve Forward; distinct success and refusal truncate it', bounded, async t => {
  for (const outcome of ['readable', 'missing', 'denied']) {
    const h = harness(t);
    for (const id of ['root', 'a', 'b', 'c']) h.put(ref(id));
    await h.shell.openWorkspace(ref('root'));
    await h.shell.selectObject(ref('a'));
    await h.shell.selectObject(ref('b'));
    await h.shell.goBack();
    const before = h.reads.length;
    await h.shell.selectObject(ref('a'));
    await h.shell.inspectSelected();
    assert.equal(h.reads.length, before + 2, 'duplicate activation and Refresh both reread');
    assert.equal(h.shell.navigationState().canForward, true, 'neither reread truncates Forward');
    h.readWith(request => {
      if (request.objectId === 'c' && outcome === 'missing') return null;
      if (request.objectId === 'c' && outcome === 'denied') throw Object.assign(new Error('denied'), {name: 'AuthorityError'});
      return h.normalRead(request);
    });
    const page = await h.shell.selectObject(ref('c'));
    assert.equal(page.kind, {readable: 'inspector', missing: 'unavailable-reference', denied: 'unauthorized-reference'}[outcome]);
    assert.deepEqual(h.shell.navigationState(), {current: ref('c'), canBack: true, canForward: false});
    assert.equal(await h.shell.goForward(), null);
    await h.shell.goBack();
    assert.equal(h.descriptor().subject.objectId, 'a', 'a refusal is a real visit, not skipped history');
  }
});

test('navigation: bounded history keeps 64 visits and adjacent duplicates alone are collapsed', bounded, async t => {
  const h = harness(t);
  h.readWith(({objectId}) => ({slots: {title: {kind: 'text', value: objectId}}, indexed: []}));
  await h.shell.openWorkspace(ref('0'));
  for (let i = 1; i < 65; i += 1) await h.shell.selectObject(ref(String(i)));
  for (let i = 63; i >= 1; i -= 1) {
    assert.equal((await h.shell.goBack()).subject.objectId, String(i));
  }
  const calls = h.reads.length;
  const rendererCalls = h.fake.calls().length;
  const selected = h.selectionModel.selection();
  assert.equal(await h.shell.goBack(), null);
  assert.equal(h.reads.length, calls);
  assert.equal(h.fake.calls().length, rendererCalls);
  assert.equal(h.selectionModel.selection(), selected, 'an edge is a true no-op');
  await h.shell.selectObject(ref('2'));
  await h.shell.selectObject(ref('1'));
  assert.equal((await h.shell.goBack()).subject.objectId, '2');
  assert.equal((await h.shell.goBack()).subject.objectId, '1', 'a nonadjacent revisit is a separate visit');
});

test('navigation: canonical ref copies preserve serialized shape and distinct optional image identities', bounded, async t => {
  const h = harness(t);
  // Deliberately reorder caller fields and include data that cannot enter a
  // visit. These strings match the established public ordinary-ref shape,
  // independently of the shell's copy implementation.
  const targets = [
    {objectId: 'same', imageId: 'image-a', kind: 'ref', authority: 'private-authority'},
    {imageId: 'image-b', objectId: 'same', kind: 'ref', versionToken: 'private-token'},
    {objectId: 'same', kind: 'ref', title: 'private-label'},
    {imageId: '', objectId: 'same', kind: 'ref', title: 'private-label'},
  ];
  const serialized = [
    '{"kind":"ref","imageId":"image-a","objectId":"same"}',
    '{"kind":"ref","imageId":"image-b","objectId":"same"}',
    '{"kind":"ref","objectId":"same"}',
    '{"kind":"ref","imageId":"","objectId":"same"}',
  ];
  function assertCurrent(index, selected = true) {
    const current = h.shell.navigationState().current;
    const subjects = [current, h.descriptor().subject];
    if (selected) subjects.push(h.selectionModel.selectedSubject());
    for (const subject of subjects) {
      assert.equal(JSON.stringify(subject), serialized[index]);
      assert.equal(Object.hasOwn(subject, 'imageId'), index !== 2);
    }
    assert.notEqual(current, targets[index], 'history retains a copy of the caller ref');
    assert.equal(Object.isFrozen(current), true);
  }
  for (let i = 0; i < targets.length; i += 1) h.put(targets[i], `distinct-${i}`);
  await h.shell.openWorkspace(targets[0]);
  assertCurrent(0, false);
  for (let i = 1; i < targets.length; i += 1) {
    await h.shell.selectObject(targets[i]);
    assertCurrent(i);
  }
  for (let i = 2; i >= 0; i -= 1) {
    assert.equal((await h.shell.goBack()).parameters.fields.title.value, `distinct-${i}`);
    assertCurrent(i);
  }
  await h.shell.selectObject({objectId: 'same', imageId: undefined, kind: 'ref'});
  assertCurrent(2);
});

test('navigation: a previously readable history entry is reread and replaced by current refusal', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('a'), 'Secret once visible', 'token-a');
  const b = h.put(ref('b'), 'B');
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(b);
  const denied = Object.assign(new Error('no object read grant'), {name: 'AuthorityError'});
  h.readWith(request => { if (request.objectId === 'a') throw denied; return h.normalRead(request); });
  const refusal = await h.shell.goBack({authority: {grants: []}, readBlockId: 'current-read'});
  assert.equal(refusal.kind, 'unauthorized-reference');
  assert.equal(JSON.stringify(refusal).includes('Secret once visible'), false);
  assert.deepEqual(h.shell.navigationState(), {current: a, canBack: false, canForward: true});
  assert.equal(h.shell._inspectorToken().token, null);
  await h.shell.goForward();
  h.readWith(request => request.objectId === 'a' ? null : h.normalRead(request));
  assert.equal((await h.shell.goBack()).kind, 'unavailable-reference');
});

test('navigation: a retargeted Project member activates its new target while Back remembers the old ref', bounded, async t => {
  const h = harness(t);
  const root = h.put(ref('root'));
  const a = h.put(ref('a'), 'A');
  const b = h.put(ref('b'), 'B');
  await h.shell.openWorkspace(root);
  let project = Object.freeze({format: 'lagrange-project/v1', projectId: 'project', name: 'Project', namespace: null,
    members: [Object.freeze({key: 'stable-member', role: 'object', target: a})]});
  const projectToken = 'opaque-project-token';
  const browser = createProjectBrowser({compositor: h.compositor, presentationRegistry: h.registry,
    adapter: {projectWritableFields: [], readProject: async () => ({descriptor: project, versionToken: projectToken})}});
  await browser.open(createProjectSubject({imageId: 'img', projectId: 'project'}));
  assert.equal(h.compositor.liveView(browser.viewId).presentationDescriptor.parameters.project, project);
  assert.equal(await h.shell.handleActivateItem({viewId: browser.viewId, key: 0, resolveItem: browser.resolveItem}), a);
  project = Object.freeze({...project, members: [Object.freeze({...project.members[0], target: b})]});
  await browser.refresh();
  assert.equal(await h.shell.handleActivateItem({viewId: browser.viewId, key: 0, resolveItem: browser.resolveItem}), b);
  assert.equal((await h.shell.goBack()).parameters.fields.title.value, 'A');
  assert.deepEqual(h.shell.navigationState().current, a);
});

test('navigation: pinned and malformed targets refuse before any semantic or renderer mutation', bounded, async t => {
  for (const selected of [false, true]) {
    const h = harness(t);
    const root = h.put(ref('root'), 'Root', 'root-token');
    await h.shell.openWorkspace(root);
    if (selected) await h.shell.selectObject(root);
    const before = {state: h.shell.navigationState(), selection: h.selectionModel.selection(),
      focus: h.compositor.focusedView(), reads: h.reads.length, render: h.fake.calls().length, token: h.shell._inspectorToken()};
    for (const target of [{...root, kind: 'pinned-ref', revision: '42'}, {...root, imageId: null}, {...root, objectId: ''}]) {
      await assert.rejects(h.shell.selectObject(target), UnsupportedNavigationTargetError);
      await assert.rejects(h.shell.openWorkspace(target), UnsupportedNavigationTargetError);
    }
    const pinned = {...root, kind: 'pinned-ref', revision: '42'};
    await assert.rejects(h.shell.handleActivateItem({resolveItem: () => pinned}), UnsupportedNavigationTargetError);
    assert.deepEqual({state: h.shell.navigationState(), selection: h.selectionModel.selection(),
      focus: h.compositor.focusedView(), reads: h.reads.length, render: h.fake.calls().length, token: h.shell._inspectorToken()}, before);
    let calls = 0;
    const delegated = {kind: 'consumer-owned-target', locator: 'untouched'};
    const answer = await h.shell.handleActivateItem({resolveItem: () => delegated,
      activateTarget: async (target, context) => {
        assert.equal(target, delegated);
        assert.deepEqual(context, {viewId: h.shell.navigatorViewId});
        calls += 1;
        await h.shell.goBack(); // a consumer can await the public lane without deadlocking
      }});
    assert.equal(answer, delegated);
    assert.equal(calls, 1);
    assert.deepEqual(h.shell.navigationState(), before.state);
  }
});

test('navigation: public selection, reread and relative traversal share one completion lane', bounded, async t => {
  const h = harness(t);
  for (const id of ['root', 'a', 'b']) h.put(ref(id));
  await h.shell.openWorkspace(ref('root'));
  const entered = h.gate();
  const release = h.gate();
  h.readWith(async request => {
    if (request.objectId === 'a') { entered.resolve(); await release.promise; }
    return h.normalRead(request);
  });
  const first = h.shell.selectObject(ref('a'));
  await entered.promise;
  const second = h.shell.selectObject(ref('b'));
  const back = h.shell.goBack();
  const reread = h.shell.inspectSelected();
  assert.deepEqual(h.reads.map(({objectId}) => objectId), ['root', 'a']);
  release.resolve();
  assert.equal((await first).subject.objectId, 'a');
  assert.equal((await second).subject.objectId, 'b');
  assert.equal((await back).subject.objectId, 'a');
  assert.equal((await reread).subject.objectId, 'a');
  assert.deepEqual(h.reads.map(({objectId}) => objectId), ['root', 'a', 'b', 'a', 'a']);
  assert.equal(h.shell.navigationState().canForward, true);
});

test('navigation: a state query after real Compositor publication cannot erase the pending transition ledger', bounded, async t => {
  for (const operation of ['refresh', 'back', 'append']) {
    let observing = false;
    let publications = 0;
    const h = harness(t, {async afterPresent(viewId, descriptor) {
      if (!observing) return;
      publications += 1;
      assert.equal(h.actualCompositor.liveView(viewId).presentationDescriptor, descriptor,
        'the real Compositor has published, while its caller has not settled to the shell');
      assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false},
        'a pending own descriptor is not a completed shell receipt');
      await h.edit();
      assert.equal(h.dispatches.at(-1).context.versionToken, null, 'no token is published in the completion gap');
    }});
    for (const id of ['root', 'a', 'b', 'c']) h.put(ref(id));
    await h.shell.openWorkspace(ref('root'));
    await h.shell.selectObject(ref('a'));
    await h.shell.selectObject(ref('b'));
    await h.shell.goBack();
    assert.deepEqual(h.shell.navigationState(), {current: ref('a'), canBack: true, canForward: true});
    observing = true;
    const result = operation === 'refresh' ? await h.shell.inspectSelected()
      : operation === 'back' ? await h.shell.goBack() : await h.shell.selectObject(ref('c'));
    observing = false;
    assert.equal(publications, 1);
    const current = {refresh: 'a', back: 'root', append: 'c'}[operation];
    assert.equal(result.subject.objectId, current);
    assert.deepEqual(h.shell.navigationState(), {
      current: ref(current), canBack: operation !== 'back', canForward: operation !== 'append',
    });
    const backwards = {refresh: ['root'], back: [], append: ['a', 'root']}[operation];
    for (const id of backwards) assert.equal((await h.shell.goBack())?.subject.objectId, id);
    assert.equal(await h.shell.goBack(), null);
    const forwards = operation === 'append' ? ['a', 'c'] : ['a', 'b'];
    for (const id of forwards) assert.equal((await h.shell.goForward())?.subject.objectId, id);
    assert.equal(await h.shell.goForward(), null, 'traversal moved once; no duplicate visit was appended');
  }
});

test('navigation: external replacement, close or selection mismatch in the publication gap still fences completion', bounded, async t => {
  for (const interference of ['replace', 'replace-and-restore', 'close-and-reopen', 'selection-and-restore']) {
    let observing = false;
    const h = harness(t, {async afterPresent(viewId, descriptor) {
      if (!observing) return;
      assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false});
      if (interference.startsWith('replace')) {
        await h.actualCompositor.presentOn(viewId, {...descriptor,
          parameters: {...descriptor.parameters, fields: {title: {kind: 'text', value: 'external'}}}});
      } else if (interference === 'close-and-reopen') {
        await h.actualCompositor.closeView(viewId);
      } else {
        h.selectionModel.select(ref('c', 'another-image'));
      }
      assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false},
        'a genuinely different descriptor, lost view or selection invalidates the pending operation');
      // Restoring the same descriptor/key must not rescue an operation whose
      // receipt was already invalidated in this very completion interval.
      if (interference === 'replace-and-restore') {
        await h.actualCompositor.presentOn(viewId, descriptor);
      } else if (interference === 'close-and-reopen') {
        await h.actualCompositor.openView({viewId,
          viewDescriptor: {kind: 'canvas', width: 10, height: 10}, presentationDescriptor: descriptor});
      } else if (interference === 'selection-and-restore') {
        h.selectionModel.select(ref('c'));
      }
    }});
    for (const id of ['root', 'a', 'c']) h.put(ref(id));
    await h.shell.openWorkspace(ref('root'));
    await h.shell.selectObject(ref('a'));
    observing = true;
    assert.equal(await h.shell.selectObject(ref('c')), null);
    observing = false;
    assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false});
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, null);
    await h.shell.selectObject(ref('a'));
    assert.deepEqual(h.shell.navigationState(), {current: ref('a'), canBack: false, canForward: false},
      'only a new guarded read starts a fresh ledger after invalidation');
  }
});

test('navigation: queued ref input rechecks its exact source and does not reinterpret an old key', bounded, async t => {
  for (const reopen of [false, true]) {
    const h = harness(t);
    const root = h.put(ref('root'), 'Root', 'root-token', [ref('a')]);
    h.put(ref('a'));
    h.put(ref('b'));
    await h.shell.openWorkspace(root);
    await h.shell.selectObject(root);
    const source = h.compositor.liveView(h.shell.navigatorViewId).presentationDescriptor;
    const handle = h.compositor.surfaceHandleForView(h.shell.navigatorViewId);
    let handler;
    const unbind = h.shell.bindIntents({adapter: {onIntent(fn) { handler = fn; return () => {}; }}, navigator: true});
    t.after(unbind);
    const entered = h.gate();
    const release = h.gate();
    h.readWith(async request => { entered.resolve(); await release.promise; return h.normalRead(request); });
    const refresh = h.shell.inspectSelected();
    await entered.promise;
    const queued = handler({kind: 'activate-item', key: 0}, handle);
    const replacement = {...source, parameters: {...source.parameters, references: [ref('b')]}};
    if (reopen) {
      await h.compositor.closeView(h.shell.navigatorViewId);
      await h.compositor.openView({viewId: h.shell.navigatorViewId,
        viewDescriptor: {kind: 'canvas', width: 10, height: 10}, presentationDescriptor: replacement});
      assert.notEqual(h.compositor.surfaceHandleForView(h.shell.navigatorViewId), handle);
    } else {
      await h.compositor.presentOn(h.shell.navigatorViewId, replacement);
    }
    release.resolve();
    await refresh;
    assert.equal(await queued, null);
    assert.equal(h.reads.some(({objectId}) => objectId === 'a' || objectId === 'b'), false);
    await handler({kind: 'activate-item', key: 0}, h.compositor.surfaceHandleForView(h.shell.navigatorViewId));
    assert.deepEqual(h.shell.navigationState().current, ref('b'), 'new input works without rebinding');
  }
});

test('navigation: renderer failure and close cannot publish a successful history transition', bounded, async t => {
  for (const stage of ['read', 'attach', 'failure']) {
    const h = harness(t);
    for (const id of ['root', 'a', 'b']) h.put(ref(id));
    await h.shell.openWorkspace(ref('root'));
    await h.shell.selectObject(ref('a'));
    const entered = h.gate();
    const release = h.gate();
    if (stage === 'read') h.readWith(async request => { entered.resolve(); await release.promise; return h.normalRead(request); });
    if (stage === 'attach') h.attachWith(async () => { entered.resolve(); await release.promise; });
    if (stage === 'failure') h.fake.failNext('attachPresentation');
    const pending = h.shell.selectObject(ref('b'));
    const rejected = assert.rejects(pending, RendererResourceLostError);
    if (stage !== 'failure') {
      await entered.promise;
      const closed = h.compositor.destroy();
      release.resolve();
      await closed;
    }
    await rejected;
    assert.deepEqual(h.shell.navigationState(), {current: null, canBack: false, canForward: false});
    assert.equal(h.shell._inspectorToken().token, null);
    assert.equal(await h.shell.goForward(), null);
  }
});

test('navigation: token use requires full selection identity and the exact live descriptor, without revival', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('same', 'image-a'), 'A', 'token-a');
  const b = h.put(ref('same', 'image-b'), 'B', 'token-b');
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(a);
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, 'token-a');
  h.selectionModel.select(b);
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, null, 'same objectId in a different image cannot borrow A token');
  h.selectionModel.select(a);
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, null, 'restoring selection cannot revive an observed stale pair');
  h.put(a, 'A fresh', 'token-a-fresh');
  await h.shell.inspectSelected();
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, 'token-a-fresh', 'a new guarded read supplies its token');

  const old = h.descriptor();
  const external = {...old, parameters: {...old.parameters, fields: {title: {kind: 'text', value: 'externally presented'}}}};
  await h.compositor.presentOn(h.shell.inspectorViewId, external);
  let handler;
  const delivered = h.gate();
  h.editWith(() => { delivered.resolve(); return 'edited'; });
  t.after(h.shell.bindIntents({adapter: {onIntent(fn) { handler = fn; return () => {}; }},
    inspector: true, commandId: 'edit-title', commandRouter: h.router}));
  handler({kind: 'edit-field', key: 0, text: 'external edit'}, h.compositor.surfaceHandleForView(h.shell.inspectorViewId));
  await delivered.promise;
  assert.equal(h.dispatches.at(-1).context.versionToken, null, 'same-key external descriptor fails the independent descriptor guard');
  await h.compositor.presentOn(h.shell.inspectorViewId, old);
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, null, 'restoring the old descriptor cannot revive its token');
  h.put(a, 'After replacement', 'replacement-token');
  await h.shell.inspectSelected();
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, 'replacement-token');
});

test('navigation: a held Refresh cannot retain or publish a token across selection or descriptor changes', bounded, async t => {
  for (const change of ['read-selection', 'read-descriptor', 'attach-selection']) {
    const h = harness(t);
    const a = h.put(ref('same', 'image-a'), 'A', 'token-a');
    const b = h.put(ref('same', 'image-b'), 'B', 'token-b');
    await h.shell.openWorkspace(a);
    await h.shell.selectObject(a);
    const old = h.descriptor();
    const entered = h.gate();
    const release = h.gate();
    if (change === 'attach-selection') {
      h.attachWith(async () => { entered.resolve(); await release.promise; });
    } else {
      h.readWith(async request => { entered.resolve(); await release.promise; return h.normalRead(request); });
    }
    const refreshing = h.shell.inspectSelected();
    await entered.promise;
    if (change !== 'attach-selection') {
      await h.edit();
      assert.equal(h.dispatches.at(-1).context.versionToken, 'token-a', 'an unchanged live display keeps its valid token during the read');
    }
    if (change === 'attach-selection') {
      await h.edit();
      assert.equal(h.dispatches.at(-1).context.versionToken, null, 'old pair was cleared before attach, even while selection still matches');
    }
    if (change === 'read-descriptor') {
      await h.compositor.presentOn(h.shell.inspectorViewId, {...old});
    } else {
      h.selectionModel.select(b);
    }
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, null);
    release.resolve();
    assert.equal(await refreshing, null, 'stale completion has no successful presentation receipt');
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, null, 'completion cannot restore the old pair or supply the stale result');
    if (change === 'read-selection') assert.equal(h.descriptor(), old, 'stale read never presented');
    if (change === 'attach-selection') assert.equal(h.shell.navigationState().current, null, 'already-admitted attach is not a current visit');
    h.readWith(h.normalRead);
    h.attachWith(null);
    await h.shell.inspectSelected();
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, change === 'read-descriptor' ? 'token-a' : 'token-b');
  }
});

test('navigation: deferred observation uses its original follow context, not the settling edit context', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('a'));
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(a);
  const followAuthority = {principal: 'follow-reader'};
  const editAuthority = {principal: 'edit-reader'};
  h.readWith(request => ({slots: {title: {kind: 'text', value: request.blockId}}, indexed: [], versionToken: `${request.blockId}-token`}));
  const entered = h.gate();
  const release = h.gate();
  h.editWith(async () => { entered.resolve(); await release.promise; return 'edited'; });
  const editing = h.edit({authority: editAuthority, readBlockId: 'edit-read'});
  await entered.promise;
  const changes = feed();
  const deferred = h.gate();
  h.follow({observe: changes.observe, authority: followAuthority, readBlockId: 'follow-read', onDeferred: deferred.resolve});
  changes.push({imageId: 'img', objectId: 'a'});
  await deferred.promise;
  release.resolve();
  await editing;
  await h.shell.goForward(); // edge operation admitted after the deferred drain
  assert.equal(h.reads.at(-1).authority, followAuthority);
  assert.equal(h.reads.at(-1).blockId, 'follow-read');
  assert.equal(h.descriptor().parameters.fields.title.value, 'follow-read');
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, 'follow-read-token');
});

test('navigation: re-deferral retains origin context and cannot overwrite a newer pending invalidation', bounded, async t => {
  for (const newer of [false, true]) {
    const h = harness(t);
    const a = h.put(ref('a'));
    await h.shell.openWorkspace(a);
    await h.shell.selectObject(a);
    const readEntered = h.gate();
    const readRelease = h.gate();
    h.readWith(async request => {
      if (request.blockId === 'held-read') { readEntered.resolve(); await readRelease.promise; }
      return {slots: {title: {kind: 'text', value: request.blockId}}, indexed: [], versionToken: `${request.blockId}-token`};
    });
    const firstEntered = h.gate();
    const firstRelease = h.gate();
    const secondEntered = h.gate();
    const secondRelease = h.gate();
    let edits = 0;
    h.editWith(async () => {
      edits += 1;
      const [entered, release] = edits === 1 ? [firstEntered, firstRelease] : [secondEntered, secondRelease];
      entered.resolve();
      await release.promise;
      return 'edited';
    });
    const firstEdit = h.edit({authority: {principal: 'edit-one'}, readBlockId: 'edit-one'});
    await firstEntered.promise;
    const originalAuthority = {principal: 'original-follow'};
    const original = feed();
    const deferred = h.gate();
    h.follow({observe: original.observe, authority: originalAuthority, readBlockId: 'original-follow', onDeferred: deferred.resolve});
    original.push({objectId: 'a'});
    await deferred.promise;
    const busy = h.shell.inspectSelected({readBlockId: 'held-read'});
    await readEntered.promise;
    firstRelease.resolve();
    await firstEdit; // original drain is now queued behind busy
    const secondEdit = h.edit({authority: {principal: 'edit-two'}, readBlockId: 'edit-two'});
    await secondEntered.promise;
    const newerAuthority = {principal: 'newer-follow'};
    if (newer) {
      const changes = feed();
      const seen = h.gate();
      h.follow({observe: changes.observe, authority: newerAuthority, readBlockId: 'newer-follow', onDeferred: seen.resolve});
      changes.push({objectId: 'a'});
      await seen.promise;
    }
    readRelease.resolve();
    await busy;
    await h.shell.goForward();
    assert.equal(h.reads.filter(({blockId}) => blockId?.endsWith('follow')).length, 0, 'queued drain re-defers while the second edit is held');
    secondRelease.resolve();
    await secondEdit;
    await h.shell.goForward();
    const expected = newer ? 'newer-follow' : 'original-follow';
    assert.equal(h.reads.at(-1).blockId, expected);
    assert.equal(h.reads.at(-1).authority, newer ? newerAuthority : originalAuthority);
    assert.equal(h.descriptor().parameters.fields.title.value, expected);
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, `${expected}-token`);
  }
});

test('navigation: a follow queued before an edit rechecks the barrier at actual admission', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('a'));
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(a);
  const entered = h.gate();
  const release = h.gate();
  h.readWith(async request => {
    if (request.blockId === 'held') { entered.resolve(); await release.promise; }
    return h.normalRead(request);
  });
  const busy = h.shell.inspectSelected({readBlockId: 'held'});
  await entered.promise;
  const changes = feed();
  const deferred = h.gate();
  h.follow({observe: changes.observe, readBlockId: 'follow', onDeferred: deferred.resolve});
  changes.push({objectId: 'a'});
  await turn(); // drain event delivery's microtasks; the explicit read hold still owns the lane
  const editEntered = h.gate();
  const editRelease = h.gate();
  h.editWith(async () => { editEntered.resolve(); await editRelease.promise; });
  const editing = h.edit({readBlockId: 'edit'});
  await editEntered.promise;
  release.resolve();
  await busy;
  await deferred.promise;
  assert.equal(h.reads.some(({blockId}) => blockId === 'follow'), false);
  editRelease.resolve();
  await editing;
  await h.shell.goForward();
  assert.equal(h.reads.filter(({blockId}) => blockId === 'follow').length, 1);
});

test('navigation: an old-image or stopped deferred follow never reads for the current selection', bounded, async t => {
  for (const action of ['change-image', 'stop']) {
    const h = harness(t);
    const a = h.put(ref('same'), 'A', 'token-a');
    const b = h.put(ref('same', 'other-image'), 'B', 'token-b');
    await h.shell.openWorkspace(a);
    await h.shell.selectObject(a);
    const entered = h.gate();
    const release = h.gate();
    h.editWith(async () => { entered.resolve(); await release.promise; });
    const editing = h.edit({readBlockId: 'edit'});
    await entered.promise;
    const changes = feed();
    const deferred = h.gate();
    const follow = h.follow({observe: changes.observe, readBlockId: 'old-follow', onDeferred: deferred.resolve});
    changes.push({objectId: 'same'});
    await deferred.promise;
    if (action === 'change-image') {
      await h.shell.selectObject(b, {readBlockId: 'new-image'});
      assert.equal(h.descriptor().parameters.fields.title.value, 'B', 'navigation does not wait for the held edit');
    } else follow.stop();
    release.resolve();
    await editing;
    await h.shell.goForward();
    assert.equal(h.reads.some(({blockId}) => blockId === 'old-follow'), false);
    await h.edit();
    assert.equal(h.dispatches.at(-1).context.versionToken, action === 'change-image' ? 'token-b' : 'token-a');
  }
});

test('navigation: awaited edit-error recovery keeps the edit context and clears the separate follow drain', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('a'));
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(a);
  const editAuthority = {principal: 'edit-recovery'};
  h.readWith(request => ({slots: {title: {kind: 'text', value: request.blockId}}, indexed: [], versionToken: `${request.blockId}-token`}));
  const entered = h.gate();
  const release = h.gate();
  const failure = new Error('edit conflict');
  h.editWith(async () => { entered.resolve(); await release.promise; throw failure; });
  let recovered;
  const editing = h.edit({authority: editAuthority, readBlockId: 'edit-recovery',
    onEditError: async (error, {reread}) => { assert.equal(error, failure); recovered = await reread(); }});
  await entered.promise;
  const changes = feed();
  const deferred = h.gate();
  h.follow({observe: changes.observe, authority: {principal: 'follow'}, readBlockId: 'follow-read', onDeferred: deferred.resolve});
  changes.push({objectId: 'a'});
  await deferred.promise;
  release.resolve();
  await editing;
  await h.shell.goForward();
  assert.equal(recovered.parameters.fields.title.value, 'edit-recovery');
  assert.equal(h.reads.at(-1).authority, editAuthority);
  assert.equal(h.reads.some(({blockId}) => blockId === 'follow-read'), false, 'error settlement does not duplicate recovery');
  await assert.rejects(h.shell.selectObject(a, {sourceViewId: 'absent-source'}));
  await h.shell.inspectSelected({readBlockId: 'after-rejection'});
  assert.equal(h.descriptor().parameters.fields.title.value, 'after-rejection', 'a rejected lane job cannot poison the next job');
});

test('navigation: stopping a follow during a held read prevents its late presentation and update', bounded, async t => {
  const h = harness(t);
  const a = h.put(ref('a'));
  await h.shell.openWorkspace(a);
  await h.shell.selectObject(a);
  const old = h.descriptor();
  const entered = h.gate();
  const release = h.gate();
  h.readWith(async request => { entered.resolve(); await release.promise; return h.normalRead(request); });
  const changes = feed();
  const updates = [];
  const follow = h.follow({observe: changes.observe, onUpdate: descriptor => updates.push(descriptor)});
  changes.push({objectId: 'a'});
  await entered.promise;
  follow.stop();
  release.resolve();
  await h.shell.goForward();
  assert.equal(h.descriptor(), old);
  assert.deepEqual(updates, []);
  await h.edit();
  assert.equal(h.dispatches.at(-1).context.versionToken, null, 'a cancelled read cannot leave its prior token eligible');
});
