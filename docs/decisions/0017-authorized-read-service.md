# 0017 — A remote read service composes existing authorized Images operations

Status: accepted (Bead 6g7), amended by top.4 Slice A for explicit authenticated
session and observation transport, by B1 for bound Theme lease acquisition, and
by B3 for the selected-object consumer.

## Context

A native client needs network access to an existing image. The Images development
HTTP storage scaffold does not authenticate or enforce the authorized application
read boundary. Images AuthorityContexts are runtime-local identities, not JSON
credentials. Project membership does not grant access to its targets.

## Decision

An Object Environment host may expose a small application read service over the
existing public `ImageClientAdapter`. It attaches to one image and a trusted,
preinstalled immutable object-read Block. The adapter validates that binding with
Images' public parsers and interface contract before the service listens.
Supplying both `observationBlockId` and `principalForAuthority` explicitly enables
the authenticated v2 protocol. The adapter also validates the installed observation
binding through its public `bindObservation` seam before listening. Missing half
of that pair is a configuration error, not a fallback. Neither binding admission
performs an application read or installs image records.

### Versioned connection and identity

`ImageReadConnection` owns both closed protocols on the same `/v1/read` endpoint:

| Protocol | Operations | Successful envelope |
| --- | --- | --- |
| `environment-image-read/v1` | Project read, object read | `{protocol, ok:true, result}` |
| Explicit `environment-image-read/v2` | Session opening, Project read, object read, observation pull | `{protocol, ok:true, principal, result}` |

Default v1 construction and its read-only adapter shape remain unchanged. The
server may accept v1 alongside v2; neither client nor server silently upgrades a
v1 exchange. All requests name the one attached image. A session request has only
`protocol`, `operation: 'session'` and `imageId`, and returns `result: null`.
An observation request adds only `afterCursor`, an opaque string whose empty value
anchors live follow. Successful v2 observation results require nonempty opaque
high-water and per-event cursor strings. Empty is request-only: delivering it as a
result would silently restart anchoring and lose changes. The connection rejects
such a result as `INVALID_RESPONSE` and retires the connection. A caller cannot
choose an executable Block or send principal, grants, authority, source or
arbitrary operations. Writable lists remain empty.

The client opts in with
`createImageReadConnection({request, authenticatedSession:true, imageId})`.
`openSession()` is single-flight and returns a frozen `{principal}` after a
validated response. Ordinary requests require that opening to succeed. The
descriptive principal must be nonempty, at most 1024 UTF-8 bytes, and is preserved
exactly. Every later successful response must carry that same principal before its
result is delivered. Authentication failure, a malformed protocol response or an
identity change fences the connection, aborts its lifetime signal and rejects
other deliveries. An operational failure may be followed by a later explicit
opening attempt; there is no automatic retry, in-place identity switch or v1
fallback. A different identity requires a fresh connection.

Failures cross as `{protocol, ok:false, error}` with a fixed enum. Status, version
and exact envelope fields are checked; messages and error classes are reconstructed
from local constants. Provider exceptions, contexts and credentials do not enter
the response.

The deployment owns runtime/bootstrap, real authentication, current identity to
actual AuthorityContext lookup, and runtime closure. The service requires these
providers explicitly and calls them for each request. For v2,
`principalForAuthority` projects a principal from the same actual context selected
for that request, before the ordinary read or pull. The development deployment
uses the public runtime authority service's `principalOf` operation. The HTTP host
does not infer a principal from a credential, locator, returned object or arbitrary
context property, and does not mint contexts. A principal is descriptive identity,
not a grant; lower reads and observation still check the actual context. A test
operator root may issue exact grants for a controlled proof, but does not establish
production identity policy.

### Observation ownership and capacity

The local adapter's `bindObservation({imageId, blockId})` returns a frozen,
host-owned pull handle over the public observation binding. The HTTP host supplies
that handle only the cursor and the actual authority selected for this request.
Server pre-listen admission retains the full public parser/interface validation.
The local lease path instead shares the immutable target/representation check
and admits through its acknowledged authorized anchor, letting the actual Images
executor validate the descriptor and ABI. This works through the pinned Node
and portable public entrypoints without reproducing the ABI or relaxing the
server contract. Bound pulls verify the prepared activation's target before dispatch.
Observation remains metadata-only invalidation, followed by fresh authorized
reads; receiving an event does not confer authority or certify a write's completion.

An authenticated remote adapter exclusively claims its actual connection for its
lifetime, advertises `bindingMode: 'server-bound'`, and exposes
`openObservation({imageId, signal})`. It rejects client authority or Block choices
and does not expose a second raw remote observation loop. The adapter delegates
one feed to the existing `image-observation.js` owner. ADR 0009 defines its stable
`{cursor, changes, stop, done}` leases, cursor-before-read bootstrap and retirement
contract: at most three pending or active leases, with at most 256 queued events
and 256 KiB of metadata per lease. Overflow fails the slow lease; it neither drops
events silently nor stalls other leases. No cross-connection or cross-principal
feed registry is introduced.

