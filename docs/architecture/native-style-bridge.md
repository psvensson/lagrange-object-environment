# Acknowledged native scalar style bridge

`NativeStylePort` (`hosts/linux/src/js_env/native_style_port.rs`) owns the
interaction from a JavaScript host style request to GTK application or
withdrawal. Bead `0k7.5` supplies this bridge. Native viewer composition now uses
it for static image-catalog selection on startup and explicit Refresh (top.1).
The [Session Theme lifecycle](session-theme-composition.md) also consumes the
bridge for live native attempts. The viewer selects that composition with `--live`.

The bridge accepts only an already resolved scalar token array or explicit null.
`ThemeResolver` owns all reads, authorization context, inheritance and following.
`LinuxRendererAdapter` and `gtk_theme` own complete token validation and GTK
appearance. The bridge owns envelope admission, bounded request custody,
acknowledgment, error projection and retirement. It selects no palette, stores no
Theme graph and introduces no Session identity or lifecycle implementation.

## Separate control, one execution queue

`install_native_style_control` installs a frozen guest object alongside the
existing six-method RendererAdapter:

```js
await nativeStyle.setResolvedTokens(resolved.tokens);
await nativeStyle.setResolvedTokens(null); // explicit withdrawal while live
await nativeStyle.retire();                // terminal admission fence
```

Both methods return observed Promises. Successful setting means GTK completed
the existing scalar setter, not that the request entered a queue. Repeated guest
`retire()` calls return the same Promise. Installed objects capture their actual
native functions; installing another control in the same actor cannot redirect
an earlier object through mutable global function names.

The guest wrapper distinguishes raw null from a raw array before serialization.
Wrong outer values, thrown/circular serialization and arrays whose `toJSON`
changes the outer shape reject. A separate withdrawal bit crosses with the JSON:
serialized null can never turn an apply request into withdrawal. Rust admits at
most 16 KiB of JSON before parsing and retains at most one queued or applying
style request. A concurrent second request rejects `busy`; there is no waiting
list, replacement, implicit retry or token cache. The existing GTK validator
alone checks the complete fifteen-token vocabulary and values.

`RendererPortHost` retains one FIFO and one GTK-thread pump. Its private
`HostRequest` envelope distinguishes a six-operation `RendererOp` from a style
dispatch. Style requests consume the same pump budget and preserve order with
renderer requests; no second channel, worker or scheduling policy appears.
An acknowledged style followed by attach uses the adapter's existing transient
appearance for the new pane. In-place updates preserve widget identity, typed
text, focus, descriptors and ordinary intent payloads.

The JavaScript actor suspends on a oneshot without blocking its execution owner.
GTK never touches QuickJS, and native host functions never await an actor command
from inside its runtime lock. No state mutex spans a GTK call or acknowledgment.

## Custody and retirement

Rust `NativeStyleControl::set_resolved_tokens_json` registers and enqueues at
invocation, before polling its returned future. `retire()` likewise closes
admission synchronously, even if its future is dropped. Host clones share the
same ledger and terminal retirement result; a retired control never reopens.

| Work at the retirement fence | Result |
| --- | --- |
| Idle | Close admission and settle retirement. |
| Queued | Remove the payload immediately, reject the setter as `closed`, and settle retirement without GTK progress. The queued marker becomes a no-op. |
| Already claimed by GTK | Close admission immediately, let the synchronous call finish with its actual result, then settle retirement. |
| Host or claimed execution lost | Reject outstanding work and retirement as `unavailable`; never leave a reusable busy control. |

Claiming the queued request under the ledger lock is the application
linearization point. Retirement winning first prevents that call entirely.
A call that already claimed may finish before retirement settles; the bridge
cannot roll it back. After retirement settles no style work can start or remain
in flight. Retirement does not itself withdraw an already applied style or
destroy widgets. The composition requests null while live when withdrawal is
appropriate; Compositor still owns renderer destruction.

