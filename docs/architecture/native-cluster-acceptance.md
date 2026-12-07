# Native cluster acceptance

The source development gate selects Lagrange main at `ea27d584` (2026-12-07)
and Images `dc4266c`. Each OE head runs the journey with its pinned pair.

The December 6 trial at Lagrange `1fa3d38a` and Images `dc4266c` reached
GTK navigation, revoked authority and verified matching snapshots. The second
joiner was still waiting for its public `runtime.stop()` call at the 10-second
worker ceiling. The December 7 trial uses the same topology and deadlines.
[December 6 source run](https://github.com/psvensson/lagrange-object-environment/actions/runs/47683843759)

The first accepted source-development local research journey passed on
2026-11-29 at [OE PR #116](https://github.com/psvensson/lagrange-object-environment/pull/116)
head `64c8d17c657341523cd626c73b865588de2c956e` in 142.772 seconds.
[Source run 46258000164](https://github.com/psvensson/lagrange-object-environment/actions/runs/46258000164)
accepted real image installation, actual CLI mapping, native navigation,
authorization/denial/revocation, independent unchanged history and clean closure.
The run used
[the measured Lagrange performance candidate](https://github.com/psvensson/lagrange/commit/22b502ad77784f4c7b1ca9d082c6c86cbc9ac778)
`22b502ad`, selected on 2026-11-29, with Images `dc4266c` and three modeled host
identities on one physical machine. Ordinary checks passed at that experimental
head after one Node-job retry. Subsequent heads must pass their own required
exact-head checks before merge. Exact identities, separate clocks and evidence are
recorded in the accepted-run section below.

The earlier PR #115 trial of this same source used a shared host identity,
declared count one and the original 160-second startup bound; its failed result
is preserved below. The historical published-package lane remains blocked
before image creation; Bead `llh` remains open. Controlled-service and mechanical
process proofs retain their narrower scope.

## Two explicit acceptance contracts

| Lane | Trigger | Exact runtime identity | Images |
| --- | --- | --- | --- |
| `Native source development / native-source-development` | Pull requests and pushes to `main` | Source `ea27d5847bce68e8340e3456b23fdf1d6e1662f4`, manifest version `0.4.3` | `dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7` |
| `Published package acceptance (manual) / published-native-cluster` | Explicit `workflow_dispatch` | Locked `lagrange-server@0.4.0`, gitHead `07206ba1c8bb396f4eb097a753915bb34580d824` | `caf72f26d6a28a6901aea876a49d22311e29cf21` |

This is a deliberate development-acceptance contract. The manual package proof
retains its failure and does not act as an automatic release interlock. Source
success neither repairs the installed package nor proves its acceptance.
The ordinary artifact-only Linux job remains separate; its ignored real-cluster
test is not evidence that the live journey ran.

The current native portable artifact and automatic JS/source-development
consumers agree on Images `dc4266c`. The manual historical package lane keeps
its own `caf72f2` identity. Manifest admission checks each selected version
independently: source `0.4.3` and published package `0.4.0`. Tagged runtime
selection, exact revision and Images pairing remain required in both lanes.

## Static catalog appearance acceptance (top.1)

The current production deployment installs the unchanged canonical Environment
stock through the public graph port, then one ordinary development derived Theme
and foreground override. Its deliberate catalog-default update completes before
exact receipt-derived read grants, service readiness and the baseline snapshot.
The Project includes the ordinary `environment-catalog` member. See
[the fresh installation contract](../theme-installation.md#fresh-native-development-image)
for identities, nonce bounds and the no-reset rule for later retained reopening.

The existing source journey now requires actual GTK appearance equal to the
independently stored override. The Rust action test reads the baseline's complete
public `records`, checks the selected derived/base/token graph, and parses its
stored lowercase hex leaf to RGB. That leaf must differ from the stored stock
foreground; no expected color comes from production resolver output or the nonce
projection. Ordinary catalog -> selected Theme -> token navigation exposes the
same data. The separately mapped actual CLI still requests only `--member root`.

Revocation does not fabricate a live notification. A subsequent ordinary member
read demonstrates denial, and explicit Refresh must fail the catalog read and
acknowledge null withdrawal. The test compares the retained pane with an unthemed
control in the same disabled state and proves their themed colors differed in
that state beforehand. Disabling stale themed widgets cannot satisfy this proof.

Both independent snapshots include deterministic id-sorted public
`images.listRecords` output and complete public history from revision zero,
alongside the existing Project/root/target/descriptor records. Complete equality,
the two-file 1 MiB bounds, source re-admission and clean owned closure remain
required. These are prospective exact-head requirements for this feature;
historical accepted runs below did not prove catalog appearance. No new palette
fixture, backend fallback, private IPC command or longer deadline is introduced.

## Shared object navigation acceptance (top.2)

The production native controls consume EnvironmentShell's transient history.
The configured action child must click actual Back/Forward buttons through the
existing actor queue, display root -> target -> Back(root) -> Forward(target),
and compare field values and locations with independently read snapshot data.
Activating an ordinary Project member after Back must make Forward unavailable.
The catalog -> Theme -> token tour remains ordinary graph navigation.

Immediately before actual operator revocation, the viewer leaves a readable
root/target pair and successful current target page. After the acknowledged
revocation, Back and Forward must each replace that known content with fresh
denial at the corresponding identity. A separate ordinary member activation
still proves denial. These reads precede the explicit catalog Refresh and its
same-state provider-withdrawal check. History does not imply a live revocation
notification or retained authority.

The unchanged parent still requires both complete public records/history
snapshots to match, exact source provenance and re-admission, the mapped actual
CLI, bounded evidence and clean owned closure. This is the current exact-head
gate for navigation; the historical accepted runs below do not prove these new
controls. No deadline, source pin, backend or cleanup policy changes for this
journey. Scripted HTTP/GTK tests separately exercise changed data, denial/missing,
queued directions, stale widgets, branch/Refresh behavior and held-read closure.

## Source admission and topology

[`runtime-selection.js`](../../examples/native-cluster/runtime-selection.js)
owns the two identities and resolves one public entry. The explicit
`--lagrange-checkout PATH --host-id NAME` choice requires the exact repository
root/HEAD, a clean index and working tree, no untracked runtime source including
ignored source additions, the tracked lock and the declared public entry.
Installed root dependencies are permitted. Source mode does not resolve the
published package; failures do not select an alternative backend.

The December 7 selection pins upstream main by commit. The November 29
performance measurements and the first accepted local native run used the
previous pin, `22b502ad`. See the [accepted source record](#first-accepted-local-research-journey-2026-11-29)
for its timings and the [upstream GCP report](https://github.com/psvensson/lagrange/blob/e83dfd2d371e45ddd288829568d76744fa0ce448/docs/development/handover-2026-11-28/reports/ab-gcp-comparison-report.md)
for the warm transaction measurements.

The source configuration now follows the upstream
[`lab-single-host` research recipe at `82d82582`](https://github.com/psvensson/lagrange/blob/82d82582840a6c68203f5157c4cfb29ff10a56ef/test/distributed/harness/real-product-deployer-lagrange.js):
one physical machine, three processes with distinct modeled host identities,
and `formation.declaredHostCount: 3` only on the seed. Its
[stage-one findings, section 10](https://github.com/psvensson/lagrange/blob/82d82582840a6c68203f5157c4cfb29ff10a56ef/solve/quests/scenario-a-research-substrate-ladder/evidence/stage1-findings.md)
record the earlier shared-host/count-one spread failure and the explicit
research exception adopting synthetic host identities. That upstream failure
used an older candidate; it is applicability evidence for the documented
recipe, not a causal proof about `22b502ad`.

OE applies these topology semantics through its existing public embedded
runtime, sequential startup and loopback advertised addresses. `--host-id`
continues to name the actual machine, retained as `physicalHostId`. Each source
node receives `oe-local-research-<node UUID>` as both its configured `hostId` and
its child environment's `NODE_HOST_ID`; joiners make no formation declaration.
The source topology declaration carries `profile: 'local-research'`,
`physicalHostCount: 1`, `physicalHostId`, `declaredHostCount: 3`, the three
`modeledHostIds`, `processCount: 3` and `configuredReplicationFactor: 3`.

The applicability correction changes the deployment experiment and its
prospective bounds. The old shared-host/count-one trials remain failed under
their original conditions; they do not establish that the documented local
research configuration cannot start. Physical host count and modeled host count
remain separate in new session receipts and exported evidence. Synthetic identities do not create
physical failure domains, and this proof does not establish physical three-host
RF3 or host-failure tolerance. Configured replica counts alone do not prove an
achieved voter target.

## One runtime and acceptance interaction

The [shared launch session](../../examples/native-cluster/launch.js) owns
prerequisite admission, private run/credential/configuration allocation, nine
listener reservations, topology and worker factories. Its
[`demo-config.js`](../../examples/native-cluster/demo-config.js) delegate produces
one record containing the nodes, topology declaration and selected startup
budget. The launcher consumes that record for worker configuration and
provenance; the exporter reuses the configuration owner's bounded topology copy
validation. The pure
[`demo-limits.js`](../../examples/native-cluster/demo-limits.js) delegate supplies
the fixed source bounds and cleanup reserve to the launcher and acceptance
consumers.
[`runDemoCohort`](../../examples/native-cluster/demo-cohort.js) owns the single
startup/use/teardown sequence. The interactive command and
[`run-source.js`](../../test/native-cluster/run-source.js) both use it; the
acceptance runner adds no second node startup loop.

Workers start sequentially. The cohort requires exactly the expected three
active node IDs and retains all worker liveness checks. It then reads only the
seed's public `/readyz`, because that node's application handle installs and
serves the graph. The
[pinned public probe contract](https://github.com/psvensson/lagrange/blob/ea27d5847bce68e8340e3456b23fdf1d6e1662f4/docs/bootstrap-readiness-probes.md)
owns readiness. OE does not infer it from membership, leases or private
publication rows.

Each probe covers headers and body under at most five seconds and a 64 KiB body
bound, within the original remaining startup time. HTTP 200 with `ready: true`
permits the next stage. HTTP 503 with `ready: false` permits another read-only
probe. Redirects, contradictory status/verdict pairs, malformed or oversized bodies, held
responses and transport failures fail the run. Joiner serving probes are not
additional prerequisites for the seed-only application path.

The probe returns one internal `{ready, details}` record; boolean-only results
are not a second supported contract. `ready` is the strictly validated public
boolean. The pure
[`demo-readiness-details.js`](../../examples/native-cluster/demo-readiness-details.js)
delegate projects only bounded public diagnostics into `details`, using one
field catalog shared with evidence export. Missing or malformed optional
diagnostics cannot change either valid serving verdict. In particular, an
original-seed admission hold may legitimately pair `ready: false` with a
`TRAFFIC_READY` phase or positive recovery flags; OE does not infer readiness
from those fields.

[`deployment.js`](../../examples/native-cluster/deployment.js) owns the
development operator identity, constant-time authentication, real runtime-issued
grants and isolated Project graph. It uses public Images APIs and the admitted
Lagrange public entry; the cohort attaches its already-started runtime through
`LagrangeBackend({runtime})`. Backend kind/durability and tagged provenance are
checked. The seed installs the schema and graph once. An application refusal,
including `FORMATION_PENDING` after public readiness, remains a failure without
write retry.

The native acceptance adapter uses the cohort's existing native-owner seam:

1. Obtain and validate the independent baseline snapshot; verify missing
   authentication receives 401.
2. Start the actual `lagrange-host-linux view` executable through the demo
   guardian and require its mapped-window ready event.
3. Close the CLI cleanly, then run the existing Rust GTK action test through its
   existing direct-child acceptance owner.
4. Exercise Project/member/reference navigation and denial; revoke the real
   service authority through private seed IPC and verify the native refusal.
5. Read a second full snapshot independently through public Images and compare
   records and history against the baseline.
6. Close all owned resources, re-admit the selected checkouts and delete the
   credential before emitting source acceptance.

The adapter retains every child before awaiting it, closes acquired delegates
before awaiting journey unwind, and prevents acquisitions after cancellation.
Semantic and cleanup failures remain failures. The native desktop itself starts
no Node process and owns no runtime/bootstrap or grant policy.

## Bounds, evidence and proof limits

| Boundary | Bound |
| --- | --- |
| Source cohort startup through the actual mapped CLI | One 600-second deadline |
| Baseline snapshot and independent evidence read | At most 30 seconds within that startup deadline |
| Unauthenticated read refusal | At most 10 seconds within that startup deadline |
| CLI mapped-window wait | At most 20 seconds within that startup deadline |
| GTK actions to revocation request | At most 80 seconds |
| Private revocation acknowledgement | At most 5 seconds |
| Remaining action/exit proof | At most 40 seconds |
| Independent after-snapshot | At most 30 seconds |
| Full source acceptance, including cleanup | 900 seconds; semantic cancellation by 885 seconds |
| Demo process closure | Existing 12-second guardian allowance and 15-second parent ceiling |
| Source CI proof step / whole job | 18 minutes / 30 minutes |

These source bounds were chosen before the first accepted local research
trial, following the applicability correction. They provide a fixed allowance
for formation, image installation and actual CLI startup on a shared runner;
they are not an upstream readiness measurement or a promise of success. The
overall acceptance clock starts before admission/allocation, so a full
600-second cohort startup leaves less than the nominal 285 seconds of semantic
work before the cleanup reserve. Every stage is capped by the remaining overall
budget and retains its shorter operation limit. The harness never renews a
deadline or treats a timeout as readiness. A persistent canonical hold requires
a new bounded diagnosis, not an automatic budget increase.

The interactive source demo uses the same 600-second startup bound and has no
interactive lifetime timeout. Historical source comparisons retain their
original 160-second startup and 500-second overall bounds. The separately
invoked published-package method also retains those original bounds.

Private snapshot/revoke commands are seed-only and available only after graph
installation. The deployment remains the content/authority owner. The evidence
delegate writes two exclusive private files capped at 1 MiB each and returns
small sequence/byte-length/SHA-256/provenance receipts. The reader independently
validates the file and receipt before use. The IPC reply cap stays 16 KiB.
Snapshot truncation, substituted history, duplicate sequence, invalid receipt
or failed closure cannot pass the proof.

`OE_SOURCE_EVIDENCE_DIR` enables a separate allowlisted CI export: sanitized
`manifest.json` and `diagnostics.json`, validated `receipts.json`, and
`snapshot-1.json`/`snapshot-2.json` only when the independent size, hash,
sequence and provenance checks succeed. Snapshots contain the generated
demonstration graph/history. Credentials, configuration, raw process logs and
the private run directory are excluded. A failure export records the admitted
identity, topology, stages and bounded failure information without inventing a
successful later phase. Its manifest records the `local-research` profile,
physical and modeled topology separately, and numeric source bounds; the final
source-success receipt also records those bounds. A malformed topology
declaration fails export while preserving an existing startup failure. The
private worker diagnostic channel retains the first record of each of five
phases: `initialization`, `operation`, `protocol`, `cleanup` and
`shutdown-ceiling`. Each record remains below 16 KiB and each owner file remains
bounded to 64 KiB. The parser owns the frozen phase vocabulary; artifact export
consumes it while independently validating fields, phase uniqueness, bytes and
redaction. Four maximum bounded error chains plus the fixed small ceiling
record fit that unchanged owner-file allowance.

At the existing ten-second worker exit timer, `OE_DEMO_SHUTDOWN_CEILING` records
one observed stage: `initialization-pending`, `lifecycle-pending`,
`lifecycle-fulfilled`, `lifecycle-rejected` or `lifecycle-unacquired`. The short
message contains only that stage, configured `boundMs` and monotonic integer
`elapsedMs`. It is written synchronously through the existing private writer
before the same failed exit. Subsequent entries in the ceiling record identify the
acquired shutdown stages in order. Each carries its fixed stage name, outcome
(`pending`, `fulfilled` or `rejected`), and start and, on settlement, end
offset in milliseconds from the same shutdown clock. The worker distinguishes
an outstanding operation, service close, deployment close and the direct
public runtime stop. A joiner acquires neither service nor deployment. A
pending deployment close can include provider work inside Images. The worker
collects at most four entries and emits them only at the ceiling. A diagnostic
write failure cannot suppress that exit. The timer is still only unrefed after shutdown settles. A fulfilled lifecycle stop
followed by this record establishes continued process liveness, without naming
the retained resource. A pending lifecycle stop identifies an unfinished await,
without proving that a provider violated its own stop contract. Neither outcome
changes cleanup admission or any worker, guardian or source deadline. The
underlying recurring shutdown investigation remains Bead `6mt`; a clean run or
this diagnostic's admission alone does not resolve it.

Actual owned-worker proofs use the production private FD and parser, retain its
closure alongside process/output/IPC custody, and export an observed ceiling
record. Held initialization, held stop, returned stop with a live resource,
rejected stop with a live resource, and clean stop distinguish those states.
The separate phase preserves an earlier cleanup cause in the same owner file.

The cohort retains one bounded startup-observation record: membership-attempt count
and latest validated rows, plus readiness-attempt
count, `firstReadiness` and `lastReadiness`. Both readiness observations are
`null` until a validated probe completes. Each completed observation is a
detached immutable `{round, elapsedMs, ready, details}` record. The first is
assigned once; the latest changes only after another completed validated probe
within the original guard. Pending or cancelled probes do not fabricate an
answer. An older readiness round never describes a later membership round.
These two observations show endpoint differences, not uninterrupted progress or
stagnation; they add no polling history or per-poll phase events.

The details catalog admits only public phase/state and reason codes, readiness
and recovery stages, transition/publication counters, recovery/authority flags
and retry/stability timing. Its projection has the following bounds:

- Strings are ASCII code tokens of 1–128 characters (`A-Z`, `a-z`, `0-9`,
  underscore, dot, colon or hyphen). Recognizable credential forms and 64-hex
  secret tokens are excluded.
- Count fields are nonnegative safe integers. `retryAfterMs` admits finite
  nonnegative numbers, including fractions. Boolean fields are never coerced.
- `reasons` and `priorityRecoveryReasonCodes` retain at most 32 code tokens
  each. `truncatedFields` identifies over-limit arrays explicitly.
- A missing or malformed optional field is `null`; a real empty reason array
  remains `[]`. Arrays and records are copied and frozen. Unlisted fields and
  nested objects are excluded, including seed contact, authority/publication
  payloads and transaction-recovery outcomes. Internal `progressContract` is
  not a public HTTP field and is not synthesized.

The exporter validates and copies normalized details through the same catalog,
without reading accessors or serializing raw responses. Malformed internal
observation records fail export while preserving the original startup failure.
These diagnostics never determine admission, alter probe scheduling, or extend
the original startup deadline.

The first accepted source experiment is recorded below with its ordinary
verification results. Each subsequent reconciliation or integration head
requires its own automatic source job, ordinary required
Node/browser/native checks and independent actual-diff review. Mechanical tests
and a mapped fixture window retain their narrower proof scope.

### First source attempt: 2026-11-23

[PR #111](https://github.com/psvensson/lagrange-object-environment/pull/111)
head `03109abdc2171a74144dda17e20b4b3cec207598`, source tree
`2e18e340c54b3a3be7085e14e6ede505e6cec4d7`, was tested with Lagrange source
`234f478e034b738328c63900e74b6bea3ee63bb8` and Images
`dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7`.
[Ordinary CI 45210538312](https://github.com/psvensson/lagrange-object-environment/actions/runs/45210538312)
passed 636 Node tests, 18 browser tests, and the full configured native suite.

That original source selection was informed by cold GCP formation evidence in
the upstream
[operation-integrity record](https://github.com/psvensson/lagrange/blob/09e4e64ea12e073eb369c48bd3e017615648f26c/solve/epics/operation-integrity-and-reliable-formation.md).
It was upstream context, not an Object Environment acceptance result; its
recorded retained-restart failure was outside this fresh-directory proof.

[Source run 45210538192](https://github.com/psvensson/lagrange-object-environment/actions/runs/45210538192)
completed all three worker start commands by 19.101 seconds, then remained in
the combined membership/seed-readiness wait. The original startup deadline
stopped it at 160.388 seconds; bounded cleanup and failure export finished by
160.779 seconds. Image installation and native launch were not reached.

Artifact `14836242476`, SHA-256
`c60ee82c032a2003f34d6595097254541bf257881b3ed22d819f0352ab7765dc`,
contains the failed manifest, empty worker-failure diagnostics, and empty
snapshot receipts. It predates the bounded startup-observation correction:
it cannot establish whether exact membership ever completed or `/readyz` was
called. The timeout alone does not classify the cause as a Lagrange serving
defect. No deadline, replication setting, or acceptance requirement was relaxed
in response.

### Released-source comparison: 2026-11-26

[PR #112](https://github.com/psvensson/lagrange-object-environment/pull/112)
head `94640bff6167bb310331321661ce2be49bda4798` tested released source
`657b7e396aabf75501e6f2156638514d85f24f6c`, manifest version `0.4.2`, with
Images `dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7` through the same source
harness. [Source run 45773416437](https://github.com/psvensson/lagrange-object-environment/actions/runs/45773416437)
observed the three expected active members and made 577 readiness attempts.
The last seed result was `ready: false` at 159897 ms; the original 160-second
startup deadline ended the trial before graph installation or native launch.
The retained receipt and artifact digest are recorded in that PR. This failed
release trial does not determine the November 29 performance candidate's outcome.

PR #112 also records its separate installed `0.4.2` package failure at
`runtime-start`. This source-only trial retains the historical `0.4.0` package
selection in the table above; it does not repeat or relabel the package trial.

### Main-source comparison: 2026-11-28

[PR #113](https://github.com/psvensson/lagrange-object-environment/pull/113)
head `2cbfdf341dff93eaabadb0d6317db7071a339410` tested Lagrange main snapshot
`ab347e9625a64ed24b7700b8f958bd54d8e3db06`, manifest version `0.4.2`, with
Images `dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7`.
[Source run 46122002386, job 140908331768](https://github.com/psvensson/lagrange-object-environment/actions/runs/46122002386/job/140908331768)
recorded 558 membership attempts and 557 readiness attempts. The last completed
membership round, 557, had all three expected nodes active and `complete: true`
at 159737 ms; that same round's seed result was `ready: false` at 159739 ms.
These are cohort-clock observations. Membership attempt 558 consumed the
remaining original 160-second startup budget without a completed result; this
is not evidence of membership loss. Graph installation and native launch were
not reached.

Artifact `15254222973`, SHA-256
`f8b241dce6f0e5945a655855852f86056a8134b3f2f6b64d9efd9f5822f1d791`,
retains this failed source result.
[Ordinary CI 46122002412](https://github.com/psvensson/lagrange-object-environment/actions/runs/46122002412)
passed 668 Node tests, 18 browser tests and the full configured native suite.
Those checks do not establish live source acceptance or determine the current
local research trial's outcome. That historical main-source comparison preserved
the earlier shared-host topology, deadlines, public readiness gate and native
acceptance requirements.

### PR #240 comparison: 2026-11-29

[OE PR #114](https://github.com/psvensson/lagrange-object-environment/pull/114)
head `77746d50028a11a8afb2e29513443ff2b3849101` tested Lagrange PR #240
snapshot `7d0229e0237858c25fbbf59cdb18141bf801e034`, manifest `0.4.2`, with
the same Images `dc4266c` revision and topology. The actual CI checkout was
`0574d988c3d336710b81b14cd5746aea4b86bd0f`; its tree matched the reviewed
consumer head.
[Source run 46246076450, job 141293408675](https://github.com/psvensson/lagrange-object-environment/actions/runs/46246076450/job/141293408675)
failed the unchanged 160-second startup gate. Dependency installation, native
compilation and runtime admission passed; all three worker start commands had
completed at 17657 ms on the source-run clock.

The cohort recorded 546 membership attempts and 545 readiness attempts. Latest
membership was round 546 at 160001 ms on the cohort clock, with all three
expected nodes active and `complete: true`. Latest completed readiness was the
older round 545 at 159910 ms, with `ready: false`. There is no round-546
readiness result: the next deadline guard ended the run before another probe.
The final error was `Demo startup deadline`, while waiting for expected nodes
and seed serving readiness. Graph installation, native launch and snapshots
were not reached.

Artifact `15304680756`, SHA-256
`b4638c505fccfbe9f2de10c247d2fcc1f63449c646932664476d5e6828828ac0`,
retains the failed manifest and empty diagnostics/receipts arrays, without
export failures. This older probe discarded public reason/progress fields, so
empty diagnostics cannot establish that Lagrange supplied no readiness reasons.
[Ordinary CI 46246076459](https://github.com/psvensson/lagrange-object-environment/actions/runs/46246076459)
passed 668 Node tests, 18 browser tests and the full configured native suite.
PR #114 remains a completed failed comparison; it does not discharge source
acceptance or establish a root cause. Its source omitted the combined
transaction optimizations measured at `22b502ad`, so this historical trial also
does not determine the current candidate's outcome.

### Measured-candidate comparison: 2026-11-29

[OE PR #115](https://github.com/psvensson/lagrange-object-environment/pull/115)
head `0017c7c1c2bbb0c759301f60bc74689bfd85a0bb` tested the measured candidate
`22b502ad77784f4c7b1ca9d082c6c86cbc9ac778`, manifest `0.4.2`, with Images
`dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7`. This trial retained the shared
physical host identity, seed `declaredHostCount: 1` and 160-second startup gate.
[Source run 46250813591](https://github.com/psvensson/lagrange-object-environment/actions/runs/46250813591)
failed before graph installation or native launch.

The first retained seed readiness result was round 1 at 13782 ms with
`ready: false`; the latest was round 559 at 159921 ms, also `ready: false`.
Latest completed membership was round 560 at 160000 ms, with all three expected
nodes active and `complete: true`. The original deadline ended the run without
a round-560 readiness result. The retained public diagnostics included
`PRIORITY_CONTROL_PLANE_RECOVERY_PENDING` and `priority_partitions_not_spread`.
These are bounded first/latest observations on the cohort clock, not a record
of every poll or proof of uninterrupted recovery progress or stagnation.

Artifact `15305464880`, SHA-256
`b1989897f4b45a97fd8576e42e18f100e5de7d57bb7a28c46d6a13239cd4566a`,
preserves that failed source result. The new local research experiment keeps
the same runtime and Images pins but changes the declared topology and fixes
new prospective bounds. It has its own acceptance obligation; it cannot turn
this historical failure into a pass or establish physical three-host resilience.

### First accepted local research journey: 2026-11-29

[OE PR #116](https://github.com/psvensson/lagrange-object-environment/pull/116)
head `64c8d17c657341523cd626c73b865588de2c956e` passed
[source run 46258000164, job 141330955421, attempt 1](https://github.com/psvensson/lagrange-object-environment/actions/runs/46258000164/job/141330955421).
The workflow tested merge `702161d68c4369f846695c7ac8c748b4098d3a06`, with parents
`0017c7c1c2bbb0c759301f60bc74689bfd85a0bb` and
`64c8d17c657341523cd626c73b865588de2c956e`; its tree
`ea9e3a8a5109bb4c50c737ff5767c787f9cfa22e` matched the reviewed consumer tree.
Runtime and Images identities remained `22b502ad77784f4c7b1ca9d082c6c86cbc9ac778`
and `dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7`. The manifest reports the
`local-research` profile, one physical host, three distinct modeled host IDs,
declared count three, and the fixed 600/900-second bounds with a 15-second
cleanup reserve.

The bounded startup observations use the **cohort clock**, which starts after
session admission and allocation:

| Retained observation | Round | Cohort elapsed time |
| --- | --- | --- |
| First canonical seed readiness: `ready: false` | 1 | 23969 ms |
| Latest membership: all three expected nodes active, `complete: true` | 82 | 57429 ms |
| Latest canonical seed readiness: `ready: true` | 82 | 57494 ms |

The first readiness details reported `PRIORITY_CONTROL_PLANE_RECOVERY_PENDING`
and `priority_partitions_not_spread`; the final result had an empty `reasons`
array. Only the canonical boolean admitted installation. These first/latest
records do not describe every poll or establish uninterrupted progress.

The following phases use the **source-run clock**, starting before admission
and allocation. Dependency installation and native compilation occurred before
that clock began:

| Phase | Source-run elapsed time |
| --- | --- |
| Begin real Images installation | 58199 ms |
| Open native acceptance stage, before baseline snapshot | 127476 ms |
| Actual CLI mapped | 131189 ms |
| Begin authority revocation / report native revocation | 134621 / 134694 ms |
| Independent after-snapshot and full-history equality verified | 136203 ms |
| Begin owned process closure | 136204 ms |
| Begin source identity re-admission | 142112 ms |
| Final `native-source-accepted` event | 142772 ms |

The run completed the independent baseline, unauthenticated 401 refusal, real
mapped CLI, production GTK Project/member/reference navigation and denial,
actual authority revocation and native refusal, second independent Images
snapshot, source re-admission and credential deletion. The native action child
reported `NATIVE_CLUSTER_ACTIONS_PASSED`. Every owned closure completed without
forced cleanup; source failure and export-failure arrays are empty.

[Artifact `15309017884`](https://github.com/psvensson/lagrange-object-environment/actions/runs/46258000164/artifacts/15309017884)
is a 5817-byte ZIP with SHA-256
`07ae6548fdb3755f6bd5dce7fec151023031891ec31d9d51eac475b179f50cbd`.
Its exact five entries are `manifest.json`, `diagnostics.json`, `receipts.json`,
`snapshot-1.json` and `snapshot-2.json`. Diagnostics are empty. The accepted
manifest has SHA-256
`2a97ed185ee7d7acfa134753af167e194873aaf59deee0ba728cbaf652901d47`.
Its `durationMs: 142766` was captured before asynchronous export; the final
acceptance event records 142772 ms after export and final publication.

The independently produced sequence-1 and sequence-2 snapshots are each
11359 bytes and are byte-identical, with SHA-256
`57722cf83ce70217141ac26624e29326e7dd3e4a70ad223b5ce59aff05c48f7a`.
Their complete generated records/history and real-backend provenance match.

[Ordinary CI 46258000180, attempt 2](https://github.com/psvensson/lagrange-object-environment/actions/runs/46258000180/attempts/2)
passed 712 Node tests and 18 browser tests at the same experimental head; the
full configured native suite also passed. The first ordinary attempt had
711/712 Node tests pass and failed the unchanged guardian-loss fixture's
`ENOTEMPTY` cleanup, tracked separately in Bead `78g`. The failed Node job was
retried; the original successful native execution was retained.

This run mapped the actual CLI at 131.189 seconds even on the earlier-starting
source-run clock, within the historical 160-second startup limit. The fixed
600/900-second source contract remains unchanged. This is one successful fresh
local research journey, not a performance benchmark, retained-restart result or
physical three-host resilience proof. Earlier failed trials retain their
original meaning. Subsequent reconciliation and integration heads require
their own exact-head verification before merge.

## Preserved published-package method

`test/native-cluster/run.js` retains the original separately owned single
service/runtime and native-process journey. Its parent reserves three listener
ports simultaneously and passes `node.restApiPort`, `admin.websocketPort`,
and `node.wsPort`; collision fails. The earlier plan's `cli.ws.port` was a
logical configuration key, not the accepted object shape, and was corrected
before storage work.

The original service setup remains bounded to 160 seconds and the proof to
500 seconds. The intended proof uses the real CLI and the same production
`Viewer` action test, independent Images oracle and unchanged-history check.
Controlled transport tests separately cover unreachable endpoints and closing
during a held read. The package workflow still reports a real failure until the
published dependency is repaired.

## First semantic failure: published package, 2026-11-07

On 2026-11-07, the corrected setup failed at `runtime-start` with
`ORIGINAL_ALLOCATION_HOLD / original-allocation-observation-unavailable`, before
`image-create`, `graph-install`, `binding-install`, or any viewer launch.
Lagrange's `initializeOriginalSeedAttempt` requires measured build provenance.
The installed package's `runtimeBuildProvenance` reports `unavailable` because
`measureRuntimeContent` tries to open the installed package's own
`package-lock.json`, which the published tarball does not contain.

Evidence from the local run is `/tmp/oe-native-n3-real-02.log`, with bootstrap
record `/tmp/oe-native-cluster-Il3VY0/bootstrap.json`. A separate read-only
diagnostic of that owner returned the exact missing-file reason in
`/tmp/oe-native-n3-provenance-diagnostic.log`. It is diagnosis, not a successful
cluster run. The package integrity is pinned in the deployment lockfile. No
credential/config file should be published with these logs.

The [preserved first-failure logs](../evidence/native-cluster-2026-11-07/manifest.json)
include their SHA-256 hashes and proof limits. The attempt preceded the final
harness cleanup corrections; it is not final-head acceptance.

The historical investigation identified lower-repository candidate
`cc15416c2fdf743eb4861f7da06e045749ed0731`, branch
`work/published-package-runtime-provenance`, with Quest
`published-package-runtime-build-provenance`, describing the same failure in
0.2.7/0.2.8. That was an owner lead, not accepted repair evidence; it was not
applied to this consumer. The package observed by that investigation was 0.4.0.

Bead `llh` still requires an independently reviewed and published Lagrange
repair with installed-package startup proof. Then update the explicit package
pin under review and rerun this manual acceptance with the same bounds.
Later package-lane image creation/navigation stages remain unproven. Do not
synthesize a consumer lockfile inside `node_modules`, relax measured-build
admission, attribute a source result to the package, increase deadlines or
substitute mock storage.

### Live observation through a mapped GTK window

The `Native live observation / sqlite-network-gtk` job runs the checked-in
development graph with the pinned public Images runtime, its LagrangeBackend
on a file-backed SQLite application runtime, and the authenticated HTTP
service. One real native Viewer opens the root member in live mode and follows
its reference to the target. An independent principal uses the public Project
rename and installed text-slot mutation bindings. The mapped window must show
the new Project name, selected title and computed foreground on both actual
panes before the harness can proceed. It retains both logical surface handles
and the exact Back/Forward path.

A fourth visible write triggers a Theme reread while the ordinary operator
lacks read permission for the shadowed base foreground. The fixture records
the actual authorized observation and refusal and the GTK action compares
withdrawn styling with a rooted neutral disabled control. After grant
restoration, a single explicit Refresh must recover the latest color, Project,
selection and history. The final independent public snapshot must contain
exactly the four expected writes and their intermediate revision payloads.
The static source acceptance still requires full before/after equality.

The optional `Native live source acceptance` workflow reuses the admitted
three-process launcher, its guarded startup and shutdown, and the same mapped
GTK action. The production `view --live` executable runs first using the
private read-only credential. In the action phase the parent requests three
one-shot private seed commands: update, restrict, and restore. The seed checks
the second window's single shared anchor against the preceding executable's
anchor, plus delivery of the distinct visible changes and the reached read
refusal. The parent compares both independent verified snapshots. The same
source identities, bounds, closure receipts, and sanitized artifact export
apply. The automatic static source gate continues to compare the original
two snapshots for exact equality.
