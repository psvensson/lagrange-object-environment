# Live Theme updates (T5)

T5 connects the existing **authorized Images observation lane** to a single
ThemeResolver traversal and host-native style updates. It does not add a
Theme-specific poller, a second Theme graph, a global CSS/GTK settings store,
or a seventh RendererAdapter lifecycle operation.

## Session lifetime composition

For an opt-in browser Session, use the public `createSessionThemeLifecycle`
from `src/index.js`. Pass its fresh BrowserRendererAdapter, Session, existing
ThemeResolver and synchronous error reporter. The factory creates its own
canonical Compositor; consumers use the returned `compositor`, whose `destroy`
is the same single-flight operation as lifecycle `close`.

```js
const lifecycle = createSessionThemeLifecycle({
  session, rendererAdapter, themeResolver, onThemeError: reportThemeError,
});
try {
  await lifecycle.start({
    selection: {kind: 'catalog-default', imageId},
    authority, blockId: readBlockId,
    openObservation: options => adapter.openObservation({...options, authority, blockId: observationBlockId}),
  });
  // Open views using lifecycle.compositor. Observe lifecycle.done for failure.
} finally {
  await lifecycle.compositor.destroy();
}
```

`done` reports terminal follow completion/failure. `close` additionally awaits
renderer destruction and preserves prior Theme, withdrawal, reporting and
teardown failures. Close aborts following independently of the Compositor's drain
of already-admitted renderer operations. It invokes Compositor destruction immediately to reject
new view operations; only actual renderer teardown waits for follow retirement.
Theme failure withdraws its styles and preserves panes until
the host closes them. The Session and adapter identities cannot be claimed by a
second lifecycle, and a closed lifecycle cannot restart. See the
[Session composition contract](architecture/session-theme-composition.md) for
startup cancellation, reentrant close, error ordering and synchronous callback
requirements. The separate
[NativeStylePort](architecture/native-style-bridge.md) now provides acknowledged
JS-to-GTK scalar dispatch and retirement. The production native viewer uses it
for static catalog application on startup and explicit Refresh. With `--live`,
the authenticated Session shares one remote observation feed across Theme,
Project and selected-object attempts. Explicit Refresh re-anchors the Theme and
awaits the actual GTK receipt. See the [native viewer composition](architecture/native-cluster-viewer.md).

## The only data and authority path

The composition supplies a bound lease opener to each follow. Local activation
binds the actual Images authority and installed observation Block. The read
Block is a separate capability. An authenticated remote Session supplies
`adapter.openObservation` directly and omits authority and both Block IDs.

```js
const themeResolver = createThemeResolver({readObject: adapter.readObject});
const following = await themeResolver.followCatalogDefault({
  imageId, authority, blockId: readBlockId,
  openObservation: options => adapter.openObservation({...options, authority, blockId: observationBlockId}),
  onUpdate: ({tokens}) => renderer.setResolvedTokens(tokens),
  onError(error) {
    renderer.setResolvedTokens(null); // explicit fail-closed withdrawal, not a stock Theme
    reportError(error);              // the product host owns how to surface it
  },
});
try {
  // The view continues to receive authorized Theme updates.
} finally {
  following.stop();
  await following.done;
}
```

For an explicitly selected Theme, use `followTheme({themeRef, ...})` with the
same read context, bound opener and callbacks. The follow handles are transient
and return `{stop, signal, done}`. A failed initial read or failed initial
render rejects the follow start. If retirement also fails independently, the
startup error remains the cause and first member of the reported AggregateError.
Independent failures keep their positions even if they throw the same value.
Observing one rejected lease receipt again during retirement counts once.
Later errors are passed to the required
`onError` callback, then follow terminates. No implicit fallback is attempted.

The resolver acquires the lease **before** issuing the first authorized read.
The adapter anchors the feed, retains metadata changes during that read and
advances the opaque high-water cursor. Local leases each have a private feed.
The local adapter selects the installed observation representation and waits for
the actual authorized anchor (Images validates its own descriptor and ABI).
The server separately performs its pre-listen installation validation; both
use the same target selection and pull implementation. Cancellation prevents
new local admission reads or executor dispatch after a held preparation settles.
Remote leases share the feed of one authenticated connection. The resolver
uses the same `changes` iterable in either case and obtains every token value
from a fresh authorized read.

