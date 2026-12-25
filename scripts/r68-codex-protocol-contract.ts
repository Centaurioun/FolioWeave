// Codex 0.180.0-alpha.5.1 generated JSON Schema (draft 07).
// The generated TS requires environmentId; JSON Schema permits omission.
// Additional properties are permitted by that schema and denied by our policy.
const fields = ['status', 'serverName', 'installationId', 'environmentId'] as const;
const statuses = new Set(['disabled', 'connecting', 'connected', 'errored']);
type Field = typeof fields[number] | 'none' | 'unknown' | 'envelope';
type Reason = 'none' | 'missing' | 'type' | 'nullability' | 'enum' |
  'length' | 'policy_state' | 'unexpected_field' | 'invalid_envelope';
export type R68ContractDecision = {
  classification: 'INVALID_PROTOCOL_SHAPE' | 'VALID_PROTOCOL_POLICY_DENIED' | 'VALID_PROTOCOL_POLICY_ALLOWED';
  field: Field; reason: Reason; unknownFieldCount: number;
};
export function classifyRemoteControlStatus(value: unknown): R68ContractDecision {
  const invalid = (field: Field, reason: Reason): R68ContractDecision =>
    ({ classification:'INVALID_PROTOCOL_SHAPE', field, reason, unknownFieldCount:0 });
  const denied = (field: Field, reason: Reason, unknownFieldCount = 0): R68ContractDecision =>
    ({ classification:'VALID_PROTOCOL_POLICY_DENIED', field, reason, unknownFieldCount });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('envelope', 'invalid_envelope');
  const v = value as Record<string, unknown>;
  for (const field of ['status', 'serverName', 'installationId'] as const) {
    if (!Object.hasOwn(v, field)) return invalid(field, 'missing');
    if (v[field] === null) return invalid(field, 'nullability');
    if (typeof v[field] !== 'string') return invalid(field, 'type');
  }
  if (!statuses.has(v.status as string)) return invalid('status', 'enum');
  if (Object.hasOwn(v, 'environmentId') && v.environmentId !== null && typeof v.environmentId !== 'string') {
    return invalid('environmentId', 'type');
  }
  const unknownCount = Math.min(32, Object.keys(v).filter(k => !(fields as readonly string[]).includes(k)).length);
  if (unknownCount) return denied('unknown', 'unexpected_field', unknownCount);
  if (v.status !== 'disabled') return denied('status', 'policy_state');
  for (const field of ['serverName', 'installationId'] as const) {
    const size = (v[field] as string).length;
    if (size < 1 || size > 256) return denied(field, 'length');
  }
  if (!Object.hasOwn(v, 'environmentId') || v.environmentId !== null) return denied('environmentId', 'nullability');
  return { classification:'VALID_PROTOCOL_POLICY_ALLOWED', field:'none', reason:'none', unknownFieldCount:0 };
}
