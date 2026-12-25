import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  IdmlInddLineageRecordSchema,
  IdmlInddLineageApprovalScopeSchema,
  IdmlInddLineageScopeSchema,
  type IdmlInddLineageRecord,
  type IdmlInddLineageScope,
} from '../../contracts/src/native-authority.ts';

export interface IdmlInddLineageValidationContext {
  readonly now: number;
  readonly currentIssuePlanId: string;
  readonly currentIssuePlanVersion: number;
  readonly currentIssuePlanDigest: string;
}

export type IdmlInddLineageValidationReason =
  | 'invalid-record'
  | 'approval-scope-mismatch'
  | 'approval-expired'
  | 'stale-issue-plan'
  | 'invalid-paths'
  | 'source-integrity-drift'
  | 'materialized-idml-integrity-drift'
  | 'output-preexisted'
  | 'output-integrity-mismatch'
  | 'output-identity-collision'
  | 'host-observation-mismatch'
  | 'stale-lineage-timestamps';

export type IdmlInddLineageValidation =
  | { readonly status: 'valid-untrusted-lineage'; readonly nativeProofAllowed: false; readonly liveMutationAllowed: false }
  | { readonly status: 'blocked'; readonly reason: IdmlInddLineageValidationReason; readonly nativeProofAllowed: false; readonly liveMutationAllowed: false };

/** Stable digest of the complete, strict approval scope; this is a binding, not a signature. */
export function idmlInddLineageScopeDigest(input: unknown): string {
  const scope = IdmlInddLineageScopeSchema.parse(input);
  return createHash('sha256').update(canonicalJson(scope)).digest('hex');
}

/** Digest of the full persisted approval scope copied into a lineage event. */
export function idmlInddLineageApprovalScopeDigest(input: unknown): string {
  const scope = IdmlInddLineageApprovalScopeSchema.parse(input);
  return createHash('sha256').update(canonicalJson(scope)).digest('hex');
}

/**
 * Validates supplied lineage facts. A positive result means only that the record
 * is internally consistent; the host document and save claims remain untrusted.
 */
