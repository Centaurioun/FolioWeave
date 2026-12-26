// Source projections for the pinned Codex startup-status notification.
// These are intentionally independent: the generated TS requires four
// nullable fields that the JSON Schema permits callers to omit.
const sourceFields = ['name','threadId','environmentId','status','durationMs','error','failureReason'] as const;
type SourceField = typeof sourceFields[number] | 'envelope' | 'unknown' | 'lifecycle' | 'none';
type ValueState = 'absent' | 'null' | 'valid' | 'invalid' | 'uncertain';
type Shape = { classification:'SOURCE_SHAPE_VALID'|'SOURCE_SHAPE_INVALID'|'SOURCE_PRECISION_UNCERTAIN'; fields:Record<typeof sourceFields[number],ValueState>; field:SourceField; reason:'none'|'missing'|'type'|'nullability'|'enum'|'integer'|'minimum'|'uint64'|'precision'; additionalFieldCount:number };
type DurationEvidence = {
  sourceToken:'available'|'unavailable';
  parsedRepresentation:'not_numeric'|'finite_safe_integer'|'finite_unsafe_integer'|'finite_non_integer'|'positive_infinity'|'negative_infinity';
  sourceStructural:'not_applicable'|'valid'|'invalid'|'uncertain';
  sourceStructuralReason:'none'|'integer'|'minimum'|'precision_uncertain';
  customFormatAssertion:'unspecified';
  localPolicy:'not_applicable'|'allow'|'deny';
};
export type R67StartupStatusContractDecision = {
  classification:'INVALID_PROTOCOL_SHAPE'|'VALID_PROTOCOL_POLICY_DENIED'|'VALID_PROTOCOL_POLICY_ALLOWED';
  field:SourceField;
  reason:'none'|'missing'|'type'|'nullability'|'enum'|'integer'|'minimum'|'uint64'|'precision_uncertain'|'source_projection_mismatch'|'unexpected_field'|'length'|'identity_mismatch'|'lifecycle'|'invalid_envelope';
  unknownFieldCount:number;
  sourceTypescript:Shape;
  sourceJsonSchema:Shape;
  durationEvidence:DurationEvidence;
};

const startupStatuses = new Set(['starting','ready','failed','cancelled']);
const failureReasons = new Set(['reauthenticationRequired']);
const fieldSet = new Set<string>(sourceFields);
const emptyStates = (): Record<typeof sourceFields[number],ValueState> => ({
  name:'absent', threadId:'absent', environmentId:'absent', status:'absent', durationMs:'absent', error:'absent', failureReason:'absent',
});
function isRecord(value: unknown): value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function countExtras(value: Record<string,unknown>): number {
  return Math.min(32, Object.keys(value).filter(key => !fieldSet.has(key)).length);
}

