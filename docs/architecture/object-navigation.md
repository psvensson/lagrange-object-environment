# Shared object navigation

`EnvironmentShell` owns the generic inspector's transient navigation history and
the interaction between selection, authorized object reads and presentation.
`SelectionModel` still owns semantic selection, `ObjectNavigator` owns fresh reads
and their unauthorized/unavailable presentations, and `Compositor` owns view
liveness, focus and renderer completion. History adds no renderer operation,
image operation, durable object, Session field or authority policy.

## Visits and current location

The shell retains at most 64 visits. Each is a frozen ordinary reference containing
only `kind`, `objectId` and an optional string `imageId`. Identity uses
`SelectionModel.selectionKey`, including the distinction between an absent and an
empty image ID. There are no records, labels, descriptors, tokens, authority,
read bindings, callbacks or renderer handles in a visit.

`goBack({authority, readBlockId})` and `goForward` choose the adjacent visit when
their work enters the shell's existing reread lane. Each makes a fresh authorized
read using that call's context. They return the completed inspector descriptor,
or `null` at an edge or when the current display is no longer live. The frozen
`navigationState()` result has exactly `{current, canBack, canForward}`. `current`
is a ref description, not a requested destination or a permission assertion.

`openWorkspace` seeds its root after both initial views open, without selecting
the root or issuing another read. An externally opened empty inspector has no
visit. A distinct ordinary activation appends after presentation completes and
discards Forward entries; adjacent duplicate activation and Refresh still reread
but preserve the branch. A nonadjacent revisit is another visit. Back and Forward
move only after presentation completes and never append or skip a visit.

Denied, missing and ordinary operational read failures are completed visits to
explicit failure presentations. They clear the edit token and remain navigable.
They never restore cached readable content. Renderer errors propagate through the
canonical owner and cannot commit a successful visit. The current display is
proved by one private receipt containing its exact descriptor and reference key;
an absent, lost or externally replaced inspector invalidates that receipt and
history availability. A subsequent fresh shell display starts a new ledger.
An external selection followed by `inspectSelected` also starts a new ledger if
it displays a different identity; unobserved external selections are not visits.

One private in-flight presentation receipt distinguishes the shell's own pending
descriptor from an external replacement. Compositor may publish that descriptor
before its completion reaches the shell. A state query in that interval withholds
the current receipt and direction flags without erasing the ledger needed for
guarded completion. Tokens remain unavailable. An observed different descriptor,
lost view or selection mismatch still invalidates the pending operation; restoring
the descriptor or selection afterward cannot rescue it.

Project member activation resolves the current canonical Project descriptor
through `ProjectBrowser`. The resulting ordinary ref is a visit; the Project
container is not. Retargeting a member does not rewrite an earlier visit's object
identity. Delegated semantic targets retain their consumer-owned activation
route and do not enter generic object history. There is no separate language
history or claim of historical object reads. Pinned refs are explicitly refused
by `UnsupportedNavigationTargetError` before mutation or a read. The lower
`ObjectNavigator` API is unchanged; historical/pinned navigation remains Bead
`lagrange-object-environment-eqq`.

## One lane and current tokens

Public selection, Refresh, Back/Forward, workspace opening, observation rereads
and deferred observation drains enter one inspector lane in arrival order. Private
already-admitted helpers never call a public queued method. Edit dispatch and
its success/error callbacks, and delegated semantic activation callbacks, remain
outside this lane because they may await a shell reread. Rejected work does not
poison later operations.

A selected-object read checks the full selection key and the live descriptor
before re-presentation and after its completion. An external selection or
descriptor change suppresses stale completion. Already-admitted renderer work
cannot be rolled back by the shell; a stale attach publishes no current receipt
or token. The initial root display keeps its distinct no-selection behavior.

