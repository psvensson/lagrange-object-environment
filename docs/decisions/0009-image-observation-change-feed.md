# ADR 0009: Live observation is a pull-based change feed owned by the image adapter

## Status

**Amended** — the *full-record / raw-history / numeric-revision-cursor* half of this ADR is superseded
for the authorized feed by lagrange-images [ADR 0070] (`image-observation-binding/v1`). ADR 0009's
boundary and ownership decisions stand unchanged: the `ImageClientAdapter` owns observation end-to-end,
the seam is pull-based and async-iterable (no push), and receiving a Change confers no authority. What
changed is the *content* of the feed: for restricted principals the feed is a **metadata-only
invalidation** (`{type, kind, objectId, cursor}` — identity + kind + opaque cursor, **never** the
record payload, **never** a global revision), and state is re-read via the authorized `readObject`
seam. Top.4 Slice A adds bounded fanout for an explicitly authenticated remote
connection. Slice B1 adds private local leases and makes bound lease acquisition
the live Theme port on both adapters. ProjectBrowser uses the same port for Project generations, and EnvironmentShell uses it for the selected inspector object.

## Context

Live presentations need to know when the image objects they show change. The obvious design is to give the environment a subscribe/notify mechanism. What the substrate actually offers constrains that.

Verified against the Lagrange Images source:

- Every image mutation commits current state and a history event **atomically** (images ADR 0032), so a change can never be visible in state but absent from history.
- Each event carries a **monotonically increasing `revision`** and the full stored record, on the per-image `history` stream.
- The original proposal examined privileged `history(imageId, {afterRevision})`.
  Restricted observation now uses the public authorized observation binding,
  which returns metadata and an opaque high-water cursor. It remains a pull
  API; no push contract is assumed.
- The event vocabulary is `image.created`, `shape.put`, `object.put`, `code-artifact.put`, `lexical-environment.put`, `block.put`, `image.root-set`.

So the environment cannot consume a push feed that does not exist, and ADR 0002 forbids inventing shadow image semantics to pretend it does. At the same time, presentations should not each re-implement polling, revision bookkeeping and event interpretation.

## Decision

Live observation is a **pull-based change feed**, owned end-to-end by the `ImageClientAdapter` (the owner of the Object Environment → Lagrange Images interaction). The environment exposes one normalized seam. **Amended (substrate ADR 0070):** the adapter implements it over the **authorized observation lane** (`image-observation-binding/v1`) under per-call authority for restricted principals — not over the raw `history` stream, which is a privileged/host-internal seam carrying full records.

### The seam

The local adapter exposes explicit authorized observation as an **async iterable**:

```text
observe(imageId, {authority, blockId, afterCursor, signal, intervalMs})
  -> AsyncIterable<Change>
```

The local caller supplies the installed observation Block and actual authority.
`observePull` is the local one-call seam; `observe` delegates normalization,
opaque cursor advancement and empty-pull delay to `image-observation.js`. Each
explicit local observation owns its own loop. Errors surface to the caller;
there is no automatic retry or reconnect.

For live Theme activation the composition supplies one bound function,
`openObservation({imageId, signal})`. The local composition binds
`adapter.openObservation({imageId, authority, blockId, signal, intervalMs})`
to the actual authority and installed observation Block. Admission checks the
context with its issuing service and selects the installed immutable local
observation Block/code representation through the adapter's shared target
check. Both local entrypoints admit the lease only after the actual authorized
empty-cursor activation; the Images executor owns descriptor and callable ABI
validation before history access. Server pre-listen `bindObservation` still
uses the required public parser/interface checks without executing the Block.
Both share the target selection and pull implementation; neither a private
Images import nor an optional-helper fallback is needed. Each acquisition owns
a private bounded feed. Every pull executes under that context. The optional local empty-pull interval must be
finite and nonnegative and defaults to 50 ms. An authenticated remote
composition passes its adapter's opener directly.

