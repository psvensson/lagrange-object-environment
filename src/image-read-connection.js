// The read-service protocol carries semantic results, never authority.
const IMAGE_READ_PROTOCOL = 'environment-image-read/v1';
const IMAGE_SESSION_PROTOCOL = 'environment-image-read/v2';
const IMAGE_EDIT_PROTOCOL = 'environment-image-read/v3';
const MAX_REQUEST_BYTES = 16 * 1024;
const operationArgs = Object.freeze({
  project: ['imageId', 'projectId'],
  object: ['imageId', 'objectId'],
  session: ['imageId'],
  observe: ['imageId', 'afterCursor'],
  'edit-text-slot': ['imageId', 'objectId', 'slot', 'text', 'versionToken'],
});
const safeErrors = new WeakMap();
const failures = Object.freeze({
  BAD_REQUEST: [400, 'ImageReadProtocolError', 'Invalid image read request.'],
  AUTHENTICATION: [401, 'ImageAuthenticationError', 'Authentication failed.'],
  DENIED: [403, 'AuthorityError', 'Not authorized to read this subject.'],
  CONFLICT: [409, 'ObjectMutationConflictError', 'The displayed object has changed.'],
  NOT_FOUND: [404, 'ObjectReadNotFoundError', 'Object not found.'],
  FAILED: [502, 'ImageReadServiceError', 'Image read failed.'],
  BUSY: [503, 'ImageReadBusyError', 'Image read service is busy.'],
  TIMEOUT: [504, 'ImageReadTimeoutError', 'Image read timed out.'],
  CLOSED: [503, 'AbortError', 'Image read connection closed.'],
  UNAVAILABLE: [502, 'ImageReadConnectionError', 'Cannot reach the image read service.'],
  INVALID_RESPONSE: [502, 'ImageReadProtocolError', 'Invalid image read response.'],
});

function imageReadFailure(code) {
  const entry = failures[code];
  if (!entry || !Object.hasOwn(failures, code)) throw new TypeError('Unknown image read failure');
  const error = new Error(entry[2]);
  error.name = entry[1];
  error.code = code === 'NOT_FOUND' ? 'OBJECT_NOT_FOUND' : 'IMAGE_READ_' + code;
  safeErrors.set(error, code);
  return error;
}

// Classification follows provenance, not a mutable name/code on a caller error.
function imageReadFailureCode(error) { return safeErrors.get(error) ?? null; }

function assertProtocol(protocol) {
  if (protocol !== IMAGE_READ_PROTOCOL && protocol !== IMAGE_SESSION_PROTOCOL && protocol !== IMAGE_EDIT_PROTOCOL) {
    throw new TypeError('Unknown image read protocol');
  }
}

function imageReadErrorResponse(code, protocol = IMAGE_READ_PROTOCOL) {
  assertProtocol(protocol);
  if (!Object.hasOwn(failures, code) || (code === 'CONFLICT' && protocol !== IMAGE_EDIT_PROTOCOL)) {
    throw new TypeError('Unknown image read failure');
  }
  return {status: failures[code][0], body: {protocol, ok: false, error: code}};
}

function exactKeys(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length
    && names.every((name) => Object.hasOwn(value, name));
}

function validPrincipal(principal) {
  return typeof principal === 'string' && principal.length > 0 && principal.length <= 1024
    && new TextEncoder().encode(principal).byteLength <= 1024;
}

function validateImageReadPrincipal(principal) {
  if (!validPrincipal(principal)) throw imageReadFailure('INVALID_RESPONSE');
  return principal;
}

function parseImageReadRequest(value, imageId, {authenticatedSession = false, textSlotEditing = false} = {}) {
  const {protocol, operation} = value ?? {};
  const v3 = authenticatedSession && textSlotEditing && protocol === IMAGE_EDIT_PROTOCOL;
  const session = v3 || (authenticatedSession && protocol === IMAGE_SESSION_PROTOCOL);
  if (typeof operation !== 'string' || !Object.hasOwn(operationArgs, operation)
      || (!session && (protocol !== IMAGE_READ_PROTOCOL || !['object', 'project'].includes(operation)))
      || (!v3 && operation === 'edit-text-slot')) throw imageReadFailure('BAD_REQUEST');
  const editing = operation === 'edit-text-slot';
  const fields = operationArgs[operation];
  if (!exactKeys(value, ['protocol', 'operation', ...fields, ...(editing ? ['expectedPrincipal'] : [])])
      || fields.some((field) => typeof value[field] !== 'string'
        || (value[field].length === 0 && field !== 'afterCursor' && field !== 'text'))
      || (editing && !validPrincipal(value.expectedPrincipal))
      || (imageId !== undefined && value.imageId !== imageId)) throw imageReadFailure('BAD_REQUEST');
  return Object.freeze({...value});
}

