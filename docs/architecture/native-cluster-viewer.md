# Native Project viewer

`lagrange-host-linux view` opens the on-screen Project and inspector. The binary’s default
command remains the GLB offscreen driver; there is exactly one binary target.
The viewer connects to the authorized application read service from ADR 0017.
The service deployment attaches to Images and owns authentication/grants; the
native host never selects a Block, issues authority, provisions data or spawns a
Node bridge.

The authenticated text mode edits one declared field through the same shell and
CommandRouter as other inspectors. Open a writer against an existing v3 service
that admits the parsed application, then open a separately credentialed live
reader. Supply the actual service origin, image ID, Project ID and private
credential-file paths.

```sh
lagrange-host-linux view --live --edit-text --endpoint "$ENDPOINT" \
  --image "$IMAGE" --project "$PROJECT" --member application/text --credential-file "$EDITOR_FILE"
lagrange-host-linux view --live --endpoint "$ENDPOINT" \
  --image "$IMAGE" --project "$PROJECT" --member application/text --credential-file "$READER_FILE"
```

Press Enter in the native field to submit its displayed version. The writer
rereads the authoritative value on success or conflict. The reader observes
commits without Refresh. The last edit receipt stays visible through passive reads
that still disclose the same subject, slot and text. A new visit, explicit Refresh
or a different disclosure withdraws that feedback. A lost response leaves the outcome unknown. Return to
the edited object and click Refresh for a fresh authorized read before choosing
whether to submit another edit. Navigation and passive updates keep the write
blocked.

When a read or Theme failure first disables a pane, the GTK host discards pending
commands from the previous state. A subsequent status update reporting failure
preserves a Refresh the user requested after seeing that failure. Closing the
viewer retires pending commands.

## Process locale and diagnosis