Both acquisitions return the same frozen lease and reuse the same feed
implementation. Local acquisition requires an initial empty event list and a
nonempty high-water cursor. Successful lease batches require nonempty result
and event cursors. An abort during local target selection or a prepared
invocation retires the consumer promptly and prevents additional admission reads
or a new executor dispatch after the stop fence. Bound pulls verify the prepared
activation against the selected Block/code identities. Already dispatched Images
work can still settle later.

### The normalized Change

**Amended for the authorized feed (substrate ADR 0070):** for restricted principals the feed is a
**metadata-only invalidation**, not a full-record Change. Each event is normalized to:

```
  type,            // 'record.put' (object.put in v1)
  kind,            // the raw record-kind string (e.g. 'object.put')
  objectId,        // the changed object's identity
  cursor,          // the lane's OPAQUE resume cursor (NOT a number, NOT a global revision)
```

There is deliberately **no `record` payload** and **no `revision`**: the lane filters per-event by
`object/read` inside the substrate and strips the global revision, so the feed discloses only the
*identity* of an object the caller may read — never its state, never the image's global clock. A
consumer that needs the new state re-reads the object through the authorized `readObject` seam. The
earlier full-record/revision shape belonged to the privileged raw-history proposal
and is superseded for restricted observation. The current lane's `object.put`
event normalizes to `type: 'record.put'` while preserving `kind`. Normalization
does not add state, a timestamp, authority or a global ordering number.

### Cursor and resume

**Amended for the authorized feed (substrate ADR 0070):** the cursor is the lane's **opaque token**
(`obs-cursor/v1:...`), not a numeric `revision`. An empty cursor means **live follow** (the lane
anchors at the current end and replays no backlog); a previously-returned token **resumes** after its
position (a valid older token idempotently re-emits earlier visible invalidations). The token is
opaque and integrity-protected, so the consumer cannot read a revision out of it or gap-analyze
writes to objects it cannot see. The earlier `afterRevision`-as-cursor text described the privileged
raw-history feed and is superseded for restricted observation.

Each completed pull supplies a result-level high-water cursor, including an empty
batch. That cursor drives the next pull; the last event's cursor cannot replace
it. Consumers never parse, compare or gap-analyze cursor strings. A fresh remote
lease is anchored before its initial authorized data reads; reconnecting under a
different connection or principal does not inherit another client's cursor.

### Authenticated remote feed and leases

ADR 0017's opt-in `environment-image-read/v2` connection authenticates one image
and fixes one descriptive principal. Its remote adapter advertises the frozen
`bindingMode: 'server-bound'` and exposes:

```text
openObservation({imageId, signal})
  -> Promise<frozen {cursor, changes, stop, done}>
```

The v2 wire contract requires nonempty result high-water and per-event cursor
strings. Empty `afterCursor` is only a request-side anchor sentinel; accepting it
as a successful cursor would silently reanchor the next pull and lose changes.
The connection rejects that malformed result before fanout. This stricter remote
wire admission leaves the existing local normalization contract unchanged.

The remote adapter rejects caller authority, Block selection and additional
observation options. The service selects its prebound public observation lane
and the actual authenticated context for each request. No remote raw
`observePull` or second `observe` loop is exposed to semantic consumers.

`ImageClientAdapter` exclusively claims the actual authenticated connection at
factory construction, after synchronous argument validation and before I/O. The
claim remains for that connection's lifetime, even when the feed quiesces, fails
or closes. A second adapter for the same connection is refused; a new connection
has its own feed. Default v1 construction remains unchanged. The adapter's
existing `image-observation.js` delegate owns fanout and reuses local
normalization/high-water/empty-pull mechanics. There is no cross-principal feed
registry or second polling owner.

`openObservation` reserves a slot synchronously before any await. The one bounded
set contains at most three pending openings or active leases combined. The first
lease anchors through the public empty-cursor pull. Pending leases join against
that acknowledged cursor before their acquisitions resolve. A later lease joins
at the last completed high-water and receives any subsequently published batch;
batch dispatch and cursor advancement are synchronous, so it cannot join halfway
through a batch and miss its prefix. Redundant invalidations are possible; a
missed startup change is not an acceptable shortcut.

