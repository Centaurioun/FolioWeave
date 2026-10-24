import { createHash } from 'node:crypto';
import { z } from 'zod';

const ID = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const SHA256 = z.string().regex(/^[a-f0-9]{64}$/);
const BOUNDED_PATH = z.string().min(1).max(4096);

export const PILOT_READ_ONLY_CAPABILITIES = Object.freeze([
  'discover-host',
  'enumerate-open-documents',
  'read-document-identity',
  'read-document-state',
] as const);

const PilotCapabilitiesSchema = z.tuple([
  z.literal('discover-host'),
  z.literal('enumerate-open-documents'),
  z.literal('read-document-identity'),
  z.literal('read-document-state'),
]);

export const PilotProbeRequestSchema = z.object({
  protocolVersion: z.literal('folio-native-pilot-v1'),
  projectId: ID,
  sourceArtifactId: ID,
  sourceSha256: SHA256,
  derivativeArtifactId: ID,
  derivativeSha256: SHA256,
  materializationId: ID,
  jobId: ID,
  issuePlanId: ID,
  issuePlanVersion: z.number().int().positive().max(1_000_000),
  issuePlanDigest: SHA256,
  expectedPath: BOUNDED_PATH,
  expectedProbeSha256: SHA256,
  requestId: ID,
  sessionId: z.string().regex(/^[a-f0-9]{32,128}$/),
  nonce: z.string().regex(/^[a-f0-9]{64,128}$/),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  probeVersion: z.string().min(1).max(64),
  capabilities: PilotCapabilitiesSchema,
}).strict().superRefine((request, ctx) => {
  if (Date.parse(request.expiresAt) <= Date.parse(request.issuedAt)) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Probe request expiry must follow issue time.' });
  }
  if (Date.parse(request.expiresAt) - Date.parse(request.issuedAt) > 5 * 60_000) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Probe request lifetime exceeds the five-minute bound.' });
  }
});
export type PilotProbeRequest = z.infer<typeof PilotProbeRequestSchema>;

const PilotDocumentObservationSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  fullName: BOUNDED_PATH,
  filePath: BOUNDED_PATH,
  saved: z.boolean(),
  modified: z.boolean(),
}).strict();

export const PilotHostObservationSchema = z.object({
  kind: z.literal('host-reported-untrusted'),
  requestId: ID,
  sessionId: z.string().regex(/^[a-f0-9]{32,128}$/),
  nonce: z.string().regex(/^[a-f0-9]{64,128}$/),
  probeSha256: SHA256,
  capturedAt: z.string().datetime(),
  host: z.object({
    name: z.literal('InDesign'),
    version: z.string().min(1).max(64),
    uxpVersion: z.string().min(1).max(64),
  }).strict(),
  documents: z.array(PilotDocumentObservationSchema).max(16),
}).strict();
export type PilotHostObservation = z.infer<typeof PilotHostObservationSchema>;

export interface PilotTargetBinding {
  readonly projectId: string;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly derivativeArtifactId: string;
  readonly derivativeSha256: string;
  readonly materializationId: string;
  readonly jobId: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly issuePlanDigest: string;
  readonly expectedPath: string;
  readonly expectedProbeSha256: string;
}

export interface PilotTrustedContext {
  /** Server-owned expected values; this evaluator is synthetic-only and is not an authorization API. */
  readonly target: PilotTargetBinding;
  readonly sessionId: string;
  readonly nonce: string;
  readonly now: number;
  readonly currentIssuePlanId: string;
  readonly currentIssuePlanVersion: number;
  readonly currentIssuePlanDigest: string;
  /** Per-evaluation challenge set. A nonce is burned after the first evaluation attempt. */
  readonly consumedNonces: Set<string>;
}

export type PilotExecutionState = 'response' | 'timeout' | 'cancelled-before-dispatch' | 'cancelled-after-dispatch' | 'worker-crash' | 'uxp-exception' | 'host-outcome-unknown' | 'partial';
export interface PilotIntegritySnapshot {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly device: number;
  readonly inode: number;
}

export interface PilotEvaluationOptions {
  readonly executionState?: PilotExecutionState;
  readonly sourceIntegrityBefore?: PilotIntegritySnapshot;
  readonly sourceIntegrityAfter?: PilotIntegritySnapshot;
  readonly derivativeIntegrityBefore?: PilotIntegritySnapshot;
  readonly derivativeIntegrityAfter?: PilotIntegritySnapshot;
}

export type PilotEvaluationReason =
  | 'invalid-request'
  | 'invalid-host-report'
  | 'request-scope-mismatch'
  | 'stale-issue-plan'
  | 'invalid-session-or-replay'
  | 'expired-authorization'
  | 'non-response-outcome'
  | 'probe-or-request-mismatch'
  | 'unsupported-host-version'
  | 'unsupported-uxp-version'
  | 'no-open-document'
  | 'ambiguous-open-documents'
  | 'document-target-mismatch'
  | 'document-not-saved'
  | 'document-modified'
  | 'source-integrity-drift'
  | 'derivative-integrity-drift';