function imageReadSuccess(result, {protocol = IMAGE_READ_PROTOCOL, principal} = {}) {
  assertProtocol(protocol);
  return {status: 200, body: {protocol, ok: true,
    ...(protocol !== IMAGE_READ_PROTOCOL ? {principal: validateImageReadPrincipal(principal)} : {}), result}};
}

function parseImageReadResponse(response, protocol, operation) {
  if (typeof response?.body !== 'string' || response.body.length > 4 * 1024 * 1024
      || (protocol !== IMAGE_READ_PROTOCOL
        && new TextEncoder().encode(response.body).byteLength > 4 * 1024 * 1024)) {
    throw imageReadFailure('INVALID_RESPONSE');
  }
  let body;
  try { body = JSON.parse(response.body); } catch { throw imageReadFailure('INVALID_RESPONSE'); }
  if (body?.protocol !== protocol) throw imageReadFailure('INVALID_RESPONSE');
  const names = ['protocol', 'ok', ...(protocol !== IMAGE_READ_PROTOCOL ? ['principal'] : []), 'result'];
  if (body.ok === true && response.status === 200 && exactKeys(body, names)) {
    if (protocol !== IMAGE_READ_PROTOCOL) validateImageReadPrincipal(body.principal);
    return body;
  }
  if (body.ok === false && exactKeys(body, ['protocol', 'ok', 'error'])
      && typeof body.error === 'string' && Object.hasOwn(failures, body.error)
      && (body.error !== 'CONFLICT' || (protocol === IMAGE_EDIT_PROTOCOL && operation === 'edit-text-slot'))
      && failures[body.error][0] === response.status) {
    throw imageReadFailure(body.error);
  }
  throw imageReadFailure('INVALID_RESPONSE');
}

function hasEditableText(record, slot) {
  return typeof slot === 'string' && slot.length > 0 && Object.hasOwn(record.slots, slot)
    && record.slots[slot]?.kind === 'text' && typeof record.slots[slot].value === 'string';
}

function editObjectResult(result) {
  if (!exactKeys(result, ['record', 'editableSlot'])) throw imageReadFailure('INVALID_RESPONSE');
  const {record, editableSlot} = result;
  if (!exactKeys(record, ['slots', 'indexed', 'versionToken'])
      || !record.slots || typeof record.slots !== 'object' || Array.isArray(record.slots)
      || !Array.isArray(record.indexed) || typeof record.versionToken !== 'string' || !record.versionToken
      || (editableSlot !== null && !hasEditableText(record, editableSlot))) throw imageReadFailure('INVALID_RESPONSE');
  return Object.freeze({record, editableSlot});
}

function observationResult(result) {
  if (!exactKeys(result, ['events', 'cursor']) || !Array.isArray(result.events)
      || typeof result.cursor !== 'string' || result.cursor.length === 0) throw imageReadFailure('INVALID_RESPONSE');
  const events = result.events.map((event) => {
    if (!exactKeys(event, ['objectId', 'kind', 'cursor']) || event.kind !== 'object.put'
        || typeof event.objectId !== 'string' || event.objectId.length === 0
        || typeof event.cursor !== 'string' || event.cursor.length === 0) throw imageReadFailure('INVALID_RESPONSE');
    return Object.freeze({objectId: event.objectId, kind: event.kind, cursor: event.cursor});
  });
  return Object.freeze({events: Object.freeze(events), cursor: result.cursor});
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new TypeError(name + ' must be a positive integer within the timer range');
  }
  return value;
}

