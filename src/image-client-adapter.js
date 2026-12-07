import {observeChanges, createSharedObservationFeed} from './image-observation.js';
import {imageReadFailureCode} from './image-read-connection.js';
import {createCommandDispatcher} from './command-dispatcher.js';
import {decodePerspective, encodePerspectiveRecord, encodePresentations} from './perspective-projection.js';

/**
 * The ImageClientAdapter: the single owner of the Object Environment ->
 * Lagrange Images interaction (docs/ownership.md).
 *
 * This module composes the three verified pure cores against a REAL
 * lagrange-images runtime:
 *   - perspective-projection.js  (ADR 0012)  [child-object form; save/load planned]
 *   - image-observation.js       (ADR 0009 as superseded by substrate ADR 0070) -> observe()
 *   - command-dispatcher.js      (ADR 0010)  -> dispatch()
 *
 * Renderer-independence and ADR 0002 are preserved by injection: the adapter
 * takes the lagrange-images public surface as an injected `client` and never
 * imports the substrate itself. `src/` stays dependency-free; the real wiring
 * lives in an integration test that resolves the sibling repo.
 *
 * Scope honesty: the leaf/edge probe (`createObject`) and the Perspective
 * save/load round trip (`savePerspective`/`loadPerspective`) are both proven
 * against a real runtime. The Perspective uses the ADR 0012 indexed form
 * (formatVersion 3): a Perspective object holding its ordered presentation
 * refs in its indexed part, plus one child object per presentation — created
 * presentations-first, Perspective-last (the Perspective is the commit point,
 * substrate ADR 0064 §6).
 */

// A Perspective-class / probe record uses the ADR 0008 shape vocabulary, but
// only the parts image-creation-binding/v1 can express: leaf (text) fields and
// ref/pinned-ref edge fields. Nested values and metadata are not writable here.
const PROBE_SHAPE_SLOTS = Object.freeze([
  {id: 'probe-title', name: 'title'},
  {id: 'probe-subject', name: 'subject'},
  {id: 'probe-count', name: 'count'},
  {id: 'probe-flag', name: 'flag'},
]);

// The callable-interface/v2 record type for the probe: title is a leaf string,
// subject is an edge target id travelling as a string (the lane canonicalizes
// it to a ref host-side), count/flag are the canonical scalar Values (integer
// s32, boolean bool) that prove browsing already handles heterogeneous scalars.
// Declared once so the interface and the call agree.
const PROBE_TYPE_NAME = 'probe';
const PROBE_TYPE_DECLARATIONS = Object.freeze({
  [PROBE_TYPE_NAME]: Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'title', type: 'string'}),
      Object.freeze({name: 'subject', type: 'string'}),
      Object.freeze({name: 'count', type: 's32'}),
      Object.freeze({name: 'flag', type: 'bool'}),
    ]),
  }),
});

// The probe mutation lane (image-mutation-binding/v1, ADR 0042/0010): writes a
// leaf slot on an EXISTING object under object/write + an optimistic-concurrency
// version token. Only the leaf title is mutable here (v1 slot writes are
// leaf-only). The substrate requires every mutation record field be MAPPED to a
// slot (image-mutation-binding.js assertFieldMappingCovers), so the record
// carries ONLY the writable title — count/flag are NOT in the mutation type at
// all. They are real browseable scalars on the object (created via the creation
// lane) but deliberately read-only: there is no writable path to them in this
// slice. This is the minimal honest S1 — no clobber risk, no read-modify-write.
const PROBE_MUTATION_TYPE_NAME = 'probe-mutation';
const PROBE_MUTATION_TYPE_DECLARATIONS = Object.freeze({
  [PROBE_MUTATION_TYPE_NAME]: Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'title', type: 'string'}),
    ]),
  }),
});
// Only probe-title is writable: the mutation binding maps the title field alone.
const PROBE_MUTATION_FIELDS = Object.freeze([
  Object.freeze({name: 'title', slot: 'probe-title'}),
]);

// --- The authorized whole-record object-read lane (image-object-read-binding/v1,
// substrate ADR 0068) --------------------------------------------------------
//
// The environment's SINGLE user-facing "read an object" seam. Unlike the
// creation/mutation lanes it maps nothing: the lane returns the COMPLETE
// generic object (every named slot + the indexed part verbatim) plus an opaque
// version token, under require({operation: 'object/read', resource}). The
// composite codec is ref-free, so the record crosses as a record of lists; each
// slot-entry/slot-value carries the canonical JSON of a stored Value as a
// string, so refs/pinned-refs survive as identity (never followed).
//
// `object-record` keys slots by durable slot id; `object-read-result` couples
// the token to the same read the value came from.
const OBJECT_READ_TYPE_DECLARATIONS = Object.freeze({
  'slot-value': Object.freeze({
    kind: 'record',
    fields: Object.freeze([Object.freeze({name: 'value', type: 'string'})]),
  }),
  'slot-entry': Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'name', type: 'string'}),
      Object.freeze({name: 'value', type: 'slot-value'}),
    ]),
  }),
  'object-record': Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'slots', type: Object.freeze({kind: 'list', element: 'slot-entry'})}),
      Object.freeze({name: 'indexed', type: Object.freeze({kind: 'list', element: 'slot-value'})}),
    ]),
  }),
  'object-read-result': Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'version-token', type: 'string'}),
      Object.freeze({name: 'value', type: 'object-record'}),
    ]),
  }),
});

// --- The authorized observation lane (image-observation-binding/v1, substrate
// ADR 0070) -------------------------------------------------------------------
//
// The environment's SINGLE user-facing live-observation seam. The lane scans
// the image's PRIVATE history internally and emits, for each `object.put` the
// caller may `object/read`, ONLY identity + kind + an opaque per-event cursor —
// never the record payload, never the raw global revision. The result cursor
// is an opaque, integrity-protected STRING high-water token (encrypted
// lane-side; the consumer cannot parse, compare or forge it), closing the
// global-revision gap-analysis channel. State disclosure stays in ONE place:
// the consumer re-reads through authorizedReadObject (ADR 0068).
//
// `obs-event` is the declared record {object-id, kind, cursor} (kebab-case
// field names per the composite codec); `obs-result` couples the event list
// to the scan's opaque high-water cursor.
const OBSERVATION_TYPE_DECLARATIONS = Object.freeze({
  'obs-event': Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'object-id', type: 'string'}),
      Object.freeze({name: 'kind', type: 'string'}),
      Object.freeze({name: 'cursor', type: 'string'}),
    ]),
  }),
  'obs-result': Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'events', type: Object.freeze({kind: 'list', element: 'obs-event'})}),
      Object.freeze({name: 'cursor', type: 'string'}),
    ]),
  }),
});

// --- Perspective schema (ADR 0012 indexed form, formatVersion 3) -------------
//
// The Perspective object: leaf slots for scalars, plus an ordered INDEXED part
// of presentation refs (the membership + ordering, one owner). The class has
// an indexed instance Shape (indexed: 'values').
const PERSPECTIVE_SHAPE_SLOTS = Object.freeze([
  {id: 'persp-subject', name: 'subject'},
  {id: 'persp-title', name: 'title'},
  {id: 'persp-layout', name: 'layout'},
  {id: 'persp-format', name: 'formatVersion'},
]);
// The presentation child object: leaf scalars + a ref edge to its subject. No
// ordinal, no perspective back-edge (order/membership live on the parent).
const PRESENTATION_SHAPE_SLOTS = Object.freeze([
  {id: 'pres-subject', name: 'subject'},
  {id: 'pres-id', name: 'id'},
  {id: 'pres-kind', name: 'kind'},
  {id: 'pres-context', name: 'context'},
  {id: 'pres-state', name: 'state'},
]);

// The Perspective creation record: scalar slots travel as strings (layout and
// formatVersion too — the lane stores them as text/integer per the binding),
// and `presentations` is the ONE edge indexed field: a list<string> of
// ref-target ids, canonicalized per-element by the lane (object/edge-write).
const PERSPECTIVE_TYPE_NAME = 'perspective';
const PERSPECTIVE_TYPE_DECLARATIONS = Object.freeze({
  [PERSPECTIVE_TYPE_NAME]: Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'subject', type: 'string'}),
      Object.freeze({name: 'title', type: 'string'}),
      Object.freeze({name: 'layout', type: 'string'}),
      Object.freeze({name: 'format-version', type: 'string'}),
      Object.freeze({name: 'presentations', type: Object.freeze({kind: 'list', element: 'string'})}),
    ]),
  }),
});
const PERSPECTIVE_FIELDS = Object.freeze([
  Object.freeze({name: 'subject', slot: 'persp-subject', edge: true}),
  Object.freeze({name: 'title', slot: 'persp-title'}),
  Object.freeze({name: 'layout', slot: 'persp-layout'}),
  Object.freeze({name: 'format-version', slot: 'persp-format'}),
  Object.freeze({name: 'presentations', indexed: true, edge: true}),
]);