export function evaluateIdmlInddLineage(input: unknown, context: IdmlInddLineageValidationContext): IdmlInddLineageValidation {
  const parsed = IdmlInddLineageRecordSchema.safeParse(input);
  if (!parsed.success || !Number.isFinite(context.now)) return blocked('invalid-record');
  const record = parsed.data;
  const { scope, approval, hostObservation, integrity, output } = record;

  if (idmlInddLineageScopeDigest(scope) !== approval.scopeDigest) return blocked('approval-scope-mismatch');
  if (scope.issuePlanId !== context.currentIssuePlanId || scope.issuePlanVersion !== context.currentIssuePlanVersion ||
      scope.issuePlanDigest !== context.currentIssuePlanDigest) return blocked('stale-issue-plan');

  const approvedAt = Date.parse(approval.approvedAt);
  const expiresAt = Date.parse(approval.expiresAt);
  const consumedAt = Date.parse(approval.consumedAt);
  const startedAt = Date.parse(record.startedAt);
  const openedAt = Date.parse(hostObservation.openedAt);
  const savedAt = Date.parse(hostObservation.saveObservedAt);
  const sourceBeforeAt = Date.parse(integrity.sourceBefore.capturedAt);
  const sourceAfterAt = Date.parse(integrity.sourceAfter.capturedAt);
  const materializedBeforeAt = Date.parse(integrity.materializedIdmlBefore.capturedAt);
  const materializedAfterAt = Date.parse(integrity.materializedIdmlAfter.capturedAt);
  const outputBeforeAt = Date.parse(integrity.outputBefore.capturedAt);
  const outputAfterAt = Date.parse(integrity.outputAfter.capturedAt);
  const allTimes = [approvedAt, expiresAt, consumedAt, startedAt, openedAt, savedAt, sourceBeforeAt, sourceAfterAt,
    materializedBeforeAt, materializedAfterAt, outputBeforeAt, outputAfterAt];
  const observedTimes = [approvedAt, consumedAt, startedAt, openedAt, savedAt, sourceBeforeAt, sourceAfterAt,
    materializedBeforeAt, materializedAfterAt, outputBeforeAt, outputAfterAt];
  if (allTimes.some((time) => !Number.isFinite(time)) || approvedAt > consumedAt || consumedAt > startedAt ||
      sourceBeforeAt > startedAt || materializedBeforeAt > startedAt || outputBeforeAt > startedAt ||
      startedAt > openedAt || openedAt > savedAt || savedAt > sourceAfterAt || savedAt > materializedAfterAt ||
      savedAt > outputAfterAt || Math.max(...observedTimes) > context.now) return blocked('stale-lineage-timestamps');
  if (expiresAt <= approvedAt || startedAt >= expiresAt || outputAfterAt >= expiresAt) return blocked('approval-expired');

  if (![scope.sourcePath, scope.materializedPath, scope.outputRoot, scope.outputPath].every(isCanonicalAbsolutePath) ||
      !isContainedOutputPath(scope.outputRoot, scope.outputPath) || path.extname(scope.sourcePath) !== '.idml' ||
      path.extname(scope.materializedPath) !== '.idml' || path.extname(scope.outputPath) !== '.indd' ||
      scope.sourcePath === scope.materializedPath || scope.sourcePath === scope.outputPath ||
      scope.materializedPath === scope.outputPath) return blocked('invalid-paths');
  if (scope.sourceArtifactId === scope.derivativeArtifactId || scope.sourceArtifactId === scope.outputArtifactId ||
      scope.derivativeArtifactId === scope.outputArtifactId) return blocked('output-identity-collision');

  if (!snapshotMatches(integrity.sourceBefore, {
    path: scope.sourcePath, sha256: scope.sourceSha256, sizeBytes: scope.sourceSizeBytes,
    device: scope.sourceDevice, inode: scope.sourceInode,
  }) || !sameSnapshot(integrity.sourceBefore, integrity.sourceAfter)) return blocked('source-integrity-drift');

  if (!snapshotMatches(integrity.materializedIdmlBefore, {
    path: scope.materializedPath, sha256: scope.derivativeSha256, sizeBytes: scope.derivativeSizeBytes,
    device: scope.materializedDevice, inode: scope.materializedInode,
  }) || !sameSnapshot(integrity.materializedIdmlBefore, integrity.materializedIdmlAfter)) {
    return blocked('materialized-idml-integrity-drift');
  }
  if (scope.derivativeSha256 !== integrity.materializedIdmlBefore.sha256 ||
      scope.derivativeSizeBytes !== integrity.materializedIdmlBefore.sizeBytes) {
    return blocked('materialized-idml-integrity-drift');
  }

  if (integrity.outputBefore.path !== scope.outputPath || integrity.outputBefore.exists || output.artifactId !== scope.outputArtifactId ||
      output.path !== scope.outputPath || output.format !== 'indd' || integrity.outputAfter.path !== scope.outputPath ||
      integrity.outputAfter.linkCount !== 1) {
    return blocked('output-preexisted');
  }
  if (output.sha256 !== integrity.outputAfter.sha256 || output.sizeBytes !== integrity.outputAfter.sizeBytes) {
    return blocked('output-integrity-mismatch');
  }
  if (!isDistinctFileIdentity(integrity.outputAfter, integrity.sourceBefore) ||
      !isDistinctFileIdentity(integrity.outputAfter, integrity.materializedIdmlBefore) ||
      output.artifactId === scope.sourceArtifactId || output.artifactId === scope.derivativeArtifactId ||
      output.path === scope.sourcePath || output.path === scope.materializedPath) return blocked('output-identity-collision');

  if (hostObservation.openedPath !== scope.materializedPath || hostObservation.savedAsPath !== scope.outputPath ||
      !String(hostObservation.hostDocumentId).trim()) return blocked('host-observation-mismatch');

  return { status: 'valid-untrusted-lineage', nativeProofAllowed: false, liveMutationAllowed: false };
}

function blocked(reason: IdmlInddLineageValidationReason): IdmlInddLineageValidation {
  return { status: 'blocked', reason, nativeProofAllowed: false, liveMutationAllowed: false };
}

function snapshotMatches(snapshot: IdmlInddLineageRecord['integrity']['sourceBefore'], expected: {
  path: string; sha256: string; sizeBytes: number; device: number; inode: number;
}): boolean {
  return snapshot.path === expected.path && snapshot.sha256 === expected.sha256 && snapshot.sizeBytes === expected.sizeBytes &&
    snapshot.device === expected.device && snapshot.inode === expected.inode && snapshot.linkCount === 1;
}

function sameSnapshot(a: IdmlInddLineageRecord['integrity']['sourceBefore'], b: IdmlInddLineageRecord['integrity']['sourceAfter']): boolean {
  return a.path === b.path && a.sha256 === b.sha256 && a.sizeBytes === b.sizeBytes && a.device === b.device &&
    a.inode === b.inode && a.linkCount === b.linkCount;
}

function isDistinctFileIdentity(a: { device: number; inode: number }, b: { device: number; inode: number }): boolean {
  return a.device !== b.device || a.inode !== b.inode;
}

function isCanonicalAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) && path.resolve(value) === value && !value.split(path.sep).includes('..');
}

function isContainedOutputPath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
