# hosts/linux — native Linux Component host (ADR 0013 L1)

The existing `lagrange-host-linux` executable provides `view`, which opens a
read-only GTK Project/inspector connected to the authorized Images read service;
`check-locale` diagnoses locale and embedded numeric JSON handling; its default
mode retains the offscreen GLB portability proof. The viewer embeds
the ordinary Environment modules in QuickJS and runs no Node/browser subprocess.
It is a bounded integration client, not a production identity or deployment stack.

## Launch the viewer

From this directory, with GTK4/OpenSSL development libraries and the pinned Rust
toolchain available:

```sh
sensors
CARGO_BUILD_JOBS=1 nice -n 15 cargo build --locked --bin lagrange-host-linux
sensors
./target/debug/lagrange-host-linux view \
  --endpoint https://read-service.example:8443 \
  --image IMAGE_ID --project PROJECT_ID \
  --credential-file /path/to/viewer.token
```

The credential file must be a private regular file (for example mode 600), supplied
by the trusted read-service deployment. Add `--ca-file /path/to/ca.pem` for a
private CA. TLS certificate/hostname verification remains enabled. Plain HTTP is
allowed only for literal loopback. The endpoint is the application read service,
not a Lagrange inter-node listener.

Startup reads only the Project and opens an empty inspector. Click a member to
read it, then follow inspector reference buttons. `--member KEY` explicitly
requests one initial member selection. Refresh rereads the Project and current
selection. Failed refresh visibly disables stale panes until reconnection.
Close, SIGINT and SIGTERM cancel network work and drain the session; incomplete
shutdown exits with failure under an eight-second process ceiling.

Direct launches preserve the user's nonnumeric locale categories and establish
`LC_NUMERIC=C` before any application worker starts. GTK cannot reset it later.
An unavailable locale requested by the environment fails explicitly at startup.
To inspect the effective categories before/after GTK and actual numeric JSON
results without a service or credentials, run:

```sh
LC_ALL=sv_SE.UTF-8 ./target/debug/lagrange-host-linux check-locale
```

