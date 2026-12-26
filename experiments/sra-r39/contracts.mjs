import { createHash } from 'node:crypto';
import { z } from 'zod';
const fail = (code) => { throw new Error(code); };

export const PlanSummarySchema = z.object({
  projectId: z.string().min(1).max(128), planId: z.string().min(1).max(128),
  issueTitle: z.string().min(1).max(512), issueNumber: z.string().min(1).max(32),
  version: z.number().int().positive(), status: z.enum(['proposed', 'approved', 'processing', 'structurally-validated', 'native-verified', 'failed']),
  targetPageBudget: z.number().int().positive(), updatedAt: z.string().min(1),
}).strict();
export const RevisionSchema = z.object({ incarnation: z.string().min(1).max(128), generation: z.number().int().nonnegative() }).strict();
const JsonValueSchema = z.lazy(() => z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(z.string(), JsonValueSchema)]));
export const PlanDetailSchema = z.object({ projectId: z.string().min(1), planId: z.string().min(1), revision: RevisionSchema, plan: z.record(z.string(), JsonValueSchema) }).strict();
export const CursorClaimsSchema = z.object({
  projectId: z.string().min(1).max(128), resource: z.literal('issue-plans'),
  revision: RevisionSchema, queryHash: z.string().regex(/^[a-f0-9]{64}$/),
  sort: z.literal('planId-ascending'), afterPlanId: z.string().max(128).nullable(),
  limit: z.number().int().min(1).max(100),
}).strict();
export const ClientCursorSchema = z.object({ version: z.literal(1), claims: CursorClaimsSchema, integrity: z.literal('none') }).strict();
export const CursorIntegrityModeSchema = z.enum(['client-asserted', 'server-authenticated', 'server-maintained']);
export const StructuredErrorSchema = z.object({
  code: z.enum(['INVALID_CURSOR', 'CURSOR_SCOPE_MISMATCH', 'CURSOR_STALE', 'QUERY_MISMATCH', 'RESOURCE_NOT_FOUND', 'INCOMPLETE_RESULT']),
  retryable: z.boolean(), message: z.string().min(1).max(256),
}).strict();

export function queryFingerprint({ projectId, filters = {}, sort = 'planId-ascending' }) {
  // Canonical keys prevent object insertion order from changing query identity.
  const canonical = JSON.stringify({ projectId, filters: canonicalize(filters), sort });
  return createHash('sha256').update(canonical).digest('hex');
}
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  return value;
}
export function encodeClientCursor(rawClaims) {
  const claims = CursorClaimsSchema.parse(rawClaims);
  return Buffer.from(JSON.stringify({ version: 1, claims, integrity: 'none' })).toString('base64url');
}
export function decodeClientCursor(rawToken, current) {
  if (typeof rawToken !== 'string' || rawToken.length > 2048) fail('INVALID_CURSOR');
  let envelope;
  try { envelope = ClientCursorSchema.parse(JSON.parse(Buffer.from(rawToken, 'base64url').toString('utf8'))); }
  catch { fail('INVALID_CURSOR'); }
  const claims = envelope.claims;
  if (claims.projectId !== current.projectId || claims.resource !== current.resource || claims.sort !== current.sort) fail('CURSOR_SCOPE_MISMATCH');
  if (claims.revision.incarnation !== current.revision.incarnation || claims.revision.generation !== current.revision.generation) fail('CURSOR_STALE');
  if (claims.queryHash !== current.queryHash) fail('QUERY_MISMATCH');
  return claims;
}
export function reconstructRecords({ records, pageSize, expected }) {
  if (!Array.isArray(records) || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) fail('RECONSTRUCTION_INPUT_INVALID');
  if (!expected || !Number.isSafeInteger(expected.total) || expected.total < 0 || !Number.isSafeInteger(expected.pageCount) || expected.pageCount < 0) fail('COMPLETENESS_INVALID');
  if (records.length > pageSize) fail('PAGE_OVERFLOW');
  if (records.length !== expected.total || Math.ceil(records.length / pageSize) !== expected.pageCount) fail('INCOMPLETE_RESULT');
  const ids = new Set();
  for (const record of records) { if (!record || typeof record.id !== 'string' || ids.has(record.id)) fail('RECORD_IDENTITY_INVALID'); ids.add(record.id); }
  return records.map((record) => structuredClone(record));
}
