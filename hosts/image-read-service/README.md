# Authorized image read service

This host attaches to one existing image and installed public read bindings.
It exposes Project and object reads over HTTP(S), composing the public Images
adapter. An explicit optional configuration adds authenticated session opening
and metadata-only observation. The host does not install an image, create Projects
or issue authority.

A trusted operator module must export `async createDeployment()` returning:

```js
{
  service: {
    adapter,                 // createImageClientAdapter({...publicImagesApi, ...runtime})
    imageId,
    objectReadBlockId,        // preinstalled image-object-read binding
    authenticateRequest,     // request + {signal} -> authenticated identity or null
    authorityForIdentity,    // identity + {signal} -> current actual runtime context
    // Opt in to v2 with BOTH of the following:
    // observationBlockId,   // preinstalled image-observation binding
    // principalForAuthority, // actual context + {signal} -> descriptive principal
    // tls: {key, cert},      // required to bind outside loopback
    // operationTimeoutMs: 10000, responseTimeoutMs: 2000, drainTimeoutMs: 2000, maxPending: 16
  },
  close: () => runtime.close(),
}
```

The module is deployment code, not a remote request parameter. It owns any
bootstrap work, endpoint credentials, authentication integration and grant policy.
The adapter verifies the supplied immutable read binding before listening. For v2
it also admits the observation binding through `adapter.bindObservation`; supplying
only one member of the optional pair fails setup. These checks use Images' public
binding parsers and interface contracts and perform no application read or install.
Choose the Images backend explicitly. Real cluster use requires `mode: 'lagrange'`
and the public Lagrange runtime/configuration; do not use `auto` or fall back to
mock storage when a cluster is unavailable. A module whose setup fails must
release resources it acquired before returning. SIGINT/SIGTERM also impose the
shutdown ceiling during module loading or deployment startup.

```sh
node hosts/image-read-service/main.js \
  --deployment /absolute/path/to/trusted-deployment.mjs \
  --host 127.0.0.1 --port 7332 --shutdown-timeout-ms 5000
```

Bind hosts are literal IP addresses. Plaintext is restricted to `127.0.0.1` and
`::1`. For remote access, configure TLS and require the client to verify the
server certificate and refuse redirects. No default identity or credentials are
provided. The process prints only the bound address and fixed failure messages;
provider exception details are not logged.

## Default read-only protocol

`POST /v1/read`, content type `application/json`, accepts these v1 requests:

```json
{"protocol":"environment-image-read/v1","operation":"project","imageId":"example","projectId":"integration"}
{"protocol":"environment-image-read/v1","operation":"object","imageId":"example","objectId":"root"}
```

The request image must match the attachment. Authentication is transport-local;
authority is selected server-side afresh on every request. References in results
remain locators and do not grant access. Cross-image refs are preserved in results
but this attachment cannot resolve them. No client-selected Block, principal or
authority is accepted.

Successful v1 responses are `{protocol, ok:true, result}`. The default client
composition remains `createImageReadConnection({request})` followed by
`createRemoteImageClientAdapter({connection})`. This adapter has its existing
read-only shape: Project refresh works and observation/follow is unavailable.

## Explicit authenticated session and observation

When the optional pair is configured, the same endpoint also accepts v2. The
request keys are exact; extra authority, executable or operation options fail.

```json
{"protocol":"environment-image-read/v2","operation":"session","imageId":"example"}
{"protocol":"environment-image-read/v2","operation":"project","imageId":"example","projectId":"integration"}
{"protocol":"environment-image-read/v2","operation":"object","imageId":"example","objectId":"root"}
{"protocol":"environment-image-read/v2","operation":"observe","imageId":"example","afterCursor":""}
```

Every successful v2 response is `{protocol, ok:true, principal, result}`. Session
opening returns `result: null`. The nonempty principal is at most 1024 UTF-8 bytes
and is preserved exactly. The trusted `principalForAuthority` provider projects
it from the same actual context selected for this request, before the ordinary
read or pull. The development deployment uses `runtime.authority.principalOf`;
the service never guesses identity from a credential, locator, record or arbitrary
context property. Principal disclosure grants no authority. The actual context
still governs each lower operation.

The client explicitly selects and binds the image:

```js
const connection = createImageReadConnection({
  request, authenticatedSession: true, imageId,
});
const adapter = createRemoteImageClientAdapter({connection});
const identity = await connection.openSession(); // frozen {principal}
```