/** Independent projection of the pinned generated TypeScript notification type. */
export function projectMcpServerStartupStatusTypescript(value: unknown): Shape {
  const states = emptyStates();
  const fail = (field: SourceField, reason: Shape['reason']): Shape => ({classification:'SOURCE_SHAPE_INVALID',fields:states,field,reason,additionalFieldCount:isRecord(value) ? countExtras(value) : 0});
  if (!isRecord(value)) return fail('envelope','type');
  const issues: Array<{field:SourceField;reason:Shape['reason']}> = [];
  const issue = (field:SourceField, reason:Shape['reason']) => issues.push({field,reason});
  const readString = (field: 'name'|'threadId'|'environmentId'|'error', nullable: boolean, required: boolean) => {
    if (!Object.hasOwn(value,field)) { states[field] = 'absent'; if (required) issue(field,'missing'); return; }
    const item = value[field];
    if (item === null) { states[field] = 'null'; if (!nullable) issue(field,'nullability'); return; }
    if (typeof item !== 'string') { states[field] = 'invalid'; issue(field,'type'); return; }
    states[field] = 'valid';
  };
  readString('name',false,true);
  readString('threadId',true,true);
  readString('environmentId',true,true);
  if (!Object.hasOwn(value,'status')) { states.status='absent'; issue('status','missing'); }
  else if (value.status === null) { states.status='null'; issue('status','nullability'); }
  else if (typeof value.status !== 'string') { states.status='invalid'; issue('status','type'); }
  else if (!startupStatuses.has(value.status)) { states.status='invalid'; issue('status','enum'); }
  else states.status='valid';
  if (Object.hasOwn(value,'durationMs')) {
    if (value.durationMs === null) states.durationMs='null';
    else if (typeof value.durationMs !== 'number') { states.durationMs='invalid'; issue('durationMs','type'); }
    else states.durationMs='valid'; // TS projection is number|null; JSON constraints are separate.
  }
  readString('error',true,true);
  if (!Object.hasOwn(value,'failureReason')) { states.failureReason='absent'; issue('failureReason','missing'); }
  else if (value.failureReason === null) states.failureReason='null';
  else if (typeof value.failureReason !== 'string') { states.failureReason='invalid'; issue('failureReason','type'); }
  else if (!failureReasons.has(value.failureReason)) { states.failureReason='invalid'; issue('failureReason','enum'); }
  else states.failureReason='valid';
  if (issues.length) return fail(issues[0].field,issues[0].reason);
  return {classification:'SOURCE_SHAPE_VALID',fields:states,field:'none',reason:'none',additionalFieldCount:countExtras(value)};
}

/** Independent projection of the exact pinned draft-07 JSON Schema. */
function inspectDurationToken(token: string): {integer:boolean;negativeNonzero:boolean} | null {
  // JSON.parse's reviver context supplies this exact JSON number token. Keep
  // this bounded lexical check local to the numeric keyword facts (integer and
  // minimum); it does not assert the schema's custom format:uint64 annotation.
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(token);
  if (!match) return null;
  const fraction = match[3] ?? '';
  const digits = `${match[2]}${fraction}`;
  const nonzero = /[1-9]/.test(digits);
  if (!nonzero) return {integer:true,negativeNonzero:false};
  const exponentText = match[4] ?? '0';
  const cap = token.length + 1;
  const exponentNumber = Number(exponentText);
  const exponent = Number.isFinite(exponentNumber)
    ? Math.max(-cap,Math.min(cap,exponentNumber))
    : exponentText.startsWith('-') ? -cap : cap;
  const scale = exponent - fraction.length;
  const trailingZeroes = /0*$/.exec(digits)?.[0].length ?? 0;
  const integer = scale >= 0 || trailingZeroes >= -scale;
  return {integer,negativeNonzero:match[1] === '-'};
}

function durationEvidence(value: unknown, sourceToken?: string): DurationEvidence {
  if (value === undefined || value === null) return {sourceToken:sourceToken ? 'available' : 'unavailable',parsedRepresentation:'not_numeric',sourceStructural:'not_applicable',sourceStructuralReason:'none',customFormatAssertion:'unspecified',localPolicy:'not_applicable'};
  if (typeof value !== 'number') return {sourceToken:sourceToken ? 'available' : 'unavailable',parsedRepresentation:'not_numeric',sourceStructural:'invalid',sourceStructuralReason:'precision_uncertain',customFormatAssertion:'unspecified',localPolicy:'deny'};
  const parsedRepresentation = value === Infinity ? 'positive_infinity' : value === -Infinity ? 'negative_infinity' :
    Number.isSafeInteger(value) ? 'finite_safe_integer' : Number.isInteger(value) ? 'finite_unsafe_integer' : 'finite_non_integer';
  let sourceStructural:DurationEvidence['sourceStructural'] = 'uncertain';
  let sourceStructuralReason:DurationEvidence['sourceStructuralReason'] = 'precision_uncertain';
  if (sourceToken !== undefined) {
    const token = inspectDurationToken(sourceToken);
    if (token) {
      if (token.negativeNonzero) { sourceStructural = 'invalid'; sourceStructuralReason = 'minimum'; }
      else if (!token.integer) { sourceStructural = 'invalid'; sourceStructuralReason = 'integer'; }
      else { sourceStructural = 'valid'; sourceStructuralReason = 'none'; }
    }
  } else if (value === -Infinity || value < 0) {
    sourceStructural = 'invalid'; sourceStructuralReason = 'minimum';
  } else if (Number.isFinite(value) && !Number.isInteger(value)) {
    sourceStructural = 'invalid'; sourceStructuralReason = 'integer';
  } else if (Number.isSafeInteger(value)) {
    sourceStructural = 'valid'; sourceStructuralReason = 'none';
  }
  const localPolicy = sourceStructural === 'valid' && Number.isSafeInteger(value) && value >= 0 ? 'allow' : 'deny';
  return {sourceToken:sourceToken ? 'available' : 'unavailable',parsedRepresentation,sourceStructural,sourceStructuralReason,customFormatAssertion:'unspecified',localPolicy};
}