Only the full authorized traversal owns the private
dependency set: catalog (for catalog-default selection), every Theme in
the inheritance chain, and every DesignToken including shadowed parent
tokens. After an authorized default/ancestor change, the dependency set is
replaced atomically with the newly read graph. Unrelated objects and
future observation kinds do not trigger a Theme reread.

No rendered Theme result exposes the dependency set or authority:
`onUpdate` receives only the immutable `{themeRef,tokens}` and an optional
metadata-only Change. The Change **does include an opaque observation cursor**
from the existing Images contract; callers must not inspect, parse or derive
ordering information from it. The renderer receives only the scalar tokens.
Both explicit and catalog paths use the same `resolve` traversal semantics.
Invalid/denied/missing reads fail explicitly; the lower error identity is
preserved and no CSS or GTK pane is restyled to a guessed stock value.

## Updating existing views, not rebuilding them

Browser: `BrowserRendererAdapter.setResolvedTokens(tokens|null)` is a
**concrete host-side control**, not one of the six RendererAdapter operations.
The DOM realizer validates the complete array first and reuses the same
style node and CSS properties on existing roots. Null removes only its
own properties and style node. No view handle, user-edited field value,
focus, intent binding, or Component/GLB surface is replaced.

Native Linux: `LinuxRendererAdapter.set_resolved_tokens(Some(&tokens))`
or `set_resolved_tokens(None)` is the analogous host-side control. Existing
GTK panes retain their widget tree and a single per-widget CssProvider, whose
CSS data is updated in place. Removal withdraws that provider only; no
global `StyleContext::add_provider_for_display` is used. Styles for other
adapter instances are untouched. The six-operation
`RendererAdapterOps` trait remains unchanged.

Across the native JavaScript-owner boundary, use the separate asynchronous
`nativeStyle.setResolvedTokens(tokens|null)` control and await GTK completion.
`nativeStyle.retire()` immediately fences admission, cancels queued apply or
withdrawal, and waits only for an already claimed native call. It shares the
renderer host's existing FIFO/pump and admits one style request at a time. It
does not choose a Theme, observe Images or automatically withdraw on failure.

ThemeResolver does **not** call either host API directly; the composition
callback above is the explicit bridge. A failed Theme resolution can be
reported to the user and withdrawn by that callback without inventing
a second appearance source.

## Guarantees and limits

The resolver observes `lease.done` immediately, including during startup. An
independent failure or unexpected end interrupts a held traversal or callback.
The follow stops an admitted lease and joins its receipt on every exit. If
cancellation wins during acquisition, the stopped handle's `done` also owns
retirement of a late handoff. Canonical adapter acquisition settles promptly on
abort even when an underlying Images call is still running.

A `stop()` during an in-flight uncancellable Images read ends the follow
without initiating another render; a late read cannot publish a stale
Theme. A render already started by a host callback must be bounded or
cancellable by that host: the resolver cannot undo an arbitrary async
renderer side effect. The browser setter and GTK-local setter are synchronous
after validation. The cross-thread NativeStylePort provides explicit retirement
for its asynchronous dispatch; a native composition must request that fence
independently of any guest/Compositor drain.

The observation lane filters events by the read authority. **A grant
revocation itself need not emit an invalidation**; a revoked object may
become invisible to that feed. Denial is detected on a subsequent visible
invalidated read, an explicit refresh or a new follow. Therefore this
is not an instantaneous revocation-notification mechanism. No polling
outside the existing authorized observation lane is added to fake that
guarantee. Likewise, the multi-object traversal is sequential, not
an atomic snapshot across unrelated writes; later invalidations converge
it to the current authorized graph.

Tests: `test/theme-follow.test.js` supplies deterministic adversarial
events, start-window races, shadowed-token dependencies, current-catalog
retargeting, denial and cancellation. `test/theme-resolver.integration.test.js`
executes a real Images observation binding to prove edits reach authorized
Theme values. The production browser and GTK tests exercise live host
style changes, style removal, malformed input atomicity, stable identity
and unchanged action payloads. `hosts/linux/tests/native_style_port.rs` also
executes the real authorized portable Images follow through the actor/GTK
bridge, including causal denied-dependency withdrawal, and holds native requests
across retirement. Its explicit mock storage is not a remote-cluster proof.

Per-principal EnvironmentProfile selection, richer editing and measured distributed
Lagrange cluster use remain separate acceptance milestones.