Opening is single-flight and ordinary requests require its successful result.
Every later successful response must carry the exact pinned principal before the
connection delivers it. Authentication failure, a malformed protocol response or
an identity change retires the connection and aborts its lifetime signal. There is
no in-place identity switch, automatic retry or downgrade to v1. A fresh identity needs a
fresh connection. The opening result is descriptive data; canonical application
Session composition belongs to the caller.

One authenticated adapter claims the actual connection for its lifetime and
advertises `bindingMode: 'server-bound'`. Its `openObservation({imageId, signal})`
resolves to a frozen `{cursor, changes, stop, done}` lease. Acquire the lease before
the initial authorized data reads to close the cursor/read startup gap. Observe
`done` immediately and join it during cleanup; `stop()` synchronously fences the
lease, drops its owned queue and settles pending iterator waits. Owned stop
resolves `done`; operational failure rejects it. The remote adapter accepts no
caller authority or Block, and exposes no parallel raw observation loop.

One shared feed retains at most three pending or active leases combined. Each
lease is bounded to 256 queued metadata events and 256 KiB of serialized UTF-8
metadata. Overflow fails that lease explicitly without blocking healthy leases.
There is one pull and one 50 ms empty-pull delay; no subscriber chooses its own
interval. With no subscribers, polling quiesces. A later explicit acquisition
anchors again. No feed retry is automatic, and connections/principals never share
a feed. Result high-water cursors remain opaque, including after an empty batch.
Successful v2 high-water and per-event cursors must be nonempty strings. Empty
`afterCursor` is only a request-side live-anchor sentinel; an empty response cursor
would lose changes by reanchoring. The connection rejects it as `INVALID_RESPONSE`
and retires before delivery. The legacy local normalization contract is unchanged.

Observation conveys `{type, kind, objectId, cursor}` invalidations, not stored
records, grants or write completion. Fresh authorized reads provide the state.
Grant revocation is not an image event, and an unreadable Project member retarget
need not invalidate the readable Project record. These lower limits do not imply
immediate withdrawal or permission to widen grants. See ADR 0009 for lease and
cursor ownership and ADR 0017 for the authenticated protocol boundary.

## Bounds and shutdown

Failures in either protocol are `{protocol, ok:false, error}` with a fixed code.
The connection validates version, status and exact envelope fields and supplies
local safe error text. Requests are limited to 16 KiB; service responses to 4 MiB.
Client transports must bound bytes before buffering; the connection additionally
bounds response text before parsing, including UTF-8 bytes for v2. Provider
exception details never become response messages.

The default 10-second operation deadline covers body, authentication, authority
lookup, principal projection when enabled, and the read or pull. Output delivery
has a separate 2-second deadline through HTTP finish/close; a slow reader is
disconnected. A timeout/disconnect suppresses delivery; it cannot cancel an already
started Images operation. Such work retains its admission slot until settlement.
The service and connection default to 16 pending operations. The connection also
retains its one observation-dispatch slot until the actual transport settles,
even when delivery is cancelled. A new explicit anchor is busy while that slot
remains held. A stopped lease's `done` is not a server-work drain receipt.
`close()` fails with `ImageReadServiceDrainError` if actual work exceeds the drain
grace (2 seconds by default). The deployment must still close its runtime; the CLI
attempts both cleanup steps and exits unsuccessfully on any failure or shutdown
deadline. An unref watchdog remains until process exit so a resolving-but-leaking
deployment close cannot retain the process indefinitely.

For either protocol, `request(envelope, {signal})` returns `{status, body}` with the
body as JSON text. It owns host networking, credential handling, TLS validation,
byte limits and actual socket abort. The connection owns protocol validation,
deadline, capacity and close. The production native composition still constructs
the default v1 connection. Native authenticated Session/follow adoption is top.4
B/C; Slice A does not add guest credentials, native networking policy or a Node
bridge to the desktop.

## Proof scope

Service integration tests exercise the pinned real Images semantics over explicit
mock storage; process lifecycle is covered separately. Slice A's session and
observation tests cover identity fencing, installed binding admission, metadata
filtering, fanout bounds and cancellation custody. This transport/feed coverage
does not establish a live native Session, GTK updates or source-cluster observation.
Those require the later actual native/source journey. Production SSO, remote
mutation and managed service hosting are separate work.