export type PilotEvaluation =
  | { readonly status: 'matched-untrusted-host-report'; readonly reason: 'exact-single-document-match'; readonly nativeDispatchAllowed: false; readonly nativeProofAllowed: false; readonly hostDocumentId: number }
  | { readonly status: 'blocked'; readonly reason: PilotEvaluationReason; readonly nativeDispatchAllowed: false; readonly nativeProofAllowed: false };

function blocked(reason: PilotEvaluationReason): PilotEvaluation {
  return { status: 'blocked', reason, nativeDispatchAllowed: false, nativeProofAllowed: false };
}

function sameTarget(target: PilotTargetBinding, request: PilotProbeRequest): boolean {
  return target.projectId === request.projectId && target.sourceArtifactId === request.sourceArtifactId &&
    target.sourceSha256 === request.sourceSha256 && target.derivativeArtifactId === request.derivativeArtifactId &&
    target.derivativeSha256 === request.derivativeSha256 && target.materializationId === request.materializationId &&
    target.jobId === request.jobId && target.issuePlanId === request.issuePlanId &&
    target.issuePlanVersion === request.issuePlanVersion && target.issuePlanDigest === request.issuePlanDigest &&
    target.expectedPath === request.expectedPath && target.expectedProbeSha256 === request.expectedProbeSha256;
}

function versionAtLeast(actual: string, minimum: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][A-Za-z0-9.-]+)?$/.exec(actual);
  if (!match) return false;
  const version = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  for (let i = 0; i < minimum.length; i++) {
    if (version[i]! > minimum[i]!) return true;
    if (version[i]! < minimum[i]!) return false;
  }
  return true;
}

function integrityMatches(before?: PilotIntegritySnapshot, after?: PilotIntegritySnapshot, expectedHash?: string): boolean {
  if (!before && !after) return true;
  if (!before || !after) return false;
  return before.sha256 === after.sha256 && before.sizeBytes === after.sizeBytes &&
    before.device === after.device && before.inode === after.inode &&
    (expectedHash === undefined || before.sha256 === expectedHash);
}

/** Stable digest for synthetic fixture correlation. This does not authenticate a host report. */
export function pilotProbeRequestDigest(value: unknown): string | null {
  const parsed = PilotProbeRequestSchema.safeParse(value);
  if (!parsed.success) return null;
  return createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex');
}

/**
 * Pure synthetic protocol evaluator. It never calls a native transport and its
 * positive result is expressly an untrusted host assertion, never native proof.
 */
export function evaluateSyntheticPilotObservation(
  requestValue: unknown,
  observationValue: unknown,
  context: PilotTrustedContext,
  options: PilotEvaluationOptions = {},
): PilotEvaluation {
  const requestResult = PilotProbeRequestSchema.safeParse(requestValue);
  if (!requestResult.success) return blocked('invalid-request');
  const request = requestResult.data;
  if (context.consumedNonces.has(context.nonce)) return blocked('invalid-session-or-replay');
  context.consumedNonces.add(context.nonce);
  if (!sameTarget(context.target, request)) return blocked('request-scope-mismatch');
  if (request.issuePlanId !== context.currentIssuePlanId || request.issuePlanVersion !== context.currentIssuePlanVersion || request.issuePlanDigest !== context.currentIssuePlanDigest) return blocked('stale-issue-plan');
  if (request.sessionId !== context.sessionId || request.nonce !== context.nonce) return blocked('invalid-session-or-replay');
  const issued = Date.parse(request.issuedAt);
  const expiry = Date.parse(request.expiresAt);
  if (context.now < issued || context.now >= expiry) return blocked('expired-authorization');
  if ((options.executionState ?? 'response') !== 'response') return blocked('non-response-outcome');
  const observationResult = PilotHostObservationSchema.safeParse(observationValue);
  if (!observationResult.success) return blocked('invalid-host-report');
  const observation = observationResult.data;
  if (observation.requestId !== request.requestId || observation.sessionId !== request.sessionId || observation.nonce !== request.nonce || observation.probeSha256 !== request.expectedProbeSha256) return blocked('probe-or-request-mismatch');
  if (Date.parse(observation.capturedAt) < issued || Date.parse(observation.capturedAt) >= expiry || observation.capturedAt > new Date(context.now).toISOString()) return blocked('expired-authorization');
  if (!versionAtLeast(observation.host.version, [18, 5, 0])) return blocked('unsupported-host-version');
  if (!versionAtLeast(observation.host.uxpVersion, [7, 1, 0])) return blocked('unsupported-uxp-version');
  if (observation.documents.length === 0) return blocked('no-open-document');
  if (observation.documents.length !== 1) return blocked('ambiguous-open-documents');
  const document = observation.documents[0]!;
  if (document.fullName !== request.expectedPath || document.filePath !== request.expectedPath) return blocked('document-target-mismatch');
  if (!document.saved) return blocked('document-not-saved');
  if (document.modified) return blocked('document-modified');
  if (!integrityMatches(options.sourceIntegrityBefore, options.sourceIntegrityAfter, request.sourceSha256)) return blocked('source-integrity-drift');
  if (!integrityMatches(options.derivativeIntegrityBefore, options.derivativeIntegrityAfter, request.derivativeSha256)) return blocked('derivative-integrity-drift');
  return { status: 'matched-untrusted-host-report', reason: 'exact-single-document-match', nativeDispatchAllowed: false, nativeProofAllowed: false, hostDocumentId: document.id };
}