Each lease retains at most 256 queued metadata events and 256 KiB of their
serialized UTF-8 bytes. Overflow raises `ObservationOverflowError` and retires
that lease without dropping data silently or blocking healthy subscribers.
`changes` is an async iterable. `stop()` synchronously fences that lease, clears
its queue and settles pending iterator waits. `done` is its stable retirement
receipt: owned stop resolves it, operational failure rejects it. Callers observe
the rejection immediately and join it during their own cleanup. These receipts
acknowledge subscription retirement, not settlement of uncancellable server work.

The remote feed has one outstanding pull and one 50 ms empty-pull delay. No lease chooses
an independent interval. With no leases, polling quiesces. A later explicit
acquisition anchors again; a failed feed never retries itself. The connection
separately retains its one observation-dispatch slot until the actual transport
settles, even after timed-out or cancelled delivery. A new anchor is busy while
that slot remains held. Ordinary read capacity and actual server work remain
with their existing connection/service owners.

Connection retirement closes feed admission and clears its timer and waiters.
Identity/authentication/protocol failure reaches every active lease; stopping one
lease leaves the others functional. The existing response limit bounds a received
batch. Large backlogs can fail explicitly; this slice invents no pagination and
does not truncate the lower result.

### No authority

Observing yields data only. A `Change` is an inert record; receiving one confers no authority over the changed object, consistent with the architecture's authority boundary.

Grant revocation is not an image observation event. A revoked or ungranted
context can receive no visible invalidation, so observation alone does not
guarantee immediate withdrawal of previously read content. A visible parent
change followed by a denied child read, explicit Refresh, or terminal connection
failure is a separate causal path. Likewise, retargeting an unreadable Project
member record need not invalidate a readable Project record. The adapter does
not widen grants or fabricate an event to conceal these lower limits.

### Downward proposal (identified, not built)

A true push/subscribe feed would be an image-level addition. Per ADR 0002 that is a *future downward proposal* to Lagrange Images, to be made only if Phase 1 shows poll latency is a real product problem. This ADR deliberately does **not** build or shadow one; the pull seam is sufficient for the first live object loop.

## Consequences

- `ImageClientAdapter` owns authorized observation and delegates mechanics to
  `image-observation.js`. Semantic owners retain dependency filtering and fresh
  reads; they do not interpret cursors or create a competing remote poller.
- The seam is honest about the substrate: async iteration over a poll, never a promise of push.
- Authorized cursors remain transient opaque connection/follow state. This
  decision does not persist numeric revisions in Perspectives or resume another
  identity's feed.
- An invalidation is a prompt to reread under current authority. It does not
  certify the currently displayed value, a consistent client snapshot or the
  completion of an earlier write.
- If push is ever added below, only the adapter changes; the presentation-facing `Change`/async-iteration contract can survive unchanged.

Slice A proves the binding, authenticated transport and bounded lease mechanics.
B1 adopts the lease in ThemeResolver and browser Session Theme composition.
ProjectBrowser anchors before its first authorized browse and rereads on visible changes. EnvironmentShell anchors before observing the selected inspector. Each matching
change triggers a fresh authorized read. An echo with the same current receipt,
nonempty opaque token and complete ordered inspector descriptor keeps the
existing renderer realization, focus, typed input and gesture epoch. The follow
reports that actual descriptor. A changed token, field order or disclosure
rebinds the inspector. Explicit Refresh and navigation always present their reads. The explicit v2 native viewer composes both with the Session Theme attempt. Live GTK behavior and real source-cluster observation have separate proofs.

## Alternatives considered

- **Expose raw `history` to presentations.** Rejected: every consumer would re-implement polling, revision bookkeeping and event interpretation, duplicating policy the adapter should own once.
- **Invent a push/subscribe abstraction now.** Rejected: the substrate has no push; faking it above would hide latency and failure modes, and would be exactly the shadow-semantics ADR 0002 forbids. Recorded as a downward proposal instead.
- **Start an independent remote poller per presentation.** Rejected: one
  authenticated connection/image has one adapter-owned feed and bounded leases.
  Sharing across other connections or principals is also rejected; their visible
  metadata and cancellation lifetimes can differ. Explicit local callers retain
  their existing observation loops.