ThemeResolver acquires through the same per-follow port in both compositions.
A local host binds the actual Images authority and observation Block. A remote
host passes the authenticated adapter's opener directly. The resolver acquires
before the first Theme read, then uses the lease for metadata invalidation.
A live Project generation uses this same bound port before its first Project read.
ProjectBrowser rereads the canonical Project under its separately supplied read context.
EnvironmentShell uses the same bound port for the selected object. Each matching
change triggers an inspector reread under its separately supplied read context.

The connection permits one observation dispatch at a time in addition to its
ordinary pending-request bound. That slot remains held until the actual transport
settles, including when delivery has timed out or a lease has stopped. A later
explicit anchor is busy while the slot is held. Feed retirement and its `done`
receipt do not claim to cancel or drain the server's uncancellable Images work.

### Transport and shutdown

`hosts/image-read-service/server.js` owns HTTP(S) bodies, sockets, deadlines,
admission and drain. Plain HTTP binds only to loopback. Client transports must
validate TLS for remote endpoints, forbid credential-forwarding redirects, limit
response bytes, and keep credentials out of semantic/UI state. There are no
retries or mock/auto fallback in a live deployment.

Timeout or disconnect cancels response delivery. Images reads and observation
pulls currently have no cancellation signal, so an admitted operation occupies
capacity until its actual promise settles. The default service admits at most 16
operations, limits requests to 16 KiB and responses to 4 MiB, and applies a
10-second operation deadline across body, authentication, context/principal
projection and the ordinary operation. Closing stops admission, cancels delivery
and drains under a finite grace (2 seconds by default); incomplete backend work is
an explicit failure. Output delivery has its own 2-second default deadline through
HTTP finish/close, including refusals; slow readers are disconnected. The standalone
CLI closes the deployment and enforces a process shutdown ceiling, including a
signal received during startup. These bounds do not add retries or extend an outer
launcher deadline.

This service is application composition. A deployment may use the public Images
runtime with explicit `mode: 'lagrange'`, running one real embedded Lagrange node
per process lifetime. It does not replace Lagrange inter-node routing or require
managed RequestCell/OCI hosting. Bootstrap/schema setup is separate from viewer
startup and read requests. The desktop remains native and does not launch a Node
bridge. ADRs 0002, 0005, 0010 and 0014 remain in force.

## Consequences and proof

The default remote adapter supports explicit Refresh and no observation. The
opt-in authenticated adapter adds bounded observation leases, without a remote
mutation, compiler or installer API. Grant revocation is not an observation event:
a context can become unable to see further invalidations without receiving an
immediate withdrawal notice. Retargeting an unreadable Project member likewise
need not invalidate the readable Project record. Semantic consumers must keep
these limits explicit and never widen grants or fabricate events to conceal them.

The contract tests use the pinned real Images runtime with explicit mock storage.
Existing proofs cover authentication, revocation, denied existing/missing
equivalence, conflicting principals on one pipelined connection, binding
restrictions, ordinary Project navigation, no read-time writes, bounded admission,
late-result suppression and process shutdown. Slice A adds the authenticated
opening/identity fence, real authorized observation binding, shared-feed bounds,
cancellation and retained transport custody. Portable tests of these mechanics do
not establish a live native Session, GTK updates or source-cluster observation.
The production viewer uses v1 by default. Its explicit `--live` mode opens
a v2 Session from the authenticated principal and shares its bounded feed across
the three semantic consumers. Source-cluster acceptance is a separate proof.

The native binding carries raw status/body data through the same connection.
It fixes one origin and `/v1/read`, verifies TLS with system trust or an explicit
CA, and permits plaintext only for literal loopback. Redirects, proxy discovery,
compression and retries are disabled. The operator credential is read from a
bounded private regular file and remains in Rust; guest modules receive neither
that credential nor an arbitrary URL capability. Admission is limited to 16
requests, with 16 KiB request and 4 MiB streaming response limits.
The transport is a byte/status conduit, not a second owner of protocol identity,
Session state, observation cursors or authority policy.

Native I/O runs on a composition-supplied executor separate from the JavaScript
owner. Cancellation guards hold the exact operation handle, and capacity remains
occupied until actual I/O settlement. Socket cancellation therefore does not
require guest progress. OS hostname resolution can outlive HTTP cancellation;
the executable must retain its independent process shutdown ceiling. Native
transport tests use scripted socket responses and prove mechanics only.

The production and test composition share one public-entry resolver. Its fence
checks the canonical resolved target after either resolver path, including the
flat Environment fallback. External modules may enter the Images artifact only
through literal `portable-runtime`; normalized private-path spellings are refused.

Rejected: serializing AuthorityContexts; using the trusted storage scaffold as a
client API; accepting a caller-selected Block; implementing root grant policy in
the UI; requiring managed hosting before a standalone application service can be
proved. Revisit the last choice when managed hosting is independently available
and the deployment needs its lifecycle guarantees.
