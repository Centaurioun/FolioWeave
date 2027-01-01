import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  ARTIFACT_BLOB_NAME,
  ARTIFACT_MANIFEST,
  MAX_VERIFIER_MANIFEST_BYTES,
  isSupportedArtifactKind,
  parseAndValidateArtifactManifest,
  readPrivateManifestFile,
  streamHashPrivateFile,
  type ArtifactKind,
  type VerifiedFileDigest,
} from './backup-verifier.ts';

export interface ExcludedOrphanArtifactRecord {
  artifactId: string;
  kind: ArtifactKind;
  sizeBytes: number;
  sha256: string;
}

export interface ArtifactOrphanExclusionContext {
  readonly manifestedByKind: ReadonlyMap<ArtifactKind, ReadonlySet<string>>;
  readonly manifestSizeBytes: number;
  readonly manifestSha256: string;
  readonly excludedOrphanArtifacts: ExcludedOrphanArtifactRecord[];
}

/**
 * Validates `artifacts-v1/artifact-manifest-v1.json` read-only under an active
 * local data lease so `createApplicationBackup({ excludeOrphanArtifacts: true })`
 * can skip only verified regular unmanifested `art_<uuid>.blob` files during staging.
 */
export async function prepareArtifactOrphanExclusion(
  artifactsRoot: string,
): Promise<ArtifactOrphanExclusionContext> {
  const manifestPath = join(artifactsRoot, ARTIFACT_MANIFEST);
  const manifestBytes = await readPrivateManifestFile(
    manifestPath,
    MAX_VERIFIER_MANIFEST_BYTES,
    'artifact manifest',
  );
  const { artifactsByKind } = parseAndValidateArtifactManifest(manifestBytes);
  const manifestedByKind = new Map<ArtifactKind, Set<string>>();
  for (const [kind, records] of artifactsByKind.entries()) {
    manifestedByKind.set(kind, new Set(records.keys()));
  }
  return {
    manifestedByKind,
    manifestSizeBytes: manifestBytes.length,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    excludedOrphanArtifacts: [],
  };
}

/**
 * Verifies that `artifacts-v1/artifact-manifest-v1.json` copied into backup staging
 * matches the exact bytes validated before staging began.
 */
export function verifyArtifactManifestUnchanged(
  context: ArtifactOrphanExclusionContext,
  copied: VerifiedFileDigest,
): void {
  if (copied.sizeBytes !== context.manifestSizeBytes || copied.sha256 !== context.manifestSha256) {
    throw new Error('Artifact manifest changed during backup staging');
  }
}

/**
 * Checks whether a validated regular single-link owner-only file under
 * `artifacts-v1/objects/<kind>/<art_uuid.blob>` is unmanifested.
 *
 * Returns `true` when the file is an unmanifested orphan that was stream-hashed
 * read-only and recorded in `context.excludedOrphanArtifacts` (so the caller skips
 * copying it into the backup payload). Returns `false` for manifested blobs or
 * non-object files.
 */
export async function tryRecordExcludedOrphanArtifact(
  context: ArtifactOrphanExclusionContext,
  currentPath: string,
  relativePath: string,
  maxSingleFileBytes: number,
): Promise<boolean> {
  const parts = relativePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'objects') {
    return false;
  }
  const kind = parts[1]!;
  const fileName = parts[2]!;
  if (!isSupportedArtifactKind(kind)) {
    return false;
  }
  const match = ARTIFACT_BLOB_NAME.exec(fileName);
  if (!match) {
    return false;
  }
  const artifactId = match[1]!;
  if (context.manifestedByKind.get(kind)?.has(artifactId)) {
    return false;
  }

  const verified = await streamHashPrivateFile(
    currentPath,
    maxSingleFileBytes,
    `artifacts-v1/${relativePath}`,
  );
  context.excludedOrphanArtifacts.push({
    artifactId,
    kind,
    sizeBytes: verified.sizeBytes,
    sha256: verified.sha256,
  });
  return true;
}

export function sortExcludedOrphanArtifacts(
  records: readonly ExcludedOrphanArtifactRecord[],
): ExcludedOrphanArtifactRecord[] {
  return [...records].sort((a, b) =>
    a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0,
  );
}