This fixed, no-argument support command needs a display; use `xvfb-run -a` on a
headless machine. It emits one `native-locale-check/v1` JSON report and closes its
JavaScript actor before exiting. See [process locale and diagnosis](../../docs/architecture/native-cluster-viewer.md#process-locale-and-diagnosis)
for the fields and proof limits.

The service must already be running with its runtime, installed read binding,
authentication and grants. The executable never provisions an image or infers
access from membership. Native editing, compilation, observation and production
SSO remain outside this viewer. See
[the viewer architecture](../../docs/architecture/native-cluster-viewer.md) and
[the read-service decision](../../docs/decisions/0017-authorized-read-service.md).

For a fresh local development graph, use the
[source-development launcher](../../examples/native-cluster/README.md) with
explicit `--lagrange-checkout` and `--host-id`. It selects Lagrange
`22b502ad77784f4c7b1ca9d082c6c86cbc9ac778`
([measured performance candidate](https://github.com/psvensson/lagrange/commit/22b502ad77784f4c7b1ca9d082c6c86cbc9ac778)
selected on 2026-11-29, manifest version `0.4.2`) and Images
`dc4266c664002e69ad5ca0b67dd0b7f094c8d8e7`, starts three separate processes on
one physical host, and follows the documented local research topology with
three distinct modeled host identities and a seed-only declared host count of
three. The launcher retains `--host-id` as physical-machine provenance, observes
the seed's canonical public `/readyz` verdict and attempts graph installation
once. Evidence distinguishes the one physical host from the three modeled
identities. Configured replication count three does not establish an achieved
voter target or physical three-host resilience.

This source configuration passed
[live acceptance at PR #116 head `64c8d17`](../../docs/architecture/native-cluster-acceptance.md#first-accepted-local-research-journey-2026-11-29)
in 142.772 seconds, including real Images installation, actual CLI mapping at
131.189 seconds, native navigation/denial/revocation, independent unchanged
history and clean closure. These times use the source-run clock and exclude
dependency installation and compilation. Ordinary checks passed on that head
after one Node-job retry. Subsequent heads must pass their own required
exact-head checks before merge. Bounded public readiness details from the first and latest completed
probes accompany the unchanged serving gate. Its automatic PR/main gate requires
the actual mapped CLI window, GTK navigation,
denial, revocation, independent unchanged history and complete cleanup within
fixed bounds of 600 seconds through mapped CLI startup and 900 seconds
overall. Semantic work is cancelled by 885 seconds, reserving 15 seconds for
cleanup. Earlier shared-host/count-one source trials remain failed historical
results under their original 160-second startup and 500-second overall bounds.
The accepted fresh journey does not establish a performance benchmark, retained
restart or physical host-failure tolerance.

The separately invoked manual published-package proof retains locked
`lagrange-server@0.4.0` and Images `caf72f2`; its build-provenance defect still
blocks image creation and `llh` remains open. Source success cannot satisfy
package acceptance. See [the live acceptance contract and historical failure](../../docs/architecture/native-cluster-acceptance.md).

The default graphics mode runs the exact checked-in GLB renderer Component core
binary (`test/browser/components/glb/glb.component.wasm`) under Wasmtime with
native `wasi:webgpu`, `wasi-gfx:surface` and `lagrange:assets/provider` imports.

## What L1 proves (and what it does not)

**Proven (deterministic, CI-gated):** the unmodified Component executes and
renders a real shaded GLB mesh on a real GPU outside the browser, and the
portability contract's key invariants hold natively — artifact identity, a real
render, per-instance asset isolation, and explicit failure on a denied asset.

**Not yet proven (follow-up Bead):** an **on-screen GLB Component** surface.
L1 uses a headless offscreen `wasi-gfx:surface` realization (the native analogue
of the browser CI's `TextureRenderTarget`). The visible-window proof is a
separate, narrower surface-realization task. **Do not** treat the GTK viewer window as proof of an on-screen GLB surface.

This is a **native Component host / proof**, not a `LinuxRendererAdapter`: it
hosts one Component instance and exercises its graphics lifecycle. The six-op
`RendererAdapter` portability falsification is reserved for **L3**.

## The headline result

- **browser proof artifact hash == native proof artifact hash**
  (`same_component_hash` asserts the sha256 of the binary both hosts run).
- **native dependency graph contains:** Wasmtime, wasi-gfx (`wasi-webgpu` /
  `surface`), native host code.
- **native dependency graph does NOT contain:** jco, DOM, browser, Node.

## Layout

```
hosts/linux/
  Cargo.toml          pinned deps (see Toolchain below)
  Cargo.lock
  rust-toolchain.toml pinned Rust (wasmtime 47 needs >= 1.94)
  src/lib.rs          the host: GlbHost + offscreen surface-webgpu + readback
  src/main.rs         manual driver (prints hash + mesh stats, optional PPM dump)
  tests/
    l1_portability.rs the falsification suite (5 tests)
```

The Component binary and the GLB assets (`box.glb`, `box-big.glb`) are consumed
**read-only** from `test/browser/`; they are never copied, rebuilt, or modified.

## Run

The native executable regression requires a real Swedish UTF-8 locale so it can
detect comma-decimal corruption and prove nonnumeric localization survives. On
Debian/Ubuntu, install and generate it before running the native suite:

```sh
sudo apt-get install -y locales
sudo localedef -i sv_SE -f UTF-8 sv_SE.UTF-8
LC_ALL=sv_SE.UTF-8 locale decimal_point
```

The last command must print a comma. The test checks this itself and fails if the
locale is missing; it does not silently substitute C or skip. Only the actual
executable children select Swedish locale, so there is no process-global locale
mutation in a Rust test worker.

```
CARGO_BUILD_JOBS=1 nice -n 15 cargo test --locked --test l1_portability -- --test-threads=1
CARGO_BUILD_JOBS=1 nice -n 15 xvfb-run -a cargo test --locked -- --test-threads=1
CARGO_BUILD_JOBS=1 nice -n 15 cargo run --locked -- --dump-ppm /tmp/frame.ppm   # manual, writes a frame
```

The L1 tests run headless (offscreen surface); a real GPU/Vulkan driver is used
if present, otherwise Mesa (llvmpipe/lavapipe). The L2/L3 GTK tests call
`gtk4::init()` and need a display (CI uses Xvfb, see `.github/workflows/ci.yml`).

## Toolchain / dependency pins (reproducibility)

- **Rust** pinned via `rust-toolchain.toml` (`1.98.0`, minimal). wasmtime 47
  requires rustc >= 1.94. Always let the toolchain file select the compiler
  (plain `cargo ...`, never `rustup run stable cargo ...`, which bypasses the
  pin) and pass `--locked` so Cargo.lock is never silently rewritten. Note the
  sibling `renderer-component/rust-toolchain.toml` deliberately pins a DIFFERENT
  compiler (1.89.0): it is the one that reproduces the checked-in Component
  bytes this host pins by sha256 (see `docs/renderer-component.md`).
- **wasi-gfx-runtime** pinned to an **exact git revision**
  (`772bc344d3d0e24ba2d3ee29fc0033fc6ccea81d`), NOT `main` — the
  Wasmtime/wgpu/wit-bindgen combination is tightly coupled. That revision pins
  `wasi:webgpu@0.3.0-rc.2` and `wasi-gfx:surface@0.2.0` with WIT deps
  byte-identical to `renderer-component/wit/deps`, and ships native Wasmtime
  host crates (`wasi-webgpu-wasmtime`, `surface-wasmtime`, `frame-buffer-wasmtime`).
- `Cargo.lock` is checked in.

## Architecture (headless offscreen — "Option C")

- Real `wasi:webgpu` host (`wasi_webgpu_wasmtime::add_to_linker`).
- Real `wasi-gfx:surface/surface` host (`surface_wasmtime::add_surface_to_linker`)
  with a dummy offscreen `GfxWindow` (raw window/display handles never used).
- **Custom** `wasi-gfx:surface/surface-webgpu` host (`OffscreenContext` via a
  bindgen `with` remap): hands the Component a host-owned offscreen texture
  (`RENDER_ATTACHMENT | COPY_SRC`, Bgra8unorm) created on the Component's own
  device; `present()` copies it to a readback buffer and captures BGRA bytes.
  The Component cannot tell which realization it got (same seam as the browser
  CI `TextureRenderTarget`).
- **Per-instance isolation:** one `Store` per Component instance; the
  `lagrange:assets/provider.load` allowlist is a per-instance field.

## Implementation findings (recorded in Bead hqt)

1. **A readback command buffer must actually be submitted.** `buffer_map_async`
   does NOT execute pending/unsubmitted command buffers — the all-zeros bug.
   `present()` encodes the copy, calls `queue_submit` on the Component's queue,
   then maps/polls.
2. **Queue identity is obtained through the public native host API.**
   `wasi_webgpu_wasmtime::Device.queue` is `pub(crate)`; the host captures the
   `QueueId` via the public `HostGpuDevice::queue` host method (which pushes the
   device's `Arc<QueueId>` into the ResourceTable).
3. **Wasmtime `Linker::instance()` is define-only.** You cannot shadow/intercept
   a single method inside `wasi:webgpu` without replacing (and wiping) the whole
   interface subtree — so the design must not depend on method
   shadow/interception.