// The presentation child creation record: leaf strings + one edge (subject).
const PRESENTATION_TYPE_NAME = 'presentation';
const PRESENTATION_TYPE_DECLARATIONS = Object.freeze({
  [PRESENTATION_TYPE_NAME]: Object.freeze({
    kind: 'record',
    fields: Object.freeze([
      Object.freeze({name: 'subject', type: 'string'}),
      Object.freeze({name: 'id', type: 'string'}),
      Object.freeze({name: 'kind', type: 'string'}),
      Object.freeze({name: 'context', type: 'string'}),
      Object.freeze({name: 'state', type: 'string'}),
    ]),
  }),
});
const PRESENTATION_FIELDS = Object.freeze([
  Object.freeze({name: 'subject', slot: 'pres-subject', edge: true}),
  Object.freeze({name: 'id', slot: 'pres-id'}),
  Object.freeze({name: 'kind', slot: 'pres-kind'}),
  Object.freeze({name: 'context', slot: 'pres-context'}),
  Object.freeze({name: 'state', slot: 'pres-state'}),
]);

/**
 * Map an ADR 0008 ref/pinned-ref Value to the edge-target string the creation
 * lane expects (parseEdgeTarget: '<id>' or 'pin:<id>@<revision>').
 *
 * The lane RE-HOMES a bare id string into the binding's image, so a ref naming
 * a DIFFERENT image must be rejected here, before the lane — otherwise the
 * adapter would silently point the edge at a same-named object in the wrong
 * image.
 */
function refToEdgeString(ref, imageId) {
  if (!ref || typeof ref !== 'object' || (ref.kind !== 'ref' && ref.kind !== 'pinned-ref')) {
    throw new TypeError(`edge subject must be a ref or pinned-ref Value, got kind ${ref?.kind}`);
  }
  if (ref.imageId !== imageId) {
    throw new TypeError(
      `edge subject must be in image ${imageId}; the creation lane cannot reference ${ref.imageId}`,
    );
  }
  if (ref.kind === 'ref') {
    return ref.objectId;
  }
  return `pin:${ref.objectId}@${ref.revision}`;
}

/**
 * Trusted installation capability, separate from the ordinary client adapter.
 * The host supplies Images' public graph operations; their admission, CAS and
 * conflict semantics remain unchanged. This adapter owns no installed schema.
 * Supplying these dependencies requires the host's service capability; knowing
 * an image or object id never constructs one. No raw service escapes the port.
 */
function createImageProvisioningPort(client) {
  if (!client || typeof client !== 'object' || !client.images || typeof client.images !== 'object') {
    throw new TypeError('image provisioning requires a trusted Images service');
  }
  const {images, provisionShape, provisionObject, objectRef, textValue, integerValue} = client;
  for (const [name, helper] of Object.entries({
    provisionShape, provisionObject, objectRef, textValue, integerValue,
  })) {
    if (typeof helper !== 'function') {
      throw new TypeError(`image provisioning requires public Images helper: ${name}`);
    }
  }
  return Object.freeze({
    provisionShape({imageId, shape} = {}) {
      return provisionShape({images, imageId, shape});
    },
    provisionObject({imageId, object, seed = false} = {}) {
      return provisionObject({images, imageId, object, seed});
    },
    objectRef,
    textValue,
    integerValue,
  });
}