export function projectMcpServerStartupStatusJsonSchema(value: unknown, durationMsSourceToken?: string): Shape {
  const states = emptyStates();
  const fail = (field: SourceField, reason: Shape['reason']): Shape => ({classification:'SOURCE_SHAPE_INVALID',fields:states,field,reason,additionalFieldCount:isRecord(value) ? countExtras(value) : 0});
  if (!isRecord(value)) return fail('envelope','type');
  const issues: Array<{field:SourceField;reason:Shape['reason']}> = [];
  const issue = (field:SourceField, reason:Shape['reason']) => issues.push({field,reason});
  for (const field of ['name','status'] as const) {
    if (!Object.hasOwn(value,field)) { states[field]='absent'; issue(field,'missing'); }
    else if (value[field] === null) { states[field]='null'; issue(field,'nullability'); }
    else if (typeof value[field] !== 'string') { states[field]='invalid'; issue(field,'type'); }
    else states[field]='valid';
  }
  if (typeof value.status === 'string' && !startupStatuses.has(value.status)) { states.status='invalid'; issue('status','enum'); }
  for (const field of ['threadId','environmentId','error'] as const) {
    if (!Object.hasOwn(value,field)) { states[field]='absent'; continue; }
    if (value[field] === null) { states[field]='null'; continue; }
    if (typeof value[field] !== 'string') { states[field]='invalid'; issue(field,'type'); continue; }
    states[field]='valid';
  }
  if (!Object.hasOwn(value,'failureReason')) states.failureReason='absent';
  else if (value.failureReason === null) states.failureReason='null';
  else if (typeof value.failureReason !== 'string') { states.failureReason='invalid'; issue('failureReason','type'); }
  else if (!failureReasons.has(value.failureReason)) { states.failureReason='invalid'; issue('failureReason','enum'); }
  else states.failureReason='valid';
  if (!Object.hasOwn(value,'durationMs')) states.durationMs='absent';
  else if (value.durationMs === null) states.durationMs='null';
  else if (typeof value.durationMs !== 'number') { states.durationMs='invalid'; issue('durationMs','type'); }
  else if (durationMsSourceToken !== undefined) {
    const token = inspectDurationToken(durationMsSourceToken);
    if (!token) { states.durationMs='uncertain'; return {classification:'SOURCE_PRECISION_UNCERTAIN',fields:states,field:'durationMs',reason:'precision',additionalFieldCount:countExtras(value)}; }
    if (token.negativeNonzero) { states.durationMs='invalid'; issue('durationMs','minimum'); }
    else if (!token.integer) { states.durationMs='invalid'; issue('durationMs','integer'); }
    else states.durationMs='valid';
  }
  else if (value.durationMs === -Infinity) { states.durationMs='invalid'; issue('durationMs','minimum'); }
  else if (!Number.isFinite(value.durationMs)) { states.durationMs='uncertain'; return {classification:'SOURCE_PRECISION_UNCERTAIN',fields:states,field:'durationMs',reason:'precision',additionalFieldCount:countExtras(value)}; }
  else if (!Number.isInteger(value.durationMs)) { states.durationMs='invalid'; issue('durationMs','integer'); }
  else if (value.durationMs < 0) { states.durationMs='invalid'; issue('durationMs','minimum'); }
  else if (!Number.isSafeInteger(value.durationMs)) {
    // JSON.parse has already rounded unsafe integer tokens. The original
    // mathematical integer cannot be classified from this Number alone.
    states.durationMs='uncertain';
    return {classification:'SOURCE_PRECISION_UNCERTAIN',fields:states,field:'durationMs',reason:'precision',additionalFieldCount:countExtras(value)};
  }
  else states.durationMs='valid';
  // additionalProperties is omitted in the pinned schema: extras remain valid.
  if (issues.length) return fail(issues[0].field,issues[0].reason);
  return {classification:'SOURCE_SHAPE_VALID',fields:states,field:'none',reason:'none',additionalFieldCount:countExtras(value)};
}