A dropped setter response future is checked before GTK claims it. Its queued
request is discarded, but its admission slot is retained until the marker is
consumed, preventing repeated abandoned requests from accumulating a backlog.
Dropping an external `eval_async` waiter alone is not equivalent to cancelling
the guest operation. The native viewer's independent host fence covers closure
even when the guest cannot progress. A GTK-local completion guard makes an
unwound/lost execution acknowledgment terminally unavailable.

## Error surface

Guest failures are `Error` objects named `NativeStylePortError`:

| Code | Meaning |
| --- | --- |
| `closed` | The control was retired before this call could apply. |
| `busy` | One style operation already has custody. |
| `invalid-input` | Raw/serialized envelope or size is invalid; no GTK dispatch. |
| `apply-failed` | The real GTK validator/setter failed; its safe diagnostic is retained. |
| `unavailable` | The host/channel or claimed acknowledgment was lost. |

Envelope and host-loss diagnostics are fixed and disclose no token values.
Malformed complete token sets fail atomically in the existing GTK validator.
The previous appearance remains until a live composition explicitly replaces
or withdraws it. Retirement retains its own result, not prior setter failures;
each failed setter remains observable through its original Promise.

## Three distinct close points

Native viewer `request_close` immediately invokes the host's `retire_styles`
before signalling its worker, alongside the existing input/network fence.
Worker startup/terminal cleanup, stopped cleanup and Drop delegate to the same
idempotent control before teardown. Recoverable read/Refresh failures do not
retire a live control or add a retry policy.

Raw `Compositor.destroy()` immediately closes logical view admission and drains
already admitted view operations. During that drain the style control remains
live unless its owner explicitly retired it. The Compositor is unchanged.
When it eventually invokes renderer `destroyAll`, the port synchronously retires
style admission before enqueueing destruction. Direct Rust `destroy_all()` has
the same invocation-time fence; polling its future is not required to fence or
enqueue. Destruction never waits before entering the shared FIFO. Ordinary
renderer operations keep their existing behavior after DestroyAll, but a fresh
style lifetime requires a fresh host/control.

The production viewer installs the separate control as `__viewerStyle` and
connects these retirement paths. Its retained composition resolves the actual
image catalog through ordinary remote reads and awaits apply/withdrawal before
reporting an operation result. Recoverable initial catalog/Project failures keep
that composition until terminal teardown. The explicit `--live` mode supplies
the acknowledged native control to the canonical Session Theme lifecycle. That
owner stops the current attempt, joins retirement and coordinates destruction
of the same Compositor used by both panes. Browser compositions continue to
supply their synchronous style setter.

The live host supplies a private predicate for queued setter refusals minted by
that exact control. An independent failure with identical error fields remains
terminal across the host and guest close fence.

## Primary proofs

`hosts/linux/tests/native_style_port.rs` runs real guest JavaScript through the
actor, shared queue and GTK adapter. It holds the pump to distinguish enqueue
from acknowledgment while a separate actor push remains responsive; verifies
actual foreground, stable pane/entry/focus and typed text; exercises raw-value
marshalling and GTK validation failures; and holds apply and withdrawal across
guest/host retirement. It separates a held Compositor drain from DestroyAll's
later fence, checks invocation-time direct Rust destruction, captured-function
isolation and host disappearance. Pure ledger tests in the owner hold a claimed
execution lease across retirement and cover lost acknowledgment/capacity.

The test-only `support/native-theme-bridge.js` composition uses the pinned public
portable Images entry over explicit mock storage, real read/observation
bindings, ImageClientAdapter and ThemeResolver. An ordinary token edit must
reach GTK through the awaited bridge. Retargeting an already-followed readable
Theme to a denied token causes an authorized invalidation and real refused
reread, then explicit null withdrawal. No synthetic revocation notification or
second observer is used. Public-entry auditing prevents private/sibling imports.
This is bridge evidence, not remote cluster following or native Session T6.

`native_viewer.rs` also holds a queued style withdrawal across actual window
close while a guest read is held, and proves a recoverable Refresh failure keeps
the same control usable. The native CI ledger runs the bridge under Xvfb before
the full artifact-only native suite. Browser/session and existing six-operation
renderer regression gates remain required.
