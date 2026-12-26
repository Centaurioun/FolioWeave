const fail = (code) => { throw new Error(code); };
export function encodeContinuation({ projectId, planId, version, cursor, limit }) {
  if (![projectId, planId].every((v) => typeof v === 'string' && v.length > 0)) fail('IDENTITY_REQUIRED');
  if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('PAGE_BOUNDS_INVALID');
  const payload = { projectId, planId, version, cursor, limit };
  // Encoding is opaque only. It is neither signed nor an authorization credential.
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}
export function decodeContinuation(token) {
  if (typeof token !== 'string' || token.length > 2048) fail('CURSOR_INVALID');
  let parsed;
  try { parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')); } catch { fail('CURSOR_INVALID'); }
  const payload = parsed;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('CURSOR_INVALID');
  if (typeof payload.projectId !== 'string' || typeof payload.planId !== 'string' || !Number.isSafeInteger(payload.version) || !Number.isSafeInteger(payload.cursor) || payload.cursor < 0 || !Number.isSafeInteger(payload.limit) || payload.limit < 1 || payload.limit > 100) fail('CURSOR_INVALID');
  return payload;
}
export function assertContinuationBinding(payload, current) {
  if (!current || payload.projectId !== current.projectId || payload.planId !== current.planId) fail('CURSOR_SCOPE_MISMATCH');
  if (payload.version !== current.version) fail('CURSOR_STALE');
  return { cursor: payload.cursor, limit: payload.limit };
}
export function reconstructRecords({ records, pageSize, expected }) {
  if (!Array.isArray(records) || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) fail('RECONSTRUCTION_INPUT_INVALID');
  if (records.length > pageSize) fail('PAGE_OVERFLOW');
  if (!Number.isSafeInteger(expected.total) || expected.total < 0 || !Number.isSafeInteger(expected.pageCount) || expected.pageCount < 0) fail('COMPLETENESS_INVALID');
  if (records.length !== expected.total || Math.ceil(records.length / pageSize) !== expected.pageCount) fail('INCOMPLETE_RESULT');
  const ids = new Set();
  for (const record of records) { if (!record || typeof record.id !== 'string' || ids.has(record.id)) fail('RECORD_IDENTITY_INVALID'); ids.add(record.id); }
  return records.map((record) => structuredClone(record));
}
