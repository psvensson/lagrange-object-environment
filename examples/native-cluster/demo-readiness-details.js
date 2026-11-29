// Passive public-probe evidence, delegated by the demo cohort. This catalog
// bounds copied diagnostics; none of these fields decides serving readiness.
export const READINESS_DETAIL_CODE_LIMIT = 128;
export const READINESS_DETAIL_REASON_LIMIT = 32;

const FIELD_GROUPS = Object.freeze({
  code: ['phase', 'state', 'readinessStage', 'recoveryStage', 'startupAuthorityState',
    'startupAuthorityFailureReason', 'startupAuthorityPublicationObservationState',
    'recoveryProtocolState', 'publishedControlPlaneStatus',
    'publishedControlPlaneObservationState', 'publishedControlPlaneGateState'],
  count: ['phaseRank', 'readinessEpoch', 'readinessStageRank', 'recoveryStageRank',
    'publishedControlPlaneEpoch', 'publishedControlPlaneRequiredAckCount',
    'publishedControlPlaneAcknowledgedCount', 'publishedControlPlanePendingAckCount',
    'stableWindowMs', 'stableElapsedMs'],
  delay: ['retryAfterMs'],
  boolean: ['controlPlaneRecoveryReady', 'metadataPublicationReady', 'backgroundWorkReady',
    'recoveryBlocked', 'startupAuthorityAvailable', 'publishedControlPlaneGateReady'],
  codes: ['reasons', 'priorityRecoveryReasonCodes'],
});
const FIELDS = Object.freeze(Object.entries(FIELD_GROUPS)
  .flatMap(([kind, names]) => names.map(name => Object.freeze({name, kind}))));

function ownValue(value, name, required = false) {
  const field = value && typeof value === 'object'
    ? Object.getOwnPropertyDescriptor(value, name) : undefined;
  if (field && Object.hasOwn(field, 'value')) return field.value;
  if (required) throw new TypeError('Readiness details require own data fields');
  return undefined;
}

function isCode(value) {
  if (typeof value !== 'string') return false;
  // Inspect the complete token before any retained-prefix operation. A known
  // secret embedded inside an otherwise permitted token must not escape.
  if (/[a-f0-9]{64}/i.test(value) ||
      /(?:^|[^a-z0-9])(?:bearer|authorization|credential|password|secret|token)[:=\s]/i.test(value)) {
    return false;
  }
  return value.length > 0 && value.length <= READINESS_DETAIL_CODE_LIMIT &&
    /^[A-Za-z0-9_.:-]+$/.test(value);
}

const SCALAR_VALIDATORS = Object.freeze({
  code: isCode,
  count: value => Number.isSafeInteger(value) && value >= 0,
  delay: value => Number.isFinite(value) && value >= 0,
  boolean: value => typeof value === 'boolean',
});

function codePrefix(value) {
  if (!Array.isArray(value)) return null;
  const result = [];
  for (let index = 0; index < Math.min(value.length, READINESS_DETAIL_REASON_LIMIT); index++) {
    const code = ownValue(value, String(index));
    if (!isCode(code)) return null;
    result.push(code);
  }
  return Object.freeze(result);
}

// Missing or malformed optional HTTP diagnostics remain unavailable (null).
// They cannot refuse an otherwise valid canonical HTTP status/ready pair.
export function projectDemoReadinessDetails(value) {
  const details = {}, truncatedFields = [];
  for (const {name, kind} of FIELDS) {
    const raw = ownValue(value, name);
    if (kind === 'codes') {
      details[name] = codePrefix(raw);
      if (Array.isArray(raw) && raw.length > READINESS_DETAIL_REASON_LIMIT) truncatedFields.push(name);
    } else {
      details[name] = SCALAR_VALIDATORS[kind](raw) ? raw : null;
    }
  }
  return Object.freeze({...details, truncatedFields: Object.freeze(truncatedFields)});
}

// The cohort and exporter copy the normalized internal contract with this
// same catalog. Invalid internal records are bugs, not new HTTP probe policy.
export function copyDemoReadinessDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('Invalid readiness details record');
  }
  const details = {};
  for (const {name, kind} of FIELDS) {
    const raw = ownValue(value, name, true);
    if (raw === null) { details[name] = null; continue; }
    if (kind === 'codes') {
      const copied = Array.isArray(raw) && raw.length <= READINESS_DETAIL_REASON_LIMIT
        ? codePrefix(raw) : null;
      if (copied === null) throw new TypeError('Invalid readiness reason codes');
      details[name] = copied;
    } else {
      if (!SCALAR_VALIDATORS[kind](raw)) throw new TypeError('Invalid readiness detail value');
      details[name] = raw;
    }
  }
  const rawTruncation = ownValue(value, 'truncatedFields', true);
  if (!Array.isArray(rawTruncation) || rawTruncation.length > FIELD_GROUPS.codes.length) {
    throw new TypeError('Invalid readiness truncation metadata');
  }
  const truncatedFields = [];
  for (let index = 0; index < rawTruncation.length; index++) {
    const name = ownValue(rawTruncation, String(index), true);
    if (!FIELD_GROUPS.codes.includes(name) || truncatedFields.includes(name) ||
        (details[name] !== null && details[name].length !== READINESS_DETAIL_REASON_LIMIT)) {
      throw new TypeError('Invalid readiness truncation metadata');
    }
    truncatedFields.push(name);
  }
  return Object.freeze({...details, truncatedFields: Object.freeze(truncatedFields)});
}