The executable's synchronous `main` owns process-locale initialization before
logging, Tokio construction, GTK, transport, or actor workers. It first selects
the user's categories through `setlocale(LC_ALL, "")`, overrides only
`LC_NUMERIC` to `C`, and calls GTK's pre-initialization
[`disable_setlocale`](https://gtk-rs.org/gtk4-rs/stable/0.9/docs/gtk4/fn.disable_setlocale.html)
API. GTK therefore cannot reset the numeric category when the viewer opens.
Character handling, translated messages, dates, and other nonnumeric categories
retain the user's environment selections, including per-category overrides.
Unsupported locale selections fail explicitly before workers or GTK are created.
No production code changes the process locale afterward.

This ordering matters because the pinned QuickJS JSON number scanner uses libc
`strtod` on the remaining input. A comma-decimal locale can corrupt the first
element of `[0,1]` while preserving its length, and truncate dot-decimal fractions.
Setting locale inside an async Tokio main body would already be too late: the
runtime starts its workers before that body. The current bootstrap remains
private to the existing binary; neither the actor nor a renderer decides locale
policy. Library test harnesses that bypass executable main retain their own
test-only environment guards.

`lagrange-host-linux check-locale` is a fixed, no-argument support command for
diagnosing a direct native launch. It uses the same process bootstrap, initializes
the real GTK display, observes libc state, and evaluates numeric JSON through the
ordinary JavaScript actor. It requires a display (Xvfb is sufficient), creates no
viewer or read-service connection, and requires no credentials. It emits one JSON
record with `protocol: "native-locale-check/v1"`:

| Field | Observed value |
| --- | --- |
| `beforeGtk`, `afterGtk` | Effective `numeric`, `ctype`, `messages`, and `time` category names; `decimalPoint`; the localized `monday` name from libc. |
| `json.array` | The actual result of `JSON.parse('[0,1]')`. |
| `json.fractions` | The actual result of `JSON.parse('[1.5,-2.75,6.25e-2]')`. |

The command reports observations rather than substituting expected numbers. GTK,
evaluation, result-decoding, or shutdown failure exits nonzero; even an evaluation
or decoding error drains and joins the actor before returning. This support mode
adds no probe to the ordinary viewer and does not change its exact ready record.

`native_viewer.rs` requires an installed, active `sv_SE.UTF-8` locale. Actual
executable children prove both hostile `LC_ALL` precedence and preservation of a
separate `LC_TIME=C` selection, compare the numeric results to Rust expectations,
and require the same categories before and after GTK. The ordinary `view` child
also selects only the requested root member under Swedish locale. It must complete
the independent fixture's exact seventeen catalog/Theme/token reads followed by
Project/root, map the window, and exit cleanly. `host_runtime_structural_guard.rs` guards
the synchronous first-statement bootstrap and its single owner, including controls
that remove, delay, comment out, quote, or condition the call. CI generates the
locale explicitly; an unavailable locale is a failure, never a skipped proof.

## Authenticated live viewing

`view --live` opens an authenticated v2 Session. The viewer obtains its principal
from the service handshake before constructing a Session. Its remote
ImageClientAdapter owns one feed. SessionThemeLifecycle, ProjectBrowser and
EnvironmentShell each acquire a lease before reading their initial state.
The static viewer uses the v1 protocol when the operator omits this option.

Native viewer composition owns the order of the user operations and status
updates. It awaits the GTK acknowledgment of the initial Theme, the Project
presentation, and selected follow readiness before admitting the optional
`--member` gesture. Refresh stops and joins the Theme attempt and reruns the
authorized catalog read. It rereads a healthy Project and selection on their
existing leases. When a follow fails and retires successfully, Refresh can
acquire its replacement. A stopped Project generation for the same live subject
reuses its surface. A native style, renderer, independent retirement or terminal
identity failure ends the Session. Close can interrupt the initial handshake.

Each native attachment acknowledges the actual adapter realization epoch as a
decimal string. A transient bridge lookup pairs this receipt with the exact
descriptor and handle, and clears it when detach or destruction begins.
The window checks a queued gesture before dispatch. The guest checks the epoch
again when resolving its descriptor-local key and when the shell admits the
selection. The initial member uses the same checks. Theme-only changes retain
the realization. A completed Project or inspector replacement mints a fresh epoch.

The guest publishes versioned snapshots of readiness, current location and
navigation availability through one coalescing status channel. The GTK thread
keeps pumping during a command and while idle. Only a command completion can
clear its busy flag. A newer failure takes precedence over an earlier ready
receipt. Live rereads use the shell's refresh transition and preserve visits.

## Static viewer assembly

`native_viewer/session.js` embeds the existing ImageReadConnection, remote
ImageClientAdapter, registries, ThemeResolver, ProjectBrowser, ObjectNavigator,
selection, EnvironmentShell and Compositor. The only Images entry is the pinned
public portable-runtime artifact, used for its canonical reference helper.
Synchronous assembly retains one composition before the first asynchronous read.
Startup and explicit Refresh resolve the image's actual `environment/catalog`
default through ordinary remote object reads, then await NativeStylePort's GTK
acknowledgment before Project/inspector work. The server selects authority and
the read Block for each request; the viewer supplies neither.

The configured Project and the already-supported empty inspector open only after
that acknowledgment. Catalog dependencies are read, but no Project member is
selected/read unless a GTK action or explicit `--member` requests it. A requested
member survives recoverable initial failures until its ordinary activation
completes. Activation uses the existing shell binding and completed presentation
work; it performs no Theme traversal.

Back and Forward use the shared shell's
[bounded object history](object-navigation.md). It retains at most 64 ordinary
reference identities and freshly rereads the adjacent target under the service's
current authorization. Project member and inspector-reference activations enter
that history; the Project container and delegated semantic class/method targets
do not. New distinct visits discard the Forward branch, while Refresh and an
adjacent duplicate activation preserve it. Refusals are completed pages at the
attempted identity, never a cached success or a silently skipped visit. Pins are
explicitly unsupported until Bead `lagrange-object-environment-eqq` supplies the
historical-read contract. A pinned activation reports the existing recoverable
read-failure status without reading the previous selection; Refresh repairs the
same composition after the data is corrected.

The production toolbar emits direction-only commands. After completed work the
actor returns the shell's `{current, canBack, canForward}` snapshot alongside the
existing handles. Rust validates the closed envelope and displays plain image
and object labels; it owns no target stack, cursor, authority or cached records.
An empty inspector reports `No object selected.` with both directions disabled.
While reading, directions are disabled and the last completed location stays
visible. Recoverable nonready outcomes and close clear the location and disable
both directions. A later result cannot revive closed input. Back/Forward make
only the selected object read, without Theme/Project refresh or prefetch.

`LinuxRendererAdapter` owns stable GTK containers, mounting, replacement and
teardown. Each realization captures its opaque surface handle and immutable
epoch in a plain-intent sink. `semantic_gtk` owns the controls and emission, and
disables the sink when a realization is dropped. Existing test users retain the
default inspection buffer. Neither the adapter nor the host decodes item keys
into references or makes authorization decisions.

Semantic clicks, Back, Forward and Refresh enter one GTK-owned FIFO with capacity
32. Exactly one operation is sent to the non-GTK worker at a time. After it completes
through rendering, the GTK owner checks the next intent's realization epoch;
a queued old event cannot select a different target under a reused key on the
same surface. Excess input is dropped without a worker backlog. The GLib callback
processes at most 64 native host requests (renderer operations or scalar style
dispatches) and never recursively iterates the main context while borrowing the
host. The worker and JavaScript owner never touch GTK.

After Theme acknowledgment, Refresh uses ProjectBrowser's current active-subject
query to open or refresh the Project, then the shell's current-selection reread.
Missing, denied, malformed or unavailable Theme data first awaits explicit null
withdrawal, reports `Theme cannot be read or is invalid. Use Refresh to retry.`,
and performs no Project/selection read. Initial Theme failure presents no semantic
pane; later failure preserves the existing handles and disables stale interaction.
A failed Project read has its separate fixed read-failure status. Both outcomes
retain the same composition and style lifetime for explicit Refresh. Browser and
Compositor queries remain authoritative for view state; there is no replacement
view map or restart of a retired control. Object read refusals during ordinary
navigation use existing unauthorized/unavailable presentations. Writable
capability lists are empty. No observation, writes, compiler or native E5/E6
acceptance is claimed.

The actor also has a separate `__viewerStyle` control supplied by
[NativeStylePort](native-style-bridge.md). It can acknowledge already resolved
scalar application/withdrawal on GTK without changing the six renderer methods.
The production composition passes only resolver scalars or explicit null to this
control. It performs no remote observation: server edits and revocation affect
appearance on the next explicit Refresh. Native Session identity/follow adoption
and profile selection remain separate work; no personal Session is fabricated.

Shutdown stops input admission, retires native style admission and closes the
native network transport before waiting for JavaScript. Queued style apply or
withdrawal is cancelled even if the guest cannot progress. Recoverable read and
Refresh failures retain the live style control. Style apply/withdrawal rejection,
canonical renderer resource loss, actor/evaluation failure and malformed operation
results are terminal. Their failure status survives successful teardown and makes
the process exit unsuccessfully. GTK keeps pumping teardown operations while the
actor applies its existing five-second whole-drain policy. The CLI retains an independent
eight-second process ceiling even after GUI/actor cleanup, because OS DNS can
outlive HTTP cancellation and block executor destruction. Incomplete shutdown
exits 1 with a fixed message. The
[actor's ready-job drain](../../hosts/linux/src/js_env/actor.rs) also observes
that whole-drain deadline between bounded batches (Bead `c4g`). A continuously
replenished Promise-job chain is abandoned at the deadline with
`AbandonedReadyJobs`, or `AbandonedInFlightAndReadyJobs` when both kinds of work
remain. Non-returning synchronous JavaScript still cannot be preempted by this
pump; that separate limitation remains Bead `fls`.

`native_read_transport.rs` tests transport mechanics; `native_viewer.rs` drives
real GTK controls and launches the actual existing binary against scripted HTTP.
Its navigation controls require conflicting fresh values, denial/missing pages,
branch truncation, Refresh preserving Forward, relative FIFO order, stale epochs,
pin refusal/recovery and immediate close during a held Back request. The separate
closed-result test refuses missing or malformed navigation data. Existing locale
children still require exactly seventeen Theme reads followed by Project/root;
navigation adds no startup reads or ready-marker fields.
Those fixtures do not establish Images authorization or cluster integration.
Development acceptance under Bead `spo` uses the explicitly admitted Lagrange
source through the same supervised three-process launcher as the interactive
demo. It requires real image installation, the mapped executable, the production
native action journey, actual authorization/revocation and independent unchanged
records/history. Its automatic source-development CI gate is separate from the
original published-package obligation under `8dh` and `llh`.

The original package proof retains its pinned package and historical Images
identity in the explicitly invoked manual workflow. That package remains blocked
before image creation; source success cannot discharge its acceptance. The
source local research journey passed at PR #116 head `64c8d17` with canonical
seed readiness, real Images installation, the mapped CLI, native navigation,
denial and revocation, independent unchanged records/history, source
re-admission and clean closure. Ordinary checks passed at that head after one
Node-job retry. Subsequent heads must pass their own required exact-head gates
before merge.
See [the accepted source record](native-cluster-acceptance.md#first-accepted-local-research-journey-2026-11-29)
for exact identities, timings, evidence and proof limits. No mock or fixture
result counts as either live journey.