Inspector edits receive an opaque token only when the exact descriptor supplied
by the edit handler is still the descriptor named by both the current receipt and
`Compositor.liveView`, and its subject and semantic selection have the same full
key. An observed mismatch clears the old association, so restoring an earlier
selection or descriptor cannot revive it. A same-identity Refresh may retain a
valid token during its read; the association is cleared before any replacement
attach and on failed or stale completion. Token-free mutation refusal remains
with the Command/adapter owner.

`followSelected({imageId, openObservation, authority, readBlockId, signal,
onUpdate, onError, onDeferred})` opens one image-wide observation lease per
shell. Composition binds observation authority to the opener and supplies the
inspector's read context separately. The frozen handle has stable `ready`,
`stop` and `done` members. Start it and await `ready` before selecting an
object. Starting with an existing selection first acquires the lease, then
rereads the subject current at admission to the navigation lane, under the
follow's own read authority. This preserves the visit even when another
navigation was queued ahead of startup.
Matching changes trigger fresh reads. The update callback receives the actual
admitted descriptor and original change while the descriptor is still current.

Stop, replacement and external cancellation fence the generation immediately.
A queued follow is removed from the lane even while foreground work remains
held. A held follow navigator read gives up the lane and its original paired token. A read
deferred behind an edit has yet to acquire the token and leaves it usable.
A late lower result has no effect on a subsequent selection. An admitted
renderer operation or callback runs to settlement. `stop()` returns `done`,
which joins those operations and lease retirement. Stopping during startup
rejects `ready`. Independent lease failure, unexpected exhaustion and callback
failure reach the current follow's error channel and reject `done`.

The inspector edit count defers self-observation while edits are
in flight. Its one pending observation now retains the originating follow's ref,
full key, authority, read binding and abort signal. The success drain uses that
context, never the context of the edit that happened to settle last. Queued work
checks the edit barrier again at admission and may re-defer without overwriting
a newer pending invalidation. Stopped follows and stale identities do not read or
publish. An edit error's explicitly offered recovery reread instead uses that
edit's context and clears the deferred follow read, preserving the existing
single-recovery rule. A failed deferred drain terminates and reports to its
originating follow independently of the edit result or further feed events.

Queued ref activation rechecks the original live source descriptor before
selection. Renderer intents re-use their emitted handle only for that invocation's
`viewForSurfaceHandle` lookup; direct callers re-use `liveView(viewId)`. No key is
reinterpreted against a new descriptor, and bindings retain no handles.

`test/environment-navigation.test.js` exercises history, fresh contexts,
identity/descriptor guards, held reads and attaches, source replacement, close,
and conflicting follow/edit contexts through the real shared owners. The existing
EnvironmentShell runtime integration also requires fresh-authorized Back/Forward
refusal and changed-data rereads. Native control and live-source acceptance are
separate proof surfaces; shared tests alone do not establish those journeys.
The publication-gap controls call `navigationState` from an awaited completion
wrapper around the real Compositor, before returning to the shell. They distinguish
own Refresh/traversal/append completion from external replacement, close and
selection changes in the same interval.

## Native controls

The production Viewer sends only Back/Forward directions through its existing
32-command FIFO and single actor operation. The shell alone chooses the target
when each direction runs. GTK displays the completed navigation snapshot beside
the inspector and disables directions while reading; it does not keep a second
ledger or interpret item keys. Ordinary widget activations retain the existing
realization-epoch fence even when queued behind a traversal. The native result
envelope is closed data: malformed or missing navigation state remains a terminal
actor-result failure, not a default empty success.

The actual GTK proof in `hosts/linux/tests/native_viewer.rs` uses production
buttons, the connection/actor/shell path and conflicting HTTP records. It retains
catalog/locale startup assertions and tests close while a Back response is held.
The separately executed `native_cluster.rs` source journey uses the same controls
against real Images, compares displayed identity/content to the independent
snapshot, and requires fresh Back and Forward denials after actual revocation.
The parent still compares complete public records/history and requires clean
owned closure; scripted HTTP alone cannot establish that source acceptance.