function createImageReadConnection({request, authenticatedSession = false, textSlotEditing = false, imageId,
  timeoutMs = 10_000, maxPending = 16} = {}) {
  if (typeof request !== 'function') throw new TypeError('Image read connection requires a transport');
  if (typeof authenticatedSession !== 'boolean'
      || (authenticatedSession && (typeof imageId !== 'string' || imageId.length === 0))) {
    throw new TypeError('Authenticated image read connection requires a bound image');
  }
  if (typeof textSlotEditing !== 'boolean' || (textSlotEditing && !authenticatedSession)) {
    throw new TypeError('Text-slot editing requires an authenticated image connection');
  }
  positiveInteger(timeoutMs, 'timeoutMs');
  positiveInteger(maxPending, 'maxPending');
  const protocol = textSlotEditing ? IMAGE_EDIT_PROTOCOL
    : authenticatedSession ? IMAGE_SESSION_PROTOCOL : IMAGE_READ_PROTOCOL;
  const lifetime = new AbortController();
  const pending = new Set();
  let closingError = null;
  let principal = null;
  let sessionResult = null;
  let openingPromise = null;
  let observing = null;

  function fence(error) {
    if (closingError) return;
    // Publish the first terminal reason before invoking any abort listener.
    closingError = error;
    lifetime.abort(error);
    for (const controller of pending) controller.abort(error);
  }

  async function read(operation, args, signal) {
    if (closingError) throw closingError;
    if (pending.size >= maxPending || (operation === 'observe' && observing)) throw imageReadFailure('BUSY');
    if (!exactKeys(args, operationArgs[operation])) throw imageReadFailure('BAD_REQUEST');
    if (authenticatedSession && operation !== 'session' && !sessionResult) throw imageReadFailure('BAD_REQUEST');
    const editing = operation === 'edit-text-slot';
    const envelope = parseImageReadRequest({...args, protocol, operation, ...(editing ? {expectedPrincipal: principal} : {})},
      authenticatedSession ? imageId : undefined, {authenticatedSession, textSlotEditing});
    if (textSlotEditing && new TextEncoder().encode(JSON.stringify(envelope)).byteLength > MAX_REQUEST_BYTES) {
      throw imageReadFailure('BAD_REQUEST');
    }
    if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function'
        || typeof signal.removeEventListener !== 'function')) throw new TypeError('Invalid observation signal');
    if (signal?.aborted) throw imageReadFailure('CLOSED');
    const controller = new AbortController();
    pending.add(controller);
    if (operation === 'observe') observing = controller;
    const transport = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return request(envelope, {signal: controller.signal});
    });
    // A transport that ignores abort occupies both budgets until it settles.
    // Its eventual result/failure is observed even after delivery is cancelled.
    const settled = () => {
      pending.delete(controller);
      if (observing === controller) observing = null;
    };
    transport.then(settled, settled);
    let onAbort;
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, {once: true});
    });
    const cancel = () => controller.abort(imageReadFailure('CLOSED'));
    signal?.addEventListener('abort', cancel, {once: true});
    const timer = setTimeout(() => controller.abort(imageReadFailure('TIMEOUT')), timeoutMs);
    try {
      const response = await Promise.race([transport, interrupted]);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (closingError) throw closingError;
      const body = parseImageReadResponse(response, protocol, operation);
      if (authenticatedSession) {
        if ((operation === 'session' || editing) && body.result !== null) throw imageReadFailure('INVALID_RESPONSE');
        if (principal !== null && body.principal !== principal) throw imageReadFailure('INVALID_RESPONSE');
        principal = body.principal;
      }
      if (textSlotEditing && operation === 'object') return editObjectResult(body.result);
      return operation === 'observe' ? observationResult(body.result) : body.result;
    } catch (error) {
      if (closingError) throw closingError;
      const failure = safeErrors.has(error) ? error : imageReadFailure('UNAVAILABLE');
      if (authenticatedSession && ['BAD_REQUEST', 'AUTHENTICATION', 'INVALID_RESPONSE'].includes(imageReadFailureCode(failure))) {
        fence(failure);
      }
      throw failure;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', cancel);
    }
  }

  function openSession() {
    if (closingError) return Promise.reject(closingError);
    if (openingPromise) return openingPromise;
    const attempt = read('session', {imageId}).then(() => {
      if (closingError) throw closingError;
      sessionResult = Object.freeze({principal});
      return sessionResult;
    });
    openingPromise = attempt;
    // An operational failure allows a later explicit attempt, never an
    // automatic retry. Successful identity remains fixed for this connection.
    attempt.catch(() => { if (openingPromise === attempt) openingPromise = null; });
    return attempt;
  }

  return Object.freeze({
    ...(authenticatedSession ? {authenticatedSession: true, imageId, signal: lifetime.signal,
      openSession, observePull: (args, {signal} = {}) => read('observe', args, signal)} : {}),
    ...(textSlotEditing ? {textSlotEditing: true,
      editTextSlot: (args) => read('edit-text-slot', args)} : {}),
    readProject: (args) => read('project', args),
    readObject: (args) => read('object', args),
    close() { fence(imageReadFailure('CLOSED')); },
    get pendingRequests() { return pending.size; },
  });
}

export {
  hasEditableText,
  IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL, IMAGE_EDIT_PROTOCOL, MAX_REQUEST_BYTES, createImageReadConnection, imageReadFailure, imageReadFailureCode,
  imageReadErrorResponse, imageReadSuccess, parseImageReadRequest, positiveInteger, validateImageReadPrincipal,
};