export function classifyMcpServerStartupStatus(value: unknown, identity: { expectedName: string; expectedThreadId: string }, durationMsSourceToken?: string): R67StartupStatusContractDecision {
  const sourceTypescript = projectMcpServerStartupStatusTypescript(value);
  const sourceJsonSchema = projectMcpServerStartupStatusJsonSchema(value,durationMsSourceToken);
  const numeric = isRecord(value) ? durationEvidence(value.durationMs,durationMsSourceToken) : durationEvidence(undefined);
  const decision = (classification:R67StartupStatusContractDecision['classification'], field:SourceField, reason:R67StartupStatusContractDecision['reason']): R67StartupStatusContractDecision => ({
    classification,field,reason,unknownFieldCount:sourceJsonSchema.additionalFieldCount,sourceTypescript,sourceJsonSchema,durationEvidence:numeric,
  });
  if (sourceJsonSchema.classification === 'SOURCE_SHAPE_INVALID') {
    return decision('INVALID_PROTOCOL_SHAPE',sourceJsonSchema.field,
      sourceJsonSchema.reason === 'precision' ? 'precision_uncertain' : sourceJsonSchema.reason);
  }
  if (sourceTypescript.classification === 'SOURCE_SHAPE_INVALID') {
    // The known source mismatch is requiredness only. JSON-valid omissions are
    // denied by the common local policy, never mislabeled JSON-invalid.
    return decision('VALID_PROTOCOL_POLICY_DENIED',sourceTypescript.field,'source_projection_mismatch');
  }
  if (numeric.localPolicy === 'deny' && isRecord(value) && typeof value.durationMs === 'number') {
    return decision('VALID_PROTOCOL_POLICY_DENIED','durationMs',numeric.sourceStructural === 'invalid' ? numeric.sourceStructuralReason : 'precision_uncertain');
  }
  if (!isRecord(value)) return decision('INVALID_PROTOCOL_SHAPE','envelope','type');
  if (sourceJsonSchema.additionalFieldCount > 0) return decision('VALID_PROTOCOL_POLICY_DENIED','unknown','unexpected_field');
  for (const field of ['name','threadId','environmentId','error'] as const) {
    const item = value[field];
    if (typeof item === 'string' && (item.length < 1 || item.length > 256)) return decision('VALID_PROTOCOL_POLICY_DENIED',field,'length');
  }
  if (typeof value.durationMs === 'number' && !Number.isSafeInteger(value.durationMs)) {
    return decision('VALID_PROTOCOL_POLICY_DENIED','durationMs','precision_uncertain');
  }
  if (typeof value.durationMs === 'number' && value.durationMs < 0) {
    return decision('VALID_PROTOCOL_POLICY_DENIED','durationMs','minimum');
  }
  if (value.name !== identity.expectedName || value.threadId !== identity.expectedThreadId) {
    return decision('VALID_PROTOCOL_POLICY_DENIED',value.name !== identity.expectedName ? 'name' : 'threadId','identity_mismatch');
  }
  return decision('VALID_PROTOCOL_POLICY_ALLOWED','none','none');
}

export function denyMcpServerStartupStatus(decision: R67StartupStatusContractDecision, field: SourceField, reason: R67StartupStatusContractDecision['reason']): R67StartupStatusContractDecision {
  return {...decision,classification:'VALID_PROTOCOL_POLICY_DENIED',field,reason};
}
