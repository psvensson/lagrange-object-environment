# Lagrange Object Environment

A live object computing environment for Lagrange Images.

The environment is not an IDE wrapped around an image and not a desktop full of applications which happen to use image objects. The image **is** the persistent workspace/world. This project provides the human interaction layer through which that world is presented, manipulated, programmed and shared.

The core inversion is:

```text
traditional GUI
application -> owns data -> builds widgets -> user manipulates widgets

Lagrange Object Environment
image objects -> presentations -> commands -> authorized image operations
```

A rendered thing retains the identity of the object it presents. The same object may have many presentations: a list row, source fragment, inspector, graph node, topology view or domain-specific editor. Operations are commands on semantic objects rather than arbitrary widget callbacks.

## Native viewer

The Linux executable can open a Project and inspect its members through the
[authorized read service](docs/decisions/0017-authorized-read-service.md). It uses
the ordinary Environment core and native GTK controls, with explicit refresh and
no desktop Node process. See [build and launch instructions](hosts/linux/README.md)
and the [current scope](docs/architecture/native-cluster-viewer.md). Service
bootstrap, authentication and actual cluster acceptance are separate from the
native transport/window proofs.

The [local source-development launcher](examples/native-cluster/README.md)
explicitly selects [Lagrange main as of 2026-12-07](https://github.com/psvensson/lagrange/commit/ea27d5847bce68e8340e3456b23fdf1d6e1662f4)
(`ea27d584`, manifest version `0.4.3`) with Images
`dc4266c`. Its local research configuration runs three processes on one physical
host, assigns three distinct modeled host identities and declares a host count
of three on the seed, following the
[documented upstream research recipe](https://github.com/psvensson/lagrange/blob/82d82582840a6c68203f5157c4cfb29ff10a56ef/test/distributed/harness/real-product-deployer-lagrange.js).
Provenance reports physical and modeled topology separately; this configuration
does not establish physical three-host resilience. The
[first accepted source journey](docs/architecture/native-cluster-acceptance.md#first-accepted-local-research-journey-2026-11-29)
used Lagrange `22b502ad` and passed at PR #116 head `64c8d17` in 142.772 seconds, including the actual mapped
CLI, native navigation/denial/revocation, unchanged history and clean closure.
The source browse bounds remain 600 seconds through mapped CLI startup and 900 seconds
overall, with semantic cancellation at 885 seconds. Ordinary checks passed on
that head after one Node-job retry. Later heads must pass their own required
exact-head checks before merge.
The launcher retains the canonical seed `/readyz` gate and bounded first/latest
public readiness observations. Earlier failed trials, including the November 29 candidate's
shared-host/count-one trial in PR #115, retain their original topology and
160-second startup bound. The automatic PR/main
source gate and the separately invoked published-package
proof have distinct identities. The historical `lagrange-server@0.4.0` startup
failure remains open in `llh`; see [the acceptance contract](docs/architecture/native-cluster-acceptance.md).

## System boundary

```text
Lagrange / trusted control plane
  cluster, authentication, principal/group resolution
  root authority issuance/revocation and policy
        |
Lagrange Images
  persistent language-neutral object world
  Project/history/artifact/language semantics
  object identity and execution-time authority enforcement
        |
Lagrange Object Environment
  presentations, commands, perspectives
  Project/history/collaboration UX, generic tools and composition
        |
Client/rendering substrate
  graphics, text, input, accessibility and transient session state
```

`lagrange-images` deliberately has no durable grant object. Authority travels beside an activation as transient execution context; references and durable image objects never become authority tokens. The environment consumes public authorized APIs and drives sharing flows without inventing a second ACL model.

This repository should remain an ordinary consumer of public `lagrange-images` APIs. If the environment needs to reach into image internals, that is evidence of a missing image-level abstraction rather than permission to couple the projects.

## Vocabulary

- **Image** — the complete persistent world and workspace. There is deliberately no second Workspace container.
- **Project** — language-neutral semantic organization inside an image. The durable Project model belongs to Lagrange Images and should use ordinary image objects/relationships rather than a special backend container; this environment owns how Projects are navigated and worked with.
- **Presentation** — a semantic view of an object in a context. Presentation does not own the object and does not confer authority.
- **Command** — an inspectable operation applicable to semantic subjects. Invocation eventually crosses an authorized lower-level boundary.
- **Perspective** — a durable arrangement/intention for viewing and working with part of an image. It can itself be represented by ordinary image objects.
- **Session** — ephemeral interaction state for one connected client: focus, pointer state, open menus, drags, carets and other UI churn.
- **Compositor** — arranges presentations. Overlapping windows are one possible policy, not the primitive model.

## Why image = workspace

A separate workspace abstraction would duplicate the image's persistence and object graph. The legitimate needs usually attributed to workspaces are handled independently:

```text
per-user arrangement       -> Perspective
semantic organization      -> Image-level Project
subset / current focus     -> Perspective subject/query
purpose-specific layout    -> multiple Perspectives
access to only part        -> authority below the environment
current UI mechanics       -> Session
```

This keeps one ontology: Projects, Perspectives and the objects they refer to can all live in the same persistent world without pretending that a second container owns them.

## Identity and sharing

Authentication and root authorization policy live below the environment. The environment should receive an authenticated principal/session and authorized APIs; it should not need to understand passwords or make authorization decisions from email addresses.

The inherited invariant is important:

```text
reference != authority
```

Seeing or carrying an `ObjectRef` must not by itself authorize dereferencing or mutating the target. A Perspective or Project reference likewise grants nothing by itself.

The current `lagrange-images` authority algebra is exact-match and object access does not recursively follow refs. A future "share this whole Project" operation therefore needs an explicit lower authority contract; Project membership must not silently become transitive capability.

## Initial shape

The first implementation is deliberately headless. It defines small environment-level models and tests their boundaries before choosing a renderer or GUI toolkit.

```text
src/model.js
  Presentation
  Command
  Perspective
  Session

src/index.js
  public exports
```

Run with Node.js 22.13+ on the 22.x line, or 23.4+:

```sh
npm test
```

## Where to read next

The [authorized read-service host](hosts/image-read-service/README.md) provides
authenticated Project and object reads through an operator-supplied deployment.
The service contract is tested. The native source journey has passed its
automatic development gate at the recorded experimental head; later heads
require their own exact-head verification. Published-package acceptance
remains a separate manual proof and an open dependency. See
[the native acceptance record](docs/architecture/native-cluster-acceptance.md)
for both identity pairs, the accepted local research journey and earlier failed
trials.

1. [Architecture](docs/architecture.md)
2. [Core concepts](docs/concepts.md)
3. [Projects and collaborative work](docs/projects-and-collaboration.md)
4. [Identity, authority and sharing](docs/security-and-sharing.md)
5. [Roadmap](docs/roadmap.md)
6. [Architecture decisions](docs/decisions/README.md)

The real YAXO application proof uses the built-in SQLite module. See
[test input provenance](test/fixtures/yaxo/README.md) for reproducible source export.