function createImageClientAdapter(client) {
  if (!client || typeof client !== 'object') {
    throw new TypeError('createImageClientAdapter requires the lagrange-images public surface');
  }
  for (const service of ['images', 'invocations', 'executor', 'authority']) {
    if (!client[service] || typeof client[service] !== 'object') {
      throw new TypeError(`lagrange-images client is missing required service: ${service}`);
    }
  }
  const {
    images,
    invocations,
    executor,
    authority: authorityService,
    // Optional for read-only/custom compositions. Images owns compilation and
    // authorized method replacement; the adapter neither compiles nor chooses
    // an execution lane. Both runtime roots supply this service at caf72f2.
    // A composition that omits it can browse, while replacement fails explicitly
    // below. Keep this guard for capability-limited clients.
    compilation = null,
    // Helpers consumed from the public exports (createRuntime's module barrels).
    defineClass,
    installCallableInterfaceV2,
    installImageCreationBinding,
    installImageMutationBinding,
    installImageObjectReadBinding,
    installImageObservationBinding,
    findSmalltalkKernel,
    smalltalkClassObjectId,
    objectRef,
    objectResource,
    parseObjectResource,
    objectVersionToken,
    textValue,
    packCompositeValue,
    unpackCompositeValue,
    normalizeTypeDeclarations,
    authorizedReadProject,
    authorizedRenameProject,
    authorizedDescribeSmalltalkClass,
    authorizedDescribeSmalltalkMethod,
    authorizedReadSmalltalkMethodForUpdate,
    authorizedReplaceSmalltalkMethod,
  } = client;

  if (typeof authorityService.require !== 'function') {
    throw new TypeError('lagrange-images client authority service is missing required operation: require');
  }

  for (const [name, fn] of Object.entries({defineClass, installCallableInterfaceV2, installImageCreationBinding, installImageMutationBinding, installImageObjectReadBinding, installImageObservationBinding, findSmalltalkKernel, smalltalkClassObjectId, objectRef, objectResource, parseObjectResource, objectVersionToken, textValue, packCompositeValue, unpackCompositeValue, normalizeTypeDeclarations, authorizedReadProject, authorizedRenameProject, authorizedDescribeSmalltalkClass, authorizedDescribeSmalltalkMethod, authorizedReadSmalltalkMethodForUpdate, authorizedReplaceSmalltalkMethod})) {
    if (typeof fn !== 'function') {
      throw new TypeError(`lagrange-images client is missing required helper: ${name}`);
    }
  }

  const objectIdFromVersionToken = makeObjectIdDecoder(objectResource, parseObjectResource);

  /**
   * Read one durable Project through Images' authorized VERSION-AWARE semantic
   * seam (Images ADR 0080 `authorizedReadProject`).
   *
   * Returns Images' result UNCHANGED: `{descriptor, versionToken}` — the
   * canonical ProjectDescriptor plus an OPAQUE version token that describes the
   * Project object the descriptor was read from (one read; Images owns the
   * coupling and the token's scope). Images owns the demand,
   * authorization-before-existence ordering, backing member storage unit and
   * canonicalization. The adapter owns only bridging the caller's opaque
   * authority context to the injected runtime's check-only
   * `require(context, demand)`. It never constructs, inspects, caches or
   * broadens a demand/context; it never names the Project's backing object id
   * or a slot; it never inspects, decodes, defaults or mints the token.
   */
  async function readProject({imageId, projectId, authority = null} = {}) {
    return authorizedReadProject({
      images,
      imageId,
      projectId,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * Rename one durable Project through Images' authorized rename seam (Images
   * ADR 0080 `authorizedRenameProject`). The ONLY translation here is the
   * argument name: the Environment's `versionToken` (the token paired with the
   * Project read the caller holds) becomes Images' `expectedVersionToken`, a
   * storage CAS precondition Images enforces. Returns Images' result unchanged
   * (`{versionToken}`, the new opaque token). The adapter forwards the token
   * VERBATIM — no default, no validation, no fetch — and performs no conflict
   * translation: a stale token surfaces as Images' own
   * ObjectMutationConflictError, which CommandDispatcher (the Environment's
   * Command error owner) maps to CommandConflictError. Not routed through the
   * generic object/slot mutation lane: Images owns the Project's field -> slot
   * translation.
   */
  // The Project fields this adapter can write through an Images-owned seam —
  // an Images-contract FACT surfaced by the interaction owner (the same way
  // writableSlots surfaces the mutation lane's map), never a slot id. Exactly
  // the fields with a seam below: `name` <-> renameProject. Adding a field here
  // without adding its seam (or vice versa) is a contract error.
  const PROJECT_WRITABLE_FIELDS = Object.freeze(['name']);

  async function renameProject({imageId, projectId, name, versionToken, authority = null} = {}) {
    return authorizedRenameProject({
      images,
      imageId,
      projectId,
      name,
      expectedVersionToken: versionToken,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * Describe ONE native Symmetric Smalltalk class through Images' authorized
   * browsing seam (Images ADR 0087 `authorizedDescribeSmalltalkClass`).
   *
   * Returns Images' `smalltalk-class-description/v1` record UNCHANGED and
   * uninterpreted: identity/name, instance-vs-class side, superclass and
   * class-side LOCATORS, the declared native layout (ordered NAMES + whether
   * instances are indexable) and the class's OWN canonical selector names.
   * Images decides every one of those facts; this adapter bridges only the
   * caller's opaque authority context to the injected runtime's check-only
   * `require(context, demand)`, exactly as `readProject` does.
   *
   * What this seam deliberately does NOT do: decode a Behavior slot, a
   * MethodDictionary, a Shape or an object id; walk a superclass chain;
   * recognize a Cuis-imported class as anything other than a native class; or
   * reach the METHOD seam. A Cuis-origin class and a hand-declared one take
   * this one route, because origin is not identity.
   *
   * AUTHORITY. Images requires `object/read` on the Class (or Metaclass) OBJECT
   * before it discloses existence, so a denied caller cannot tell an existing
   * class from a missing one. The `superclass` and `classSide` refs in the
   * result are LOCATORS, never inherited grants: browsing what they name is a
   * fresh call with that object's own authority (ADR 0005, as amended).
   */
  async function describeSmalltalkClass({imageId, classRef, authority = null} = {}) {
    return authorizedDescribeSmalltalkClass({
      images,
      imageId,
      classRef,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * Describe ONE native Smalltalk METHOD through Images' authorized browsing seam
   * (Images ADR 0087 `authorizedDescribeSmalltalkMethod`).
   *
   * Returns Images' `smalltalk-method-description/v1` record UNCHANGED: the
   * declaring class, the side, the selector, the exact Block ref currently bound
   * to it, and `source`/`provenance` — which Images truthfully reports as null,
   * because the class builder installs a method's semantic program and keeps no
   * text it compiled from.
   *
   * TWO INDEPENDENT AUTHORITY CHECKS, both Images', and BOTH BEFORE the selector
   * or the current binding is resolved (Images #231, pin ccd8321): `object/read`
   * on the declaring Class/Metaclass, and `smalltalk-method/read` on the LOGICAL
   * `{imageId, classRef, selector}` position. Class-read authority may show that
   * `foo` exists and must never yield the method behind it, so this seam exists
   * precisely to make that second check happen — it is not a convenience wrapper
   * over the class read.
   *
   * THE SECOND CHECK IS ON THE POSITION, NOT ON THE BLOCK. That is what lets a
   * caller hold authority for a method it has not read yet, and keep it while
   * immutable revisions replace one another underneath — the property E3's
   * post-write reread depends on. It is NOT `object/read` on the Block the read
   * resolves to: direct generic inspection of that Block still needs the Block's
   * own independent grant.
   *
   * The caller does not need the Block ref in advance and MUST NOT compute one:
   * Images owns the method's identity and reveals it only after both checks
   * pass. The `selector` is a caller-supplied name that legitimately arrives
   * from an authorized class description; Images re-resolves it against the
   * CURRENT dictionary, so a stale selector cannot yield a stale Block.
   */
  async function describeSmalltalkMethod({imageId, classRef, selector, authority = null} = {}) {
    return authorizedDescribeSmalltalkMethod({
      images,
      imageId,
      classRef,
      selector,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * Read ONE native Smalltalk method FOR UPDATE through Images' writer-facing
   * seam (Images #218 `authorizedReadSmalltalkMethodForUpdate`, Bead eij.3).
   *
   * Returns Images' result UNCHANGED: `{descriptor, versionToken}` — the SAME
   * canonical `smalltalk-method-description/v1` record the describe seam answers,
   * plus an OPAQUE token for the method position it just resolved. Both halves
   * come from ONE resolution inside Images, so the descriptor and the token can
   * never describe different revisions; that is the whole reason this seam exists
   * rather than a token minted beside a second read.
   *
   * IT DEMANDS EXACTLY WHAT THE DESCRIBE SEAM DEMANDS and nothing more: reading
   * in order to write is still only reading. It grants no write authority and
   * asserts none — the replacement below authorizes its own write when it is
   * called. Holding a token is an ASSUMPTION ABOUT STATE, never a capability.
   *
   * The adapter never inspects, decodes, defaults, compares, mints or persists
   * the token. It is opaque here in the strict sense that this module has no code
   * that could look inside it (Images publishes neither the mint nor the parser
   * on its public roots), and the Environment's own source is fenced against
   * reaching the private owner that does — see the E3 fence in
   * `test/native-smalltalk-replacement-fence.test.js`.
   */
  async function readSmalltalkMethodForUpdate({imageId, classRef, selector, authority = null} = {}) {
    return authorizedReadSmalltalkMethodForUpdate({
      images,
      imageId,
      classRef,
      selector,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * Replace ONE existing native Smalltalk method from EXPLICITLY SUPPLIED source
   * (Images #218 `authorizedReplaceSmalltalkMethod`, Bead eij.3).
   *
   * The ONLY translation here is the argument name — the Environment's
   * `versionToken` (the token paired with the method read the caller was SHOWN)
   * becomes Images' `expectedVersionToken` — exactly as `renameProject` does for
   * a Project. The token is forwarded VERBATIM: no default, no validation, no
   * re-read. A hidden fresh read substituted for the caller's assumption would
   * make a lost update unobservable, which is the one thing this operation exists
   * to prove it cannot do.
   *
   * Returns Images' receipt unchanged: `{replaced: true}`. It carries no new Block
   * ref, no descriptor, no replacement token and no source, ON PURPOSE — the
   * displayed truth comes from a fresh authorized reread, never from a receipt.
   *
   * NO CONFLICT TRANSLATION HAPPENS HERE, the same rule `renameProject` follows:
   * Images' own `SmalltalkStaleMethodPositionError` surfaces, and
   * `CommandDispatcher` — the Environment's Command error owner — maps it to
   * `CommandConflictError`. `SmalltalkMethodReplacementContentionError` is
   * deliberately NOT a conflict there: it is transient and explicitly says the
   * observed position did NOT move, so reporting it as a lost update would be a
   * lie to the user.
   *
   * WHAT THIS ADAPTER NEVER DOES, and what the E3 fence proves it cannot start
   * doing quietly: mint or parse a position token, call Images' reconciliation or
   * class-building helpers, choose an execution lane, compile anything, or write
   * a method dictionary. Every one of those is a lower owner's decision reached
   * through this ONE authorized seam.
   */
  async function replaceSmalltalkMethod({imageId, classRef, selector, source, versionToken, authority = null} = {}) {
    if (!compilation) {
      // Loud, and specific about WHOSE service is missing: Images would answer
      // its own `requires a compilation service`, which reads as an Images defect
      // rather than as "this composition was built without one".
      throw new TypeError(
        'replaceSmalltalkMethod requires the compilation service: this ImageClientAdapter was constructed '
        + 'without one, so it can browse native methods but cannot replace one',
      );
    }
    return authorizedReplaceSmalltalkMethod({
      images,
      compilation,
      imageId,
      classRef,
      selector,
      source,
      expectedVersionToken: versionToken,
      require: (demand) => authorityService.require(authority, demand),
    });
  }

  /**
   * The Environment<->Images ERROR MAPPING for the browse seam above. This
   * interaction owner owns it (ownership row 49): a consumer classifies
   * nothing, and no Images message text is ever propagated.
   *
   * Two outcomes, matching the generic object lane's vocabulary so a denied
   * class browse presents through the SAME unauthorized/unavailable route as
   * any other denied read — there is no native-specific failure presentation:
   *   'unauthorized'  the authority check refused (AuthorityError). Because
   *                   Images authorizes BEFORE any existence check, this is the
   *                   answer for an existing AND a missing class alike.
   *   'unavailable'   anything else — the class is missing, its instance-shape
   *                   edge dangles, the image carries no Smalltalk kernel, or
   *                   the caller supplied a malformed ref.
   *
   * The MESSAGE is dropped on purpose. Images' browse errors legitimately name
   * storage (`not a smalltalk/behavior-shape/v1 behavior: <id>`), and copying
   * one into a presented reason would put an Images storage shape id in the
   * Environment UI — the exact decoding this whole lane exists to avoid. The
   * cost is that four different causes collapse into one reason; that trade is
   * recorded on Bead lagrange-object-environment-azj rather than hidden here.
   */
  function classifySmalltalkClassReadError(error) {
    return error?.name === 'AuthorityError' ? 'unauthorized' : 'unavailable';
  }

  /**
   * The same mapping for the METHOD seam, owned here for the same reason: a
   * consumer must not reason about Images error classes, and no Images message
   * text crosses this boundary.
   *
   * The outcomes are NOT symmetric with the class seam's, and that asymmetry is
   * licensed rather than accidental. The boundary MOVED with Images #231, because
   * both checks now precede resolution:
   *   missing EITHER grant     BOTH an existing and a missing selector are
   *                            AuthorityError -> 'unauthorized'. Nothing is
   *                            resolved before authorization, so the seam is no
   *                            existence oracle -- and class authority ALONE no
   *                            longer distinguishes them either.
   *   with class + position    a selector the class does not implement is a
   *                            plain TypeError -> 'unavailable'. That distinction
   *                            discloses nothing new: class read already listed
   *                            every selector the class implements, and the
   *                            position grant is minted from public vocabulary
   *                            without reading anything.
   * The pre-#231 branch this comment used to carry -- 'a Block the caller may not
   * read is unauthorized' -- is GONE from this seam. A Block one may not read is
   * now only a fact about DIRECT generic Block access, which this adapter does
   * not offer at all.
   * Bead azj records that 'unavailable' now also covers "this class does not
   * implement that selector" (a stale descriptor), which is operationally
   * different from "the read failed" and has no diagnostic channel yet.
   */
  function classifySmalltalkMethodReadError(error) {
    return error?.name === 'AuthorityError' ? 'unauthorized' : 'unavailable';
  }

  const dispatcher = createCommandDispatcher({
    image: async ({command, subject, authority, context}) => {
      return command.invoke(subject, {...context, authority, adapter: api});
    },
  });

  /**
   * Provision the probe/class schema into an image, idempotently. The kernel
   * is a PRECONDITION: it is checked and reported, never silently installed on
   * a foreign image.
   */
  async function ensureSchema(imageId, {shapeId, className, interfaceId, bindingId, blockId, mutationInterfaceId, mutationBindingId, mutationBlockId, readInterfaceId, readBindingId, readBlockId, observationInterfaceId, observationBindingId, observationBlockId} = {}) {
    // Validate ids eagerly: a missing id would otherwise flow into the
    // substrate as undefined (or, for putShape, mint a random id and silently
    // break idempotence), surfacing a confusing error far from the cause.
    for (const [key, value] of Object.entries({shapeId, className, interfaceId, bindingId, blockId, mutationInterfaceId, mutationBindingId, mutationBlockId, readInterfaceId, readBindingId, readBlockId, observationInterfaceId, observationBindingId, observationBlockId})) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new TypeError(`ensureSchema requires a non-empty ids.${key}`);
      }
    }
    const kernel = await findSmalltalkKernel({images, imageId});
    if (!kernel) {
      throw new TypeError(`image ${imageId} has no Smalltalk kernel; provision one before installing the environment schema`);
    }

    let shape = await images.getShape(imageId, shapeId);
    if (!shape) {
      shape = await images.putShape(imageId, {id: shapeId, slots: PROBE_SHAPE_SLOTS});
    }

    // Control-plane/schema read (trusted host), not a user-facing object read.
    const classId = smalltalkClassObjectId(className);
    let classRecord = await images.getObject(imageId, classId);
    if (!classRecord) {
      await defineClass({
        images,
        imageId,
        name: className,
        instanceShapeRef: objectRef(imageId, shapeId),
      });
      // Control-plane/schema read (trusted host), not a user-facing object read.
      classRecord = await images.getObject(imageId, classId);
    }

    const interfaceRef = objectRef(imageId, interfaceId);
    if (!(await images.getCodeArtifact(imageId, interfaceId))) {
      await installCallableInterfaceV2({
        images,
        imageId,
        functionName: 'create',
        parameters: ['string', PROBE_TYPE_NAME],
        result: 'string',
        types: PROBE_TYPE_DECLARATIONS,
        interfaceId,
      });
    }

    if (!(await images.getBlock(imageId, blockId))) {
      await installImageCreationBinding({
        images,
        callableInterface: interfaceRef,
        imageId,
        fields: [
          {name: 'title', slot: 'probe-title', edge: false},
          {name: 'subject', slot: 'probe-subject', edge: true},
          {name: 'count', slot: 'probe-count', edge: false},
          {name: 'flag', slot: 'probe-flag', edge: false},
        ],
        bindingId,
        blockId,
      });
    }

    // The mutation lane (image-mutation-binding/v1): writes a leaf slot on an
    // existing object under object/write + a version token.
    const mutationInterfaceRef = objectRef(imageId, mutationInterfaceId);
    if (!(await images.getCodeArtifact(imageId, mutationInterfaceId))) {
      await installCallableInterfaceV2({
        images,
        imageId,
        functionName: 'mutate',
        parameters: ['string', 'string', PROBE_MUTATION_TYPE_NAME],
        result: 'string',
        types: PROBE_MUTATION_TYPE_DECLARATIONS,
        interfaceId: mutationInterfaceId,
      });
    }
    if (!(await images.getBlock(imageId, mutationBlockId))) {
      await installImageMutationBinding({
        images,
        callableInterface: mutationInterfaceRef,
        imageId,
        fields: PROBE_MUTATION_FIELDS,
        bindingId: mutationBindingId,
        blockId: mutationBlockId,
      });
    }

    // The authorized whole-record read lane (image-object-read-binding/v1,
    // substrate ADR 0068): the environment's single user-facing read seam.
    const readInterfaceRef = objectRef(imageId, readInterfaceId);
    if (!(await images.getCodeArtifact(imageId, readInterfaceId))) {
      await installCallableInterfaceV2({
        images,
        imageId,
        functionName: 'read-object',
        parameters: ['string'],
        result: 'object-read-result',
        types: OBJECT_READ_TYPE_DECLARATIONS,
        interfaceId: readInterfaceId,
      });
    }
    if (!(await images.getBlock(imageId, readBlockId))) {
      await installImageObjectReadBinding({
        images,
        callableInterface: readInterfaceRef,
        imageId,
        bindingId: readBindingId,
        blockId: readBlockId,
      });
    }

    // The authorized observation lane (image-observation-binding/v1, substrate
    // ADR 0070): the environment's single user-facing live-observation seam.
    const observationInterfaceRef = objectRef(imageId, observationInterfaceId);
    if (!(await images.getCodeArtifact(imageId, observationInterfaceId))) {
      await installCallableInterfaceV2({
        images,
        imageId,
        functionName: 'observe',
        parameters: ['string'],
        result: 'obs-result',
        types: OBSERVATION_TYPE_DECLARATIONS,
        interfaceId: observationInterfaceId,
      });
    }
    if (!(await images.getBlock(imageId, observationBlockId))) {
      await installImageObservationBinding({
        images,
        callableInterface: observationInterfaceRef,
        imageId,
        bindingId: observationBindingId,
        blockId: observationBlockId,
      });
    }

    return Object.freeze({
      shape, classRecord, interfaceRef, blockRef: objectRef(imageId, blockId),
      mutationBlockRef: objectRef(imageId, mutationBlockId),
      readBlockRef: objectRef(imageId, readBlockId),
      observationBlockRef: objectRef(imageId, observationBlockId),
    });
  }

  /**
   * Create a probe object through the authorized creation lane. Returns
   * {objectId, versionToken}. Authority (object/create on the class, plus
   * object/edge-write on the subject target) is passed through per call.
   */
  async function createObject({imageId, classId, title, subject, count = 0, flag = false, authority, blockId}) {
    const subjectString = refToEdgeString(subject, imageId);
    const types = normalizeTypeDeclarations(PROBE_TYPE_DECLARATIONS);
    // The creation record is OOM-complete (every declared field present), so the
    // adapter owns the canonical scalar defaults for count/flag when omitted.
    const activation = await invocations.invokeBlock(objectRef(imageId, blockId), [
      textValue(classId),
      packCompositeValue({title, subject: subjectString, count, flag}, PROBE_TYPE_NAME, types),
    ]);
    const result = await executor.execute(activation, {authority});
    const token = result?.value;
    // The create lane returns only the object-scoped version token
    // (object-version/v0:<scope>:<version>). The scope embeds the minted id via
    // objectResource, so the id is recovered by decoding the token's scope; the
    // token itself remains the concurrency proof (ADR 0062 §6).
    const objectId = objectIdFromVersionToken(token, imageId);
    return Object.freeze({objectId, versionToken: token});
  }

  /**
   * Mutate a leaf slot on an EXISTING object through the authorized mutation
   * lane (image-mutation-binding/v1, ADR 0042/0010). Requires object/write on
   * the target plus the current version token (optimistic concurrency). The
   * token is read fresh here; the caller may pass a versionToken to surface a
   * CommandConflictError on a stale write.
   *
   * Returns {objectId, versionToken} (the new object-scoped token).
   */
  async function mutateObject({imageId, objectId, value, authority, blockId, versionToken = null}) {
    // Control-plane/schema read (trusted host), not a user-facing object read:
    // the optimistic-concurrency version-token fetch for the mutation lane.
    const token = versionToken ?? objectVersionToken(imageId, objectId, (await images.getObject(imageId, objectId))?._version);
    const normalized = normalizeTypeDeclarations(PROBE_MUTATION_TYPE_DECLARATIONS);
    const activation = await invocations.invokeBlock(objectRef(imageId, blockId), [
      textValue(objectId),
      textValue(token),
      packCompositeValue(value, PROBE_MUTATION_TYPE_NAME, normalized),
    ]);
    const result = await executor.execute(activation, {authority});
    return Object.freeze({objectId, versionToken: result?.value});
  }

  /**
   * The authorized whole-record object read (image-object-read-binding/v1,
   * substrate ADR 0068): the environment's SINGLE user-facing "read an object"
   * seam. Invokes the read block and executes it under the caller's authority;
   * the substrate enforces require({operation: 'object/read', resource}) BEFORE
   * any existence check, so a denied read surfaces AuthorityError whether or not
   * the object exists (no existence oracle). An authorized read of a nonexistent
   * object surfaces a distinct not-found TypeError; backend failure propagates.
   *
   * Returns ONLY what the lane discloses across the ref-free codec —
   * {slots: {slotId: Value}, indexed: [Value], versionToken} — NOT the
   * substrate's stored record: there is no kind/shape/behavior here (ADR 0068
   * carries slots + indexed only). Each slot-entry/slot-value string is
   * JSON.parsed back into the canonical ADR 0008 Value (leaf OR ref/pinned-ref
   * identity, never followed). Downstream consumers that need references must
   * walk slots + indexed only (see ObjectNavigator's referencesOfLaneRecord);
   * shape/behavior are unavailable from this seam by design.
   *
   * AuthorityError and the not-found TypeError are deliberately NOT caught or
   * collapsed here: the distinction is the point of the lane, and collapsing it
   * would discard substrate PR #127's benefit.
   */
  async function authorizedReadObject({imageId, objectId, authority, blockId}) {
    const types = normalizeTypeDeclarations(OBJECT_READ_TYPE_DECLARATIONS);
    const activation = await invocations.invokeBlock(objectRef(imageId, blockId), [textValue(objectId)]);
    const packed = await executor.execute(activation, {authority});
    const result = unpackCompositeValue(packed, 'object-read-result', types);
    const slots = Object.fromEntries(
      (result.value.slots ?? []).map(({name, value}) => [name, JSON.parse(value.value)]),
    );
    const indexed = (result.value.indexed ?? []).map((entry) => JSON.parse(entry.value));
    return Object.freeze({slots, indexed, versionToken: result['version-token']});
  }

  /** Bind a trusted, installed read-only operation before serving clients.
   * Images parses its own binding/interface. No application record is read.
   */
  async function bindObjectRead({imageId, blockId}) {
    const {parseImageObjectReadBindingArtifact, resolveCallableInterface, assertObjectReadInterface} = client;
    for (const [name, helper] of Object.entries({
      parseImageObjectReadBindingArtifact, resolveCallableInterface, assertObjectReadInterface,
    })) {
      if (typeof helper !== 'function') throw new TypeError('object read requires public Images helper: ' + name);
    }
    const block = await images.getBlock(imageId, blockId);
    if (!block || block.imageId !== imageId || block.id !== blockId
        || block.environment !== null || block.code?.kind !== 'ref'
        || block.code.imageId !== imageId) {
      throw new TypeError('object read requires a local Block with no lexical environment');
    }
    const artifact = await images.getCodeArtifact(imageId, block.code.objectId);
    if (!artifact || artifact.imageId !== imageId || artifact.id !== block.code.objectId) {
      throw new TypeError('object read binding must belong to its target image');
    }
    parseImageObjectReadBindingArtifact(artifact);
    const {descriptor} = await resolveCallableInterface(images, artifact, 'object read');
    assertObjectReadInterface(descriptor);
    return Object.freeze({
      imageId,
      read: ({objectId, authority}) => authorizedReadObject({imageId, objectId, authority, blockId}),
    });
  }

  function checkObservationActive(signal) {
    if (signal?.aborted) throw signal.reason;
  }

  // This is target selection, NOT a second Images descriptor/ABI parser.
  // Both entrypoints have the public graph and invocation services. Only the
  // server must validate the full installation before any authorized call.
  async function selectObservationTarget({imageId, blockId, signal}) {
    checkObservationActive(signal);
    if (typeof imageId !== 'string' || !imageId || typeof blockId !== 'string' || !blockId) {
      throw new TypeError('observation requires an image and Block identity');
    }
    const block = await images.getBlock(imageId, blockId);
    checkObservationActive(signal);
    if (!block || block.kind !== 'block' || block.imageId !== imageId || block.id !== blockId
        || block.environment !== null || block.code?.kind !== 'ref'
        || block.code.imageId !== imageId || typeof block.code.objectId !== 'string'
        || !block.code.objectId) {
      throw new TypeError('observation requires a local Block with no lexical environment');
    }
    const codeId = block.code.objectId;
    const artifact = await images.getCodeArtifact(imageId, codeId);
    checkObservationActive(signal);
    if (!artifact || artifact.imageId !== imageId || artifact.id !== codeId) {
      throw new TypeError('observation binding must belong to its target image');
    }
    if (artifact.kind !== 'code-artifact' || artifact.representation !== 'image-observation-binding/v1') {
      throw new TypeError('observation requires an image-observation-binding/v1 code artifact');
    }
    return Object.freeze({imageId, blockId, codeId, artifact});
  }

  /** Server pre-listen admission: Images' public parser/interface validate
   * the installation without invoking it or reading application records.
   * Local acquisition instead obtains an acknowledged, authorized anchor;
   * both paths use the same target selection and invocation mechanics.
   */
  async function bindObservation({imageId, blockId}) {
    const {parseImageObservationBindingArtifact, resolveCallableInterface, assertObservationInterface} = client;
    for (const [name, helper] of Object.entries({
      parseImageObservationBindingArtifact, resolveCallableInterface, assertObservationInterface,
    })) {
      if (typeof helper !== 'function') throw new TypeError('observation requires public Images helper: ' + name);
    }
    const target = await selectObservationTarget({imageId, blockId});
    parseImageObservationBindingArtifact(target.artifact);
    const {descriptor} = await resolveCallableInterface(images, target.artifact, 'observation');
    assertObservationInterface(descriptor);
    return Object.freeze({imageId,
      pull: ({afterCursor, authority}) => pullObservation({imageId, afterCursor, authority, blockId}, target),
    });
  }

  async function bindTextSlotMutation({imageId, blockId}) {
    const {parseImageMutationBindingArtifact, resolveCallableInterface, resolveDeclaredType} = client;
    for (const [name, helper] of Object.entries({
      parseImageMutationBindingArtifact, resolveCallableInterface, resolveDeclaredType,
    })) {
      if (typeof helper !== 'function') throw new TypeError(`text-slot mutation requires public Images helper: ${name}`);
    }
    const blockRef = objectRef(imageId, blockId);
    const block = await images.getBlock(imageId, blockId);
    if (!block || block.environment !== null || block.code?.kind !== 'ref'
        || block.code.imageId !== imageId) {
      throw new TypeError('text-slot mutation requires a local Block with no lexical environment');
    }
    const artifact = await images.getCodeArtifact(block.code.imageId, block.code.objectId);
    // The executor selects its target image from CODE, not the invocation.
    if (!artifact || artifact.imageId !== imageId) {
      throw new TypeError('text-slot mutation binding must belong to its target image');
    }
    const {fields} = parseImageMutationBindingArtifact(artifact);
    const {descriptor} = await resolveCallableInterface(images, artifact, 'text-slot mutation');
    const {parameters, result, types} = descriptor;
    const record = resolveDeclaredType(parameters[2], types);
    const mapped = fields[0];
    if (parameters.length !== 3 || parameters[0] !== 'string' || parameters[1] !== 'string'
        || result !== 'string' || fields.length !== 1 || !mapped.slot || mapped.indexed || mapped.edge
        || record?.kind !== 'record' || record.fields.length !== 1
        || record.fields[0].name !== mapped.name
        || resolveDeclaredType(record.fields[0].type, types) !== 'string') {
      throw new TypeError('text-slot mutation requires exactly one mapped string slot');
    }
    const accepts = (subject, field) => Boolean(subject?.kind === 'ref'
      && subject.imageId === imageId && typeof subject.objectId === 'string'
      && subject.objectId.length > 0 && field?.slot === mapped.slot);
    return Object.freeze({
      writableSlots: Object.freeze([mapped.slot]),
      accepts,
      // A server-side typed edit must tie its record-type check to the caller's
      // displayed version. Check authority and validate scope with Images before
      // reporting that difference. No mutation is dispatched with a future token.
      rejectMismatchedVersion({objectId, versionToken, authority}) {
        authorityService.require(authority, {operation: client.OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
        client.parseObjectVersionToken(versionToken, imageId, objectId);
        throw new client.ObjectMutationConflictError(imageId, objectId);
      },
      async mutate({subject, field, text, versionToken, authority}) {
        if (!accepts(subject, field)) throw new TypeError('text-slot mutation subject or field does not match its binding');
        if (typeof text !== 'string') throw new TypeError('text-slot mutation requires string text');
        // Never fetch a fresh token here: this must describe what the user saw.
        if (typeof versionToken !== 'string' || versionToken.length === 0) {
          throw new TypeError('text-slot mutation requires the displayed version token');
        }
        const activation = await invocations.invokeBlock(blockRef, [
          textValue(subject.objectId), textValue(versionToken),
          packCompositeValue({[mapped.name]: text}, parameters[2], types),
        ]);
        const receipt = await executor.execute(activation, {authority});
        return Object.freeze({objectId: subject.objectId, versionToken: receipt.value});
      },
    });
  }

  /**
   * readObject is the environment's single runtime read abstraction: it routes
   * through the authorized whole-record read lane (never the privileged
   * images.getObject) so every user-facing object read crosses the object/read
   * authority boundary. ObjectNavigator and loadPerspective both consume it.
   */
  async function readObject({imageId, objectId, authority, blockId}) {
    return await authorizedReadObject({imageId, objectId, authority, blockId});
  }

  // --- Presentation asset refs -> authorized bytes (Bead 0dm) -----------------

  // Decode a durable byte array from an authorized object-read result. The
  // substrate stores bytes as a base64 string (or an array of byte ints) in a
  // named slot. Returns a Uint8Array, or null when the object carries no bytes.
  function decodeBytesField(record, slotName) {
    let v = record?.slots?.[slotName];
    // The authorized read returns slots as Value objects: text ({value}) or the
    // substrate's first-class bytes kind ({kind:'bytes', base64}). Unwrap both.
    if (v && typeof v === 'object' && typeof v.base64 === 'string') v = v.base64;
    else if (v && typeof v === 'object' && typeof v.value === 'string') v = v.value;
    if (typeof v === 'string') {
      // base64
      if (typeof atob === 'function') {
        const bin = atob(v);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
        return out;
      }
      return new Uint8Array(Buffer.from(v, 'base64'));
    }
    if (Array.isArray(v)) return new Uint8Array(v);
    return null;
  }

  /**
   * Resolve a set of PRESENTATION-LOCAL asset names (each mapped to a durable
   * ref by the Presentation) to opaque bytes under explicit per-call object/read
   * authority. This is the environment-side owner of the "Presentation asset
   * refs -> authorized bytes" interaction (docs/ownership.md): it routes through
   * the SAME authorized whole-record read lane as readObject (no separate grant
   * type, no broad asset grant), so each asset ref needs its OWN authorized
   * resolution — reading a Presentation never transitively authorizes its assets.
   *
   * The BrowserRendererAdapter consumes only the returned Map<presentationLocalName,
   * Uint8Array> (never refs/ids/authority); it stays a byte conduit.
   *
   * @param {object} spec
   * @param {Array<{name: string, ref: {imageId: string, objectId: string, blockId: string, slot?: string}}>} spec.assets
   *        presentation-local name -> durable ref (+ read blockId, + optional byte slot, default 'bytes')
   * @param {object} spec.authority per-call authority (threaded, never stored)
   * @returns {Promise<Map<string, Uint8Array>>} name -> opaque bytes
   */
  async function resolveAssetBytes({assets, authority}) {
    if (!Array.isArray(assets)) throw new TypeError('resolveAssetBytes requires an assets array');
    const out = new Map();
    for (const {name, ref} of assets) {
      if (typeof name !== 'string' || !ref || typeof ref.imageId !== 'string' || typeof ref.objectId !== 'string' || typeof ref.blockId !== 'string') {
        throw new TypeError('each asset needs a presentation-local name and a durable ref {imageId, objectId, blockId, ...}');
      }
      // Authorized per-ref read (object/read). No ref is authority.
      const record = await readObject({imageId: ref.imageId, objectId: ref.objectId, authority, blockId: ref.blockId});
      const bytes = decodeBytesField(record, ref.slot ?? 'bytes');
      if (!bytes) throw new Error(`asset "${name}" (object ${ref.objectId}) carries no byte payload`);
      out.set(name, bytes);
    }
    return out;
  }

  // --- Perspective save/load (ADR 0012 indexed form) --------------------------

  // Run a creation-lane block: invoke the binding block with the class id and
  // the packed value record, execute under `authority`, and return the minted
  // object id (recovered from the object-scoped version token).
  async function runCreate({imageId, blockId, typeName, types, classId, value, authority}) {
    const normalized = normalizeTypeDeclarations(types);
    const activation = await invocations.invokeBlock(objectRef(imageId, blockId), [
      textValue(classId),
      packCompositeValue(value, typeName, normalized),
    ]);
    const result = await executor.execute(activation, {authority});
    return objectIdFromVersionToken(result?.value, imageId);
  }

  /**
   * Provision the Perspective + presentation schema, idempotently. The kernel
   * is a precondition. The Perspective class is given an indexed instance
   * Shape; the presentation class a plain one.
   */
  async function ensurePerspectiveSchema(imageId, ids = {}) {
    const {
      perspectiveShapeId, perspectiveClassName, presentationShapeId, presentationClassName,
      perspectiveInterfaceId, perspectiveBindingId, perspectiveBlockId,
      presentationInterfaceId, presentationBindingId, presentationBlockId,
    } = ids;
    for (const [key, value] of Object.entries(ids)) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new TypeError(`ensurePerspectiveSchema requires a non-empty ids.${key}`);
      }
    }
    const kernel = await findSmalltalkKernel({images, imageId});
    if (!kernel) {
      throw new TypeError(`image ${imageId} has no Smalltalk kernel; provision one before installing the environment schema`);
    }

    // The Perspective class: an INDEXED instance Shape (the ordered
    // presentation-ref part). putShape accepts indexed:'values' (substrate ADR
    // 0047/0064); the class builder requires the inherited indexed kind match.
    let perspectiveShape = await images.getShape(imageId, perspectiveShapeId);
    if (!perspectiveShape) {
      perspectiveShape = await images.putShape(imageId, {
        id: perspectiveShapeId, slots: PERSPECTIVE_SHAPE_SLOTS, indexed: 'values',
      });
    }
    // Control-plane/schema read (trusted host), not a user-facing object read.
    const perspectiveClassId = smalltalkClassObjectId(perspectiveClassName);
    let perspectiveClass = await images.getObject(imageId, perspectiveClassId);
    if (!perspectiveClass) {
      await defineClass({images, imageId, name: perspectiveClassName, instanceShapeRef: objectRef(imageId, perspectiveShapeId)});
      // Control-plane/schema read (trusted host), not a user-facing object read.
      perspectiveClass = await images.getObject(imageId, perspectiveClassId);
    }

    let presentationShape = await images.getShape(imageId, presentationShapeId);
    if (!presentationShape) {
      presentationShape = await images.putShape(imageId, {id: presentationShapeId, slots: PRESENTATION_SHAPE_SLOTS});
    }
    // Control-plane/schema read (trusted host), not a user-facing object read.
    const presentationClassId = smalltalkClassObjectId(presentationClassName);
    let presentationClass = await images.getObject(imageId, presentationClassId);
    if (!presentationClass) {
      await defineClass({images, imageId, name: presentationClassName, instanceShapeRef: objectRef(imageId, presentationShapeId)});
      // Control-plane/schema read (trusted host), not a user-facing object read.
      presentationClass = await images.getObject(imageId, presentationClassId);
    }

    if (!(await images.getCodeArtifact(imageId, perspectiveInterfaceId))) {
      await installCallableInterfaceV2({
        images, imageId, functionName: 'create', parameters: ['string', PERSPECTIVE_TYPE_NAME],
        result: 'string', types: PERSPECTIVE_TYPE_DECLARATIONS, interfaceId: perspectiveInterfaceId,
      });
    }
    if (!(await images.getBlock(imageId, perspectiveBlockId))) {
      await installImageCreationBinding({
        images, callableInterface: objectRef(imageId, perspectiveInterfaceId), imageId,
        fields: PERSPECTIVE_FIELDS, bindingId: perspectiveBindingId, blockId: perspectiveBlockId,
      });
    }

    if (!(await images.getCodeArtifact(imageId, presentationInterfaceId))) {
      await installCallableInterfaceV2({
        images, imageId, functionName: 'create', parameters: ['string', PRESENTATION_TYPE_NAME],
        result: 'string', types: PRESENTATION_TYPE_DECLARATIONS, interfaceId: presentationInterfaceId,
      });
    }
    if (!(await images.getBlock(imageId, presentationBlockId))) {
      await installImageCreationBinding({
        images, callableInterface: objectRef(imageId, presentationInterfaceId), imageId,
        fields: PRESENTATION_FIELDS, bindingId: presentationBindingId, blockId: presentationBlockId,
      });
    }

    return Object.freeze({
      perspectiveClassId,
      presentationClassId,
      perspectiveBlockRef: objectRef(imageId, perspectiveBlockId),
      presentationBlockRef: objectRef(imageId, presentationBlockId),
    });
  }

  /**
   * Persist a Perspective as ordinary image data (ADR 0012 indexed form) via a
   * STAGED AUTHORIZED WORKFLOW. The creation lane mints child ids server-side
   * and authority matches resources exactly (no wildcards), so no single
   * up-front context can authorize both the children's subject edges and the
   * Perspective's indexed edges to those not-yet-existing children.
   *
   * `authorityProvider` is a connection/control-plane seam: an async function
   * the adapter calls to obtain a FRESH, OPAQUE authority context for each
   * image invocation, after that invocation's exact resources are known. It is
   * called with a request describing the invocation:
   *   authorityProvider({kind: 'create-presentation', imageId, classId, subjectRef})
   *   authorityProvider({kind: 'create-perspective', imageId, classId, subjectRef, childRefs})
   * and must return an authority context authorizing exactly that invocation.
   * The adapter neither issues nor inspects the returned contexts — it passes
   * them through opaquely (ADR 0010).
   *
   * Commit semantics: the indexed Perspective is the commit point; a failure
   * before its create may leave orphan presentation children (unreachable,
   * observable on the change feed) until multi-record transactions exist.
   *
   * Returns {perspectiveId, presentationIds} (in presentation order).
   */
  async function savePerspective({imageId, perspective, authorityProvider, schema}) {
    if (typeof authorityProvider !== 'function') {
      throw new TypeError('savePerspective requires an authorityProvider function');
    }
    const presentationRecords = encodePresentations(perspective);

    // Stage 1: create each child (complete and durable on commit), each with a
    // fresh context authorizing that child's subject edge. Child ids are now
    // server-minted and known.
    const presentationIds = [];
    const childRefs = [];
    for (const record of presentationRecords) {
      const s = record.slots;
      const authority = await authorityProvider({
        kind: 'create-presentation', imageId,
        classId: schema.presentationClassId, subjectRef: s.subject,
      });
      const objectId = await runCreate({
        imageId, blockId: schema.presentationBlockRef.objectId,
        typeName: PRESENTATION_TYPE_NAME, types: PRESENTATION_TYPE_DECLARATIONS,
        classId: schema.presentationClassId,
        value: {
          subject: refToEdgeString(s.subject, imageId),
          id: s.id.value, kind: s.kind.value, context: s.context.value, state: s.state.value,
        },
        authority,
      });
      presentationIds.push(objectId);
      childRefs.push(objectRef(imageId, objectId));
    }

    // Stage 2: a fresh context authorizing the Perspective subject edge plus an
    // object/edge-write per now-known child id, then create the Perspective
    // (the commit point) with its ordered indexed ref-list.
    const record = encodePerspectiveRecord(perspective, childRefs);
    const perspectiveAuthority = await authorityProvider({
      kind: 'create-perspective', imageId,
      classId: schema.perspectiveClassId, subjectRef: record.slots.subject, childRefs,
    });
    const perspectiveId = await runCreate({
      imageId, blockId: schema.perspectiveBlockRef.objectId,
      typeName: PERSPECTIVE_TYPE_NAME, types: PERSPECTIVE_TYPE_DECLARATIONS,
      classId: schema.perspectiveClassId,
      value: {
        subject: refToEdgeString(record.slots.subject, imageId),
        title: record.slots.title.value,
        layout: record.slots.layout.value,
        // format-version travels as a string but is stored as an integer Value
        // (see the note in loadPerspective): send the decimal-string payload.
        'format-version': record.slots.formatVersion.value,
        presentations: childRefs.map((ref) => refToEdgeString(ref, imageId)),
      },
      authority: perspectiveAuthority,
    });

    return Object.freeze({perspectiveId, presentationIds: Object.freeze(presentationIds)});
  }

  /**
   * Load a durable Perspective. Reads the Perspective record (object/read-level
   * getObject — the unguarded host path per substrate ADR 0064 §4) and
   * enumerates its children from the indexed part, in order.
   *
   * The substrate keys stored slots by slot ID (persp-subject, ...), while the
   * projection contract reads them by name (subject, ...), so the adapter
   * translates. A non-indexed slot the binding did not map is nil-filled by the
   * creation lane (a ref to smalltalk/nil); for the optional text slots
   * title/layout that nil reads as "absent", mapped to an empty text slot. The
   * format-version binding field is a string, so the lane stores it as a text
   * Value; the projection's version contract is integer-shaped, so it is
   * re-wrapped here.
   */
  function perspectiveSlotsForProjection(slots) {
    const text = (value) => (value && value.kind === 'text' ? value : {kind: 'text', value: ''});
    return {
      subject: slots['persp-subject'],
      title: text(slots['persp-title']),
      layout: text(slots['persp-layout']),
      formatVersion: {kind: 'integer', value: slots['persp-format']?.value ?? ''},
    };
  }

  function presentationSlotsForProjection(slots) {
    const text = (value) => (value && value.kind === 'text' ? value : {kind: 'text', value: ''});
    return {
      subject: slots['pres-subject'],
      id: text(slots['pres-id']),
      kind: text(slots['pres-kind']),
      context: text(slots['pres-context']),
      state: text(slots['pres-state']),
    };
  }

  /**
   * Load a durable Perspective through the authorized whole-record read lane.
   * Every read — the Perspective record and each presentation child — is a
   * SEPARATE authorized read (image-object-read-binding/v1), never the
   * privileged host getObject.
   *
   * ref != authority: reading Perspective P authorizes P only; each child read
   * is authorized independently. `authorityProvider` is the connection/control-
   * plane seam (mirroring savePerspective): an async function the adapter calls
   * with a request describing the read —
   *   authorityProvider({kind: 'read-perspective', imageId, perspectiveId})
   *   authorityProvider({kind: 'read-presentation', imageId, perspectiveId, objectId})
   * and which must return an opaque authority context authorizing exactly that
   * read. The adapter neither issues nor inspects the returned contexts; it
   * passes them through (ADR 0010). "Can read P" is NOT treated as "can read
   * P's children": a child the provider does not authorize surfaces AuthorityError.
   *
   * A denied read (AuthorityError) and a missing object (not-found TypeError)
   * propagate distinctly, never collapsed.
   */
  async function loadPerspective({imageId, perspectiveId, authorityProvider, readBlockId}) {
    if (typeof authorityProvider !== 'function') {
      throw new TypeError('loadPerspective requires an authorityProvider function');
    }
    const perspectiveAuthority = await authorityProvider({kind: 'read-perspective', imageId, perspectiveId});
    const record = await readObject({
      imageId, objectId: perspectiveId, authority: perspectiveAuthority, blockId: readBlockId,
    });
    return decodePerspective({
      id: perspectiveId,
      perspectiveRecord: {slots: perspectiveSlotsForProjection(record.slots), indexed: record.indexed ?? []},
      resolveChild: async (childRef) => {
        const childAuthority = await authorityProvider({
          kind: 'read-presentation', imageId, perspectiveId, objectId: childRef.objectId,
        });
        const child = await readObject({
          imageId, objectId: childRef.objectId, authority: childAuthority, blockId: readBlockId,
        });
        return {slots: presentationSlotsForProjection(child.slots)};
      },
    });
  }

  /**
   * One authorized pull on the observation lane (image-observation-binding/v1,
   * substrate ADR 0070). Invokes the observation block with the caller's
   * after-cursor and executes under the caller's authority; the lane checks
   * `object/read` per scanned event and emits only visible object.put
   * invalidations. The authority context is threaded through this call only —
   * it is never stored or captured by the adapter.
   *
   * `afterCursor` is the lane's opaque token: '' = live-follow from the
   * current end; any earlier token resumes after its position. Returns
   * {events: [{objectId, kind, cursor}], cursor} — the composite codec's
   * kebab-case `object-id` is renamed to `objectId` here; nothing else is
   * added or interpreted (the cursor is never parsed, only passed back).
   */
  async function pullObservation({imageId, afterCursor, authority, blockId}, target, signal) {
    checkObservationActive(signal);
    if (typeof afterCursor !== 'string') {
      throw new TypeError('observePull requires an opaque afterCursor string');
    }
    const types = normalizeTypeDeclarations(OBSERVATION_TYPE_DECLARATIONS);
    const activation = await invocations.invokeBlock(objectRef(imageId, blockId), [textValue(afterCursor)]);
    checkObservationActive(signal);
    if (target) {
      // The pinned public graph makes Block and code identities insert-only
      // (sweep leaves a tombstone). The executor revalidates their relation.
      // Refuse a mismatched prepared activation BEFORE any executor runs.
      const matches = (ref, id) => ref?.kind === 'ref'
        && ref.imageId === target.imageId && ref.objectId === id;
      if (activation?.kind !== 'activation-request'
          || !matches(activation.block, target.blockId)
          || !matches(activation.code, target.codeId)
          || activation.environment !== null || activation.receiver !== null
          || activation.dispatch !== null) {
        throw new TypeError('prepared observation activation does not match its installed target');
      }
    }
    const packed = await executor.execute(activation, {authority});
    checkObservationActive(signal);
    const result = unpackCompositeValue(packed, 'obs-result', types);
    return Object.freeze({
      events: Object.freeze(result.events.map((event) => Object.freeze({
        objectId: event['object-id'],
        kind: event.kind,
        cursor: event.cursor,
      }))),
      cursor: result.cursor,
    });
  }

  function observePull(request) {
    return pullObservation(request);
  }

  /**
   * Explicit local observation iterator (substrate ADR
   * 0070; supersedes env ADR 0009's raw-history feed for restricted
   * principals). Returns an async iterable of METADATA-ONLY invalidations
   * {type, kind, objectId, cursor}: an event means "an object you may
   * object/read changed" — identity only, never the record payload, never a
   * global revision. Consumers that need the new state re-read the object
   * through `readObject` under their own per-call authority.
   *
   * Authority is threaded per call (each underlying poll re-executes under
   * the caller-supplied context); it is never stored by the adapter. Options:
   *   authority   the caller's authority context (required in practice: the
   *               lane's per-event check-only require throws without one).
   *   blockId     the observation lane's block (from ensureSchema).
   *   afterCursor resume token; omitted = live-follow from the current end.
   *   signal      AbortSignal; aborting ends iteration.
   *   intervalMs  delay between polls when no new events arrive.
   */
  function observe(imageId, {authority = null, blockId, afterCursor, signal, intervalMs} = {}) {
    if (typeof blockId !== 'string' || blockId.length === 0) {
      throw new TypeError('observe requires the observation lane blockId');
    }
    return observeChanges({
      poll: (cursor) => pullObservation({imageId, afterCursor: cursor, authority, blockId}, undefined, signal),
      afterCursor,
      signal,
      intervalMs,
    });
  }

  // A local lease has one activation context. Select its immutable target
  // inside the cancellable opening. The actual Images observation executor
  // validates the binding descriptor/interface before scanning the history;
  // the successful empty anchor is the admission receipt in BOTH local hosts.
  function openObservation({imageId, authority, blockId, signal, intervalMs, ...extra} = {}) {
    if (typeof imageId !== 'string' || !imageId || typeof blockId !== 'string' || !blockId
        || authority == null || Object.keys(extra).length) {
      throw new TypeError('Local observation requires an image, authority and observation Block');
    }
    let target;
    const feed = createSharedObservationFeed({intervalMs, async poll(afterCursor, {signal}) {
      checkObservationActive(signal);
      if (!target) {
        // The empty anchor scans no visible events. Check context provenance
        // with its issuing service even then; the principal grants nothing.
        authorityService.principalOf(authority);
        target = await selectObservationTarget({imageId, blockId, signal});
      }
      const result = await pullObservation({imageId, blockId, afterCursor, authority}, target, signal);
      if (afterCursor === '' && result.events.length !== 0) {
        throw new TypeError('Local observation requires an empty anchor');
      }
      return result;
    }});
    return feed.open({signal});
  }

  async function dispatch(command, subject, {authority = null, context = {}} = {}) {
    return dispatcher.dispatch({command, subject, authority, context});
  }

  const api = Object.freeze({
    ensureSchema,
    createObject,
    mutateObject,
    bindTextSlotMutation,
    bindObjectRead,
    bindObservation,
    ensurePerspectiveSchema,
    savePerspective,
    loadPerspective,
    readProject,
    renameProject,
    projectWritableFields: PROJECT_WRITABLE_FIELDS,
    // The two authorized native browsing seams of Images ADR 0087, and their
    // error mappings. They are SEPARATE on purpose: the class seam yields
    // selector NAMES and never the Block behind one, and reaching a Block means
    // calling the method seam, which authorizes it independently. Neither is a
    // richer reading of the other.
    //
    // These are the ONLY native-Smalltalk capabilities this adapter exposes:
    // one authorized description per concern, and no generic Block read, method
    // dictionary, WASM/module artifact, compiler, class-building or import API.
    // `test/native-smalltalk-browser.integration.test.js` fences that surface by
    // enumerating every method-shaped member, so the claim is proven, not prose.
    describeSmalltalkClass,
    classifySmalltalkClassReadError,
    describeSmalltalkMethod,
    classifySmalltalkMethodReadError,
    // E3's writer-facing PAIR (Bead eij.3). `readSmalltalkMethodForUpdate` is the
    // read a caller that intends to replace performs -- it answers the canonical
    // descriptor AND the position token from one resolution; `replaceSmalltalkMethod`
    // is the only write in this adapter's native lane. There is still no generic
    // Block read, method dictionary, compiler, class-building or import API here.
    readSmalltalkMethodForUpdate,
    replaceSmalltalkMethod,
    readObject,
    authorizedReadObject,
    resolveAssetBytes,
    openObservation,
    observe,
    observePull,
    dispatch,
    // The SINGLE owner of the probe's writable-slot set (the slots the mutation
    // lane maps). count/flag are deliberately absent — read-only. The SemanticUi
    // projector derives a field's editability from THIS list (S3), never from a
    // duplicate of the mutation field map.
    writableSlots: Object.freeze(PROBE_MUTATION_FIELDS.map((f) => f.slot)),
    refToEdgeString: (ref, imageId) => refToEdgeString(ref, imageId),
  });
  return api;
}

const observationConnections = new WeakSet();

function createRemoteImageClientAdapter({connection} = {}) {
  if (!connection || typeof connection.readProject !== 'function' || typeof connection.readObject !== 'function') {
    throw new TypeError('Remote image adapter requires a read connection');
  }
  function remoteContext(authority, blockId) {
    if (authority != null || blockId !== undefined) {
      throw new TypeError('Remote reads use server-side authority and binding selection');
    }
  }
  const reads = {
    projectWritableFields: Object.freeze([]),
    writableSlots: Object.freeze([]),
    readProject({imageId, projectId, authority = null} = {}) {
      remoteContext(authority);
      return connection.readProject({imageId, projectId});
    },
    readObject({imageId, objectId, authority = null, blockId} = {}) {
      remoteContext(authority, blockId);
      return connection.readObject({imageId, objectId});
    },
  };
  let editPort = {};
  if (connection.textSlotEditing === true) {
    if (connection.authenticatedSession !== true || typeof connection.editTextSlot !== 'function') {
      throw new TypeError('Remote editing requires an authenticated text-slot connection');
    }
    const accepts = (subject, field) => subject?.kind === 'ref'
      && subject.imageId === connection.imageId && typeof subject.objectId === 'string' && subject.objectId.length > 0
      && typeof field?.slot === 'string' && field.slot.length > 0;
    const mutation = Object.freeze({accepts, async mutate({subject, field, text, versionToken, authority}) {
      remoteContext(authority);
      if (!accepts(subject, field) || typeof versionToken !== 'string' || !versionToken) {
        throw new TypeError('Remote edit requires the displayed subject, field and token');
      }
      const ack = await connection.editTextSlot({imageId: subject.imageId, objectId: subject.objectId,
        slot: field.slot, text, versionToken});
      if (ack !== null) throw new TypeError('Invalid text edit acknowledgement');
      return Object.freeze({objectId: subject.objectId});
    }});
    const dispatcher = createCommandDispatcher({image: ({command, subject, authority, context}) =>
      command.invoke(subject, {...context, authority})});
    async function read({imageId, objectId, authority = null, blockId} = {}) {
      remoteContext(authority, blockId);
      return connection.readObject({imageId, objectId});
    }
    editPort = {
      textSlotMutation: mutation,
      async dispatch(command, subject, {authority = null, context = {}} = {}) {
        remoteContext(authority);
        return dispatcher.dispatch({command, subject, authority, context});
      },
      async readObject(options) { return (await read(options)).record; },
      async readObjectForNavigation(options) {
        const {record, editableSlot} = await read(options);
        return {record, writableSlots: Object.freeze(editableSlot === null ? [] : [editableSlot])};
      },
    };
  }
  if (connection.authenticatedSession !== true) return Object.freeze(reads);
  if (typeof connection.imageId !== 'string' || connection.imageId.length === 0
      || typeof connection.openSession !== 'function' || typeof connection.observePull !== 'function'
      || typeof connection.close !== 'function' || !connection.signal
      || typeof connection.signal.aborted !== 'boolean'
      || typeof connection.signal.addEventListener !== 'function'
      || typeof connection.signal.removeEventListener !== 'function') {
    throw new TypeError('Authenticated remote observation requires a bound connection and lifetime signal');
  }
  // Claim the actual connection before constructing any feed or issuing I/O.
  // Quiescence, failed generations and close never release its lifetime claim.
  if (observationConnections.has(connection)) throw new TypeError('Authenticated connection already has an image adapter');
  observationConnections.add(connection);
  try {
    const feed = createSharedObservationFeed({poll: (afterCursor, options) =>
      connection.observePull({imageId: connection.imageId, afterCursor}, options)});
    const onClose = () => {
      connection.signal.removeEventListener('abort', onClose);
      const reason = connection.signal.reason;
      // Only the protocol owner's minted CLOSED identity is an owned stop.
      feed.close(imageReadFailureCode(reason) === 'CLOSED' ? undefined : reason);
    };
    connection.signal.addEventListener('abort', onClose, {once: true});
    if (connection.signal.aborted) onClose();
    return Object.freeze({...reads, ...editPort, bindingMode: 'server-bound',
      readProject({imageId, projectId, authority = null, blockId} = {}) {
        remoteContext(authority, blockId);
        return connection.readProject({imageId, projectId});
      },
      openObservation({imageId, signal, authority = null, blockId, ...extra} = {}) {
        remoteContext(authority, blockId);
        if (imageId !== connection.imageId || Object.keys(extra).length !== 0) {
          throw new TypeError('Remote observation requires its bound image and no caller binding options');
        }
        return feed.open({signal});
      },
    });
  } catch (error) {
    // A partially constructed authenticated adapter cannot be replaced on the
    // same connection. Fence it and retain the exclusive WeakSet claim.
    connection.close();
    throw error;
  }
}

// Decode the object id embedded in an object-scoped version token's scope, via
// the public objectResource/parseObjectResource codec (never string-splitting,
// which ADR 0039 forbids).
function makeObjectIdDecoder(objectResource, parseObjectResource) {
  return function objectIdFromVersionToken(token, imageId) {
    if (typeof token !== 'string') {
      throw new TypeError('creation did not return a version token');
    }
    const parts = token.split(':');
    if (parts.length !== 3) {
      throw new TypeError('malformed object version token');
    }
    const {imageId: scopeImage, objectId} = parseObjectResource(parts[1]);
    // Sanity: re-encoding must reproduce the scope, and the image must match.
    if (objectResource(scopeImage, objectId) !== parts[1] || scopeImage !== imageId) {
      throw new TypeError('object version token scope does not match the image');
    }
    return objectId;
  };
}

export {
  PROBE_SHAPE_SLOTS,
  PROBE_TYPE_DECLARATIONS,
  OBSERVATION_TYPE_DECLARATIONS,
  createImageClientAdapter,
  createImageProvisioningPort,
  createRemoteImageClientAdapter,
  refToEdgeString,
};
