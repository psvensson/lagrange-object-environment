# Isolated native viewer deployment

The local launcher uses Lagrange main `ea27d584` (2026-12-07, manifest
`0.4.3`) with Images `dc4266c`. The table below gives the full checkout IDs.

The first accepted source-development local research journey passed at
[OE PR #116](https://github.com/psvensson/lagrange-object-environment/pull/116)
head `64c8d17` in 142.772 seconds. That run used
[the measured Lagrange performance candidate](https://github.com/psvensson/lagrange/commit/22b502ad77784f4c7b1ca9d082c6c86cbc9ac778)
`22b502ad`, selected on 2026-11-29, with three modeled host identities on one
physical machine and Images `dc4266c`. The
[accepted source record](../../docs/architecture/native-cluster-acceptance.md#first-accepted-local-research-journey-2026-11-29)
includes canonical seed readiness, real image installation, the mapped CLI,
native navigation/denial/revocation, independent unchanged history and clean
closure. Ordinary checks passed on that head after one Node-job retry. Later
heads must pass their own required exact-head checks before merge. The
[retained warm GCP report](https://github.com/psvensson/lagrange/blob/e83dfd2d371e45ddd288829568d76744fa0ce448/docs/development/handover-2026-11-28/reports/ab-gcp-comparison-report.md)
identifies the measured source; the separate OE source run supplies the local
startup and native evidence. The previous
PR #240 trial and this candidate's shared-host/count-one trial remain failed
historical results in
[OE PR #114](https://github.com/psvensson/lagrange-object-environment/pull/114) and
[OE PR #115](https://github.com/psvensson/lagrange-object-environment/pull/115).
The separately retained published-package proof remains blocked before image
creation by the historical Lagrange startup defect.

The deployment installs a fresh demonstration graph through public Images APIs.
Its operator can read the Project, `root`, `target`, and the successfully
provisioned Environment objects; the `denied` member retains its independent
authorization check. Credentials and authority remain in the service and native
transport.

The canonical EnvironmentProvisioner installs the stock Theme. Fresh demo setup
then installs `development/themes/native/v1`, named `Native development`, with
one `text.primary` override at `development/themes/native/v1/tokens/text.primary`,
and deliberately selects it in `environment/catalog` before serving. The stock
graph is unchanged. The foreground is a bounded dark color derived from the
launch nonce; different nonces can share a color. The ordinary Project member
`environment-catalog` opens the catalog, and its Theme/token references use the
same inspector navigation as application objects.

Startup and explicit Refresh resolve the actual catalog through authorized reads
and await native styling before readiness. No member is selected automatically.
A missing, denied or malformed Theme withdraws styling, reports a fixed nonready
status and allows Refresh to retry. The default viewer displays changes on Refresh. The live viewer follows server changes.
This appearance applies to semantic tool panes, not unrelated desktop chrome.
The launcher creates a fresh image. A future retained reopening path must not
reinstall this derived default or reset customization.

### Fresh YAXO application

Add `--application yaxo` to the source-development command to install and parse
the pinned Cuis application. Each run starts with an empty image. This workload
has a fixed 40-minute startup limit and 45-minute end-to-end qualification
limit, with 15 seconds reserved for cleanup. These are experimental resource
limits. The ordinary source browse keeps its 10-minute startup and 15-minute
end-to-end limits.

The first instrumented three-process run spent 293 seconds installing the
standard image and was still importing YAXO when the original 600-second
startup limit expired. Two earlier runs reached tokenizer initialization by
that limit. The `fresh-yaxo-first-install` evidence manifest identifies the
selected workload, its actual timing and the phases reached.

A subsequent fresh install on three source processes reached deployment
readiness in 970 seconds from seed setup. The native window mapped, the
authenticated network edit passed, and the cohort closed in 1.18 seconds.
The full run took 16 minutes 59 seconds. Tokenizer initialization took
422 seconds. [Source acceptance run](https://github.com/psvensson/lagrange-object-environment/actions/runs/47766754275/job/146453591139)

Use one launcher mode per run. `--live` opens the ordinary live Project.
`--application yaxo` installs the parsed application in a fresh image.

## Runtime choices

The launcher admits one explicit identity pair, defined by
[`runtime-selection.js`](runtime-selection.js):

| Choice | Lagrange identity | Images checkout |
| --- | --- | --- |
| `--lagrange-checkout PATH --host-id NAME` | Source commit `ea27d5847bce68e8340e3456b23fdf1d6e1662f4`, manifest version `0.4.3` | `dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7` |
| No source option | Locked `lagrange-server@0.4.0`, package gitHead `07206ba1c8bb396f4eb097a753915bb34580d824` | `caf72f26d6a28a6901aea876a49d22311e29cf21` |

Source selection never resolves the installed package. A missing or invalid
selection fails; it does not switch to the other choice or to mock storage.
The launcher checks the manifest version for each identity, `0.4.3` for the
source checkout and `0.4.0` for the published package. The source checkout
must match the full commit above, including after upstream main advances.

Source admission requires the repository root, exact HEAD, a clean index and
working tree, no added runtime source files, the tracked lockfile, and the
declared public `src/public-api.js` entry. Ignored additions beneath runtime
source paths are also refused. Installed root `node_modules` is permitted.
Install dependencies before launching; the launcher performs no installation or
compilation. Later module-import/dependency errors remain failures under the
worker's process owner.

## Run the source-development demo

Prepare clean checkouts at the source and Images revisions above. Install
Lagrange's locked dependencies and build the native executable before starting
the cohort. Follow `AGENTS.md`'s temperature and serial-execution rules for
local installation, builds and tests; the configured CI lane supplies the
complete remote verification.

From the Object Environment repository root:

```sh
npm ci --prefix /absolute/path/to/lagrange-source --no-audit --no-fund
npm run demo:native -- \
  --lagrange-checkout /absolute/path/to/lagrange-source \
  --host-id "$(hostname)" \
  --images-checkout /absolute/path/to/lagrange-images \
  --native-binary /absolute/path/to/lagrange-host-linux
```

### Edit the parsed YAXO text

Add `--application yaxo` to the source launch command above. The seed installs the
pinned Cuis application, parses `<note lang="en"><to>Tove</to></note>` and exposes
its text node as the Project member `application/text`. The launcher opens
that member with the editor credential. Replace `Tove` in the GTK field and
press Enter. A successful edit rereads the image value. A conflict rereads the
winner. If the result is uncertain, return to that text node and click Refresh
before choosing whether to submit another edit.

To watch the same object from a second process, set `ENDPOINT` to the origin
shown in the first window and `RUN_DIRECTORY` to the private directory printed
by the launcher. Run this while the first window is open.

```sh
/absolute/path/to/lagrange-host-linux view --live \
  --endpoint "$ENDPOINT" --image native-cluster-demo --project integration \
  --credential-file "$RUN_DIRECTORY/credential" --member application/text
```

The second window follows edits automatically under the read-only operator
credential. Close it before closing the original demo. The standalone
`Native live observation` workflow exercises the two YAXO GTK Sessions against real
Images on SQLite. The `native-source-yaxo-edit` job runs the same actions after
three source processes form and the seed finishes provisioning.

The first successful two-window source run used candidate `df97a34`. It completed
in 20 minutes 50 seconds. The independent seed snapshots recorded the parsed
text getter changing from `Tove` at frontier 4402 to `Final` at frontier 4407.
The two GTK Sessions and the source cohort closed cleanly.
[Source run and retained evidence](https://github.com/psvensson/lagrange-object-environment/actions/runs/47767115224/job/146454736788)

Use the actual machine name as `--host-id`; it is retained as `physicalHostId`.
The `local-research` profile places all three processes on that one physical
host and assigns each runtime a distinct modeled host ID,
`oe-local-research-<node UUID>`. Only the seed declares
`formation.declaredHostCount: 3`; joiners make no formation declaration.
Distinct node UUIDs, nine distinct listener ports, loopback advertised addresses
and separate fresh data directories remain required. The configured message-group and partition
replication counts remain three.

This topology follows the upstream
[`lab-single-host` recipe at `82d82582`](https://github.com/psvensson/lagrange/blob/82d82582840a6c68203f5157c4cfb29ff10a56ef/test/distributed/harness/real-product-deployer-lagrange.js).
The associated
[research findings](https://github.com/psvensson/lagrange/blob/82d82582840a6c68203f5157c4cfb29ff10a56ef/solve/quests/scenario-a-research-substrate-ladder/evidence/stage1-findings.md)
record an earlier shared-host/count-one spread failure and the explicit research
exception using three synthetic host identities. OE applies those topology
semantics through its existing embedded runtime, sequential startup and
loopback-addressed processes. The declaration reports `physicalHostCount: 1`,
`declaredHostCount: 3` and the actual three `modeledHostIds` separately. This
research configuration does not establish physical three-host spread or
host-failure tolerance; configured replica counts do not prove an achieved
voter target.

The native executable needs a display. Build instructions are in
[the Linux host README](../../hosts/linux/README.md). The launcher also requires
`/usr/bin/python3` with its standard library and Linux subreaper/parent-death
support. Its supervisor runs with `-I -S`; the bounded capability check precedes
run-directory allocation. `--help` requires no dependencies or data allocation.
`--data-parent PATH` optionally selects an existing parent directory; every run
creates a private child without replacing existing data.

Startup waits for the three expected active node identities and observes the
seed's public `/readyz` verdict, because the seed's application handle installs
and serves this graph. Worker liveness remains required throughout. Only
HTTP 200 with `ready: true` permits the next stage; HTTP 503 with
`ready: false` permits another bounded read-only probe. No lower readiness
state is reconstructed from membership or private control-plane rows.

The same probes retain bounded public reason, phase, stage, publication and
recovery fields for diagnosis. Optional diagnostic fields cannot change the
canonical serving verdict. The cohort records the first and latest completed
readiness observations with their own round and elapsed time; it records no
polling history. A missing result stays `null`, and an older readiness result
does not describe a later membership round. The two observations can show an
endpoint change but cannot prove uninterrupted progress or stagnation.

The seed installs the real Images schema and demonstration graph once.
Any refusal, including `FORMATION_PENDING` after a ready probe, fails the run
without retrying the write. The 600-second source browse startup budget
includes the actual native client's `native-viewer-ready` event after its window maps.
The interactive session itself has no lifetime timeout. The configuration
delegate produces the nodes, topology declaration and selected startup budget
together; the launcher consumes that record for the interactive and acceptance
paths. The pure [`demo-limits.js`](demo-limits.js) delegate supplies their fixed
bounds.

The first tour opens the Project, inspects `root`, follows its reference to
`target`, and uses Back/Forward to revisit those objects with fresh authorized
reads. The location shows the completed image/object identity. A distinct new
visit after Back discards Forward; Refresh rereads Theme, Project and selection
without appending a visit. History is transient and holds at most 64 ordinary
reference identities, without records or credentials. Restricted objects show
an explicit denial at their location; pinned historical refs are unsupported.
The catalog/Theme/token graph is navigated the same way. Remote editing, method
replacement, live observation and native Session/Theme following retain their
separate contracts.

## Launch feedback

The interactive launcher prints each reported stage with total elapsed time.
While waiting, it repeats the last report every five seconds and shows how
long ago that report arrived. For example, the format is:

```text
[0.0s] Checking runtime prerequisites
[5.0s] Still waiting for the session; last reported stage: Checking runtime prerequisites; reported 5.0s ago
```

A reminder describes the last report; it does not measure forward progress or
say that the named operation remains incomplete. Some stage reports are receipts
for work already completed. No percentage, completion estimate, readiness
verdict or deadline extension is inferred from elapsed time. A new report resets
only its own age, while the total launch clock continues.

Periodic output pauses after the cohort's actual `Ready: ...` report and resumes
when a later cleanup or source-recheck stage arrives. Ctrl-C or SIGTERM first
reports that cancellation was requested and session cleanup is still awaited.
Only the session's return admits a clean terminal message; a cleanup failure
remains a failed command. The cancellation exit statuses remain 130 and 143.

The reporter stops its timer at closure or output failure and waits for the
stdout writes it admitted. An output failure requests the existing session's
cancellation/cleanup and fails the command, including a failure writing the
terminal message. It cannot turn an output error into successful signal
cancellation. The machine-readable provenance, source-acceptance events and
their existing elapsed fields are unchanged; reminder ticks add no evidence.
`--help` and argument rejection start no reporter or runtime.

## Real source acceptance

The automatic [Native source development workflow](../../.github/workflows/native-source.yml)
runs on pull requests and pushes to `main`. It checks out the exact source pair,
proves the published package is absent, and compiles both native artifacts before
starting any runtime. Its entry point takes the compiled action test first:

```sh
xvfb-run -a -s "-screen 0 1280x1024x24" node test/native-cluster/run-source.js \
  /absolute/path/to/compiled/native_cluster-test \
  --lagrange-checkout /absolute/path/to/lagrange-source \
  --host-id "$(hostname)" \
  --images-checkout /absolute/path/to/lagrange-images \
  --native-binary /absolute/path/to/lagrange-host-linux
```

The harness calls the same launcher and cohort as the interactive demo. It
requires the actual CLI window, then runs the production GTK Back/Forward and
ordinary-reference journey against the same service. Both directions must show
fresh denial after revocation of a previously readable root/target pair, before
explicit Refresh withdraws the Theme. Private seed controls
obtain independent full before/after graph and history snapshots; their equality
must hold after the read-only journey. These controls exist only on the parent's
private IPC channel after installation.

The complete source browse acceptance is bounded to 900 seconds, with semantic work
cancelled by 885 seconds to retain 15 seconds for cleanup. Its 600-second startup
budget covers worker startup, membership and seed readiness, image installation,
the baseline snapshot, unauthenticated refusal and actual mapped CLI. Each
operation retains its existing shorter cap and the overall remaining budget.
These limits were fixed before the first accepted local research run; the
harness never extends them in response to a slow or failed stage.
The CI proof step has an 18-minute outer ceiling. A later source recheck,
child-closure failure or credential-cleanup failure prevents the acceptance
event. Mechanical tests and a mapped fixture window do not establish this live
result. Earlier shared-host source trials and the separate historical package
method retain their original 160-second startup and 500-second overall bounds.

The accepted run mapped the actual CLI at 131.189 seconds on the source-run
clock and completed at 142.772 seconds. Those are observations of one fresh
journey; the fixed 600/900-second contract remains in force, and the result does
not establish a performance benchmark, retained restart or physical host-failure
tolerance.

## Process and evidence lifetime

Closing the interactive window, Ctrl-C, SIGTERM or a node failure stops the
owned process groups. Each demo supervisor retains its payload and adopted
descendants through reaping. Its 12-second graceful-closure allowance precedes
forced termination; escalation or an abnormal descendant exit is a cleanup
failure. Parent death initiates the same bounded drain. Unexpected supervisor
loss is incomplete custody; the parent does not infer ownership from a numeric
group ID. Processes escaping the supervised group remain outside that guarantee.
The Rust action test has its existing separate direct-child acceptance owner.

Workers close the read service, the public Images deployment and their retained
raw runtime handle. The public `LagrangeBackend({runtime})` constructor retains
its existing start/stop policy. A forwarding observer preserves delegated stop
failures even when a later idempotent stop succeeds.

Node environment values come from the generated topology. Ambient cluster and
Node loader/test settings are excluded; each source node receives its own modeled
`NODE_HOST_ID`, matching its runtime configuration, and joiners receive the
explicit seed address. The pinned bootstrap REST listener binds all interfaces;
local advertised addresses do not
establish loopback-only binding for every Lagrange listener. The application
read service has its separate loopback HTTP policy.

The printed private run directory retains data, provenance and bounded logs.
Normal cleanup removes its credential. Ordinary logs retain a 4 MiB prefix;
separate bounded diagnostic records preserve initialization, operation, protocol
and cleanup failures, plus the existing worker shutdown ceiling. Before its
unchanged ten-second forced exit, a worker emits `OE_DEMO_SHUTDOWN_CEILING` on
the private diagnostic channel. Its `shutdown-ceiling` phase records whether
initialization or lifecycle stop was pending, stop fulfilled or rejected, or no
lifecycle was acquired, together with the bound and elapsed milliseconds.
A fulfilled stop with a ceiling record means the process remained alive after
that stop returned; it does not identify the resource keeping it alive. A
pending stop does not by itself establish a lower-runtime defect. This record
does not extend cleanup or make an abnormal exit successful.

Full snapshots use two exclusive mode-600 files capped at
1 MiB each, with sequence/length/hash/provenance receipts within the existing
16 KiB IPC reply bound.

CI evidence export is opt-in through `OE_SOURCE_EVIDENCE_DIR` and uses a narrow
allowlist: sanitized `manifest.json`, `diagnostics.json`, `receipts.json`, and
the two generated-graph snapshots only after independent validation. Credentials,
worker configuration, raw logs and the entire private run directory are excluded.
The manifest records the `local-research` profile, separate physical and modeled
topology, and numeric source bounds. The exporter copies and validates the
configuration owner's topology declaration. It includes bounded first/latest
readiness details through the same field catalog used by the probe; missing or
malformed optional fields are `null`, and truncated reason arrays are explicitly
marked.
See [the acceptance contract](../../docs/architecture/native-cluster-acceptance.md)
for the diagnostic schema, proof limits and historical failures.

## Published-package proof

The [Published package acceptance workflow](../../.github/workflows/native-cluster.yml)
is explicitly manual (`workflow_dispatch`). It retains the original locked
package, Images `caf72f2` checkout, one-runtime harness and real failure result:

```sh
npm ci --prefix examples/native-cluster
xvfb-run -a node test/native-cluster/run.js \
  /absolute/path/to/compiled/native_cluster-test \
  /absolute/path/to/clean/lagrange-images-at-caf72f2
```

This proof remains blocked at the recorded package startup defect. Bead `llh`
remains open. Source-development success cannot satisfy it, and this manual
workflow is not an automatic release interlock. The package needs its own
reviewed repair, publication and installed-startup acceptance.

For an existing authorized endpoint, use the Linux executable's documented
`view` command. The standalone development service accepts `OE_CLUSTER_CONFIG`
with a private `credentialFile`, the pinned public Images `imagesRuntime` URL,
unused `dataDir`, distinct `restPort`/`adminPort`/`transportPort`, and a label
`nonce`. Its default selection remains the published package. It provisions a
new graph; it is not an attachment or migration command for an existing image.

### Observe the open Project

Use the usual source demo command with `--live` to open the authenticated
read-only live viewer. For example, from the Object Environment checkout:

```sh
npm run demo:native -- --lagrange-checkout "$LAGRANGE_SOURCE" --host-id "$(hostname)" \
  --images-checkout "$IMAGES_SOURCE" --native-binary "$NATIVE_BINARY" --live
```

The same private reader credential opens the Project and its root member.
The mapped viewer follows the Theme, Project, and selected object as another
authorized writer commits. Select a reference to build a Back/Forward history.
After a reported observation or Theme read failure, use Refresh to reopen the
affected observation and reread the current state.

The separate `Native live source acceptance` workflow runs this executable and
the real GTK action on the guarded three-process source deployment. Select
**Run workflow** in GitHub Actions, or include `[run-native-live-source]` in a
pull request description to request that run for the proposed revision.
Only this acceptance mode installs a private, fixed writer on the seed.
