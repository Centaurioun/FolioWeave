import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  NativeArtifactMetadataSchema,
  type NativeArtifactMetadata,
} from '../../../packages/contracts/src/index.ts';
import {
  readPrivateFile,
  requireAbsolute,
  requirePrivateDirectory,
  syncDirectory,
} from './backup-fs.ts';

const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
const CONTENT_BLOB_NAME = /^([a-f0-9]{64})\.blob$/;
const SHARD_PREFIX_NAME = /^[a-f0-9]{2}$/;
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const MAX_ARTIFACT_DIAGNOSTIC_IDS = 20;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface ArtifactVerifierDigest {
  sizeBytes: number;
  sha256: string;
}

export interface VerifyArtifactBlobFnParams {
  blobPath: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  digestKey: string;
  verifiedDigests?: ReadonlyMap<string, ArtifactVerifierDigest>;
  maxFileBytes: number;
  label: string;
  onFileHashed?: (relativePath: string) => void;
}

export interface VerifyArtifactStoreOptions {
  verifiedDigests?: ReadonlyMap<string, ArtifactVerifierDigest>;
  onFileHashed?: (relativePath: string) => void;
}

interface ArtifactDirectoryFindings {
  orphanIds: string[];
  missingIds: string[];
  corruptIds: string[];
  unexpectedEntries: string[];
  missingIdSet: Set<string>;
}

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

function formatBoundedDiagnosticList(label: string, rawItems: readonly string[]): string | null {
  if (rawItems.length === 0) return null;
  const uniqueSorted = [...new Set(rawItems)].sort();
  if (uniqueSorted.length <= MAX_ARTIFACT_DIAGNOSTIC_IDS) {
    return `${label}=[${uniqueSorted.join(', ')}]`;
  }
  const shown = uniqueSorted.slice(0, MAX_ARTIFACT_DIAGNOSTIC_IDS).join(', ');
  const remaining = uniqueSorted.length - MAX_ARTIFACT_DIAGNOSTIC_IDS;
  return `${label}=[${shown}, +${remaining} more]`;
}

function formatArtifactIntegrityError(findings: {
  orphanIds: readonly string[];
  missingIds: readonly string[];
  corruptIds: readonly string[];
  unexpectedEntries: readonly string[];
}): string {
  const parts = [
    formatBoundedDiagnosticList('orphan', findings.orphanIds),
    formatBoundedDiagnosticList('missing', findings.missingIds),
    formatBoundedDiagnosticList('corrupt', findings.corruptIds),
    formatBoundedDiagnosticList('unexpected', findings.unexpectedEntries),
  ].filter((part): part is string => part !== null);
  const summary = parts.length > 0 ? ` (${parts.join('; ')})` : '';
  const hint = findings.orphanIds.length > 0
    ? '; quarantine orphan blobs offline with tools/local-backup.ts quarantine-orphans <data-root> <new-quarantine-dir>'
    : '';
  return `Artifact backup failed integrity or orphan checks${summary}${hint}`;
}

async function ensurePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  try {
    return await requirePrivateDirectory(root, label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(root, { recursive: false, mode: 0o700 });
    await chmod(root, 0o700);
    return requirePrivateDirectory(root, label);
  }
}

async function replacePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(temporary, flags, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, filePath);
  await chmod(filePath, 0o600);
  await syncDirectory(dirname(filePath));
}

function verifyPreVerifiedManifestDigest(params: {
  manifestBytes: Buffer;
  digestKey: string;
  verifiedDigests: ReadonlyMap<string, ArtifactVerifierDigest> | undefined;
  onFileHashed: ((relativePath: string) => void) | undefined;
  errorMessage: string;
}): void {
  const preVerified = params.verifiedDigests?.get(params.digestKey);
  if (preVerified === undefined) return;
  const actualSha256 = createHash('sha256').update(params.manifestBytes).digest('hex');
  params.onFileHashed?.(params.digestKey);
  if (params.manifestBytes.length !== preVerified.sizeBytes || actualSha256 !== preVerified.sha256) {
    throw new Error(params.errorMessage);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidManifestEnvelope(raw: unknown): raw is { schemaVersion: 1; artifacts: unknown[] } {
  if (!isPlainRecord(raw)) return false;
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.artifacts)) return false;
  return !Object.keys(raw).some((k) => k !== 'schemaVersion' && k !== 'artifacts');
}

function extractArtifactManifestRecords(artifactBytes: Buffer): NativeArtifactMetadata[] {
  const raw = JSON.parse(artifactBytes.toString('utf8')) as unknown;
  if (!isValidManifestEnvelope(raw)) throw new Error();
  return raw.artifacts.map((item: unknown) => {
    if (!isPlainRecord(item)) throw new Error();
    const copy = { ...item };
    delete copy.materializations;
    return NativeArtifactMetadataSchema.parse(copy);
  });
}

function parseAndIndexArtifactManifest(artifactBytes: Buffer): {
  artifactRecords: NativeArtifactMetadata[];
  artifactsById: Map<string, NativeArtifactMetadata>;
  artifactsByKind: Map<ArtifactKind, Map<string, NativeArtifactMetadata>>;
  legacyByKind: Map<ArtifactKind, Map<string, NativeArtifactMetadata>>;
  expectedContentBlobs: Map<string, { sha256: string; sizeBytes: number; artifactIds: string[] }>;
} {
  let artifactRecords: NativeArtifactMetadata[];
  try {
    artifactRecords = extractArtifactManifestRecords(artifactBytes);
  } catch {
    throw new Error('Artifact backup manifest is invalid');
  }

  const artifactsById = new Map<string, NativeArtifactMetadata>();
  const artifactsByKind = new Map<ArtifactKind, Map<string, NativeArtifactMetadata>>([
    ['source', new Map()],
    ['derivative', new Map()],
    ['report', new Map()],
  ]);
  const legacyByKind = new Map<ArtifactKind, Map<string, NativeArtifactMetadata>>([
    ['source', new Map()],
    ['derivative', new Map()],
    ['report', new Map()],
  ]);
  const expectedContentBlobs = new Map<string, { sha256: string; sizeBytes: number; artifactIds: string[] }>();

  for (const entry of artifactRecords) {
    if (!SAFE_ARTIFACT_ID.test(entry.artifactId) || !isSupportedArtifactKind(entry.kind) || artifactsById.has(entry.artifactId)) {
      throw new Error('Artifact backup manifest is invalid');
    }
    artifactsById.set(entry.artifactId, entry);
    artifactsByKind.get(entry.kind)!.set(entry.artifactId, entry);
    if (entry.storageLayout === 'content-addressed-sha256') {
      const existing = expectedContentBlobs.get(entry.sha256);
      if (existing && existing.sizeBytes !== entry.sizeBytes) {
        throw new Error('Artifact backup manifest is invalid');
      }
      if (existing) {
        existing.artifactIds.push(entry.artifactId);
      } else {
        expectedContentBlobs.set(entry.sha256, {
          sha256: entry.sha256,
          sizeBytes: entry.sizeBytes,
          artifactIds: [entry.artifactId],
        });
      }
    } else {
      legacyByKind.get(entry.kind)!.set(entry.artifactId, entry);
    }
  }

  return { artifactRecords, artifactsById, artifactsByKind, legacyByKind, expectedContentBlobs };
}

function classifyArtifactDirectoryNames(params: {
  names: readonly string[];
  kind: ArtifactKind;
  expected: ReadonlyMap<string, NativeArtifactMetadata>;
  findings: ArtifactDirectoryFindings;
}): Set<string> {
  const { names, kind, expected, findings } = params;
  const presentIds = new Set<string>();
  for (const name of names) {
    const match = ARTIFACT_BLOB_NAME.exec(name);
    if (!match) {
      findings.unexpectedEntries.push(`objects/${kind}/${name}`);
      continue;
    }
    const artifactId = match[1]!;
    if (!expected.has(artifactId)) {
      findings.orphanIds.push(artifactId);
    } else {
      presentIds.add(artifactId);
    }
  }
  return presentIds;
}

async function scanSingleArtifactKindDirectory(params: {
  objectsRoot: string;
  kind: ArtifactKind;
  expected: ReadonlyMap<string, NativeArtifactMetadata>;
  findings: ArtifactDirectoryFindings;
}): Promise<void> {
  const { objectsRoot, kind, expected, findings } = params;
  const kindDir = await ensurePrivateDirectory(join(objectsRoot, kind), `artifact ${kind} directory`);
  const names = await readdir(kindDir);
  const presentIds = classifyArtifactDirectoryNames({ names, kind, expected, findings });
  for (const expectedId of expected.keys()) {
    if (!presentIds.has(expectedId)) {
      findings.missingIds.push(expectedId);
      findings.missingIdSet.add(expectedId);
    }
  }
}

async function scanContentAddressedDirectory(params: {
  objectsRoot: string;
  expectedContentBlobs: ReadonlyMap<string, { sha256: string; sizeBytes: number; artifactIds: string[] }>;
  findings: ArtifactDirectoryFindings;
}): Promise<void> {
  const { objectsRoot, expectedContentBlobs, findings } = params;
  const shaRootPath = join(objectsRoot, 'sha256');
  let shaRootExists = false;
  try {
    await requirePrivateDirectory(shaRootPath, 'artifact sha256 directory');
    shaRootExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    for (const entry of expectedContentBlobs.values()) {
      for (const artifactId of entry.artifactIds) {
        findings.missingIds.push(artifactId);
        findings.missingIdSet.add(artifactId);
      }
    }
    return;
  }

  if (!shaRootExists) return;
  const seenContentHashes = new Set<string>();
  const shardNames = await readdir(shaRootPath);
  for (const shard of shardNames) {
    if (!SHARD_PREFIX_NAME.test(shard)) {
      findings.unexpectedEntries.push(`objects/sha256/${shard}`);
      continue;
    }
    const shardDir = await requirePrivateDirectory(join(shaRootPath, shard), `artifact sha256 shard ${shard}`);
    const names = await readdir(shardDir);
    for (const name of names) {
      const match = CONTENT_BLOB_NAME.exec(name);
      if (!match || !match[1]!.startsWith(shard)) {
        findings.unexpectedEntries.push(`objects/sha256/${shard}/${name}`);
        continue;
      }
      const sha256 = match[1]!;
      if (!expectedContentBlobs.has(sha256)) {
        findings.orphanIds.push(`sha256:${sha256}`);
      } else {
        seenContentHashes.add(sha256);
      }
    }
  }
  for (const [sha256, entry] of expectedContentBlobs) {
    if (!seenContentHashes.has(sha256)) {
      for (const artifactId of entry.artifactIds) {
        findings.missingIds.push(artifactId);
        findings.missingIdSet.add(artifactId);
      }
    }
  }
}

async function scanArtifactDirectories(
  objectsRoot: string,
  legacyByKind: ReadonlyMap<ArtifactKind, ReadonlyMap<string, NativeArtifactMetadata>>,
  expectedContentBlobs: ReadonlyMap<string, { sha256: string; sizeBytes: number; artifactIds: string[] }>,
): Promise<ArtifactDirectoryFindings> {
  const findings: ArtifactDirectoryFindings = {
    orphanIds: [],
    missingIds: [],
    corruptIds: [],
    unexpectedEntries: [],
    missingIdSet: new Set<string>(),
  };
  for (const kind of ARTIFACT_KINDS) {
    await scanSingleArtifactKindDirectory({
      objectsRoot,
      kind,
      expected: legacyByKind.get(kind)!,
      findings,
    });
  }
  await scanContentAddressedDirectory({ objectsRoot, expectedContentBlobs, findings });
  return findings;
}

async function verifySingleArtifactBlob(params: {
  objectsRoot: string;
  artifact: NativeArtifactMetadata;
  options: VerifyArtifactStoreOptions;
  maxFileBytes: number;
  findings: ArtifactDirectoryFindings;
  verifiedContentBlobs: Map<string, 'ok' | 'missing' | 'corrupt'>;
  verifyBlobDigest: (input: VerifyArtifactBlobFnParams) => Promise<boolean>;
}): Promise<void> {
  const { objectsRoot, artifact, options, maxFileBytes, findings, verifiedContentBlobs, verifyBlobDigest } = params;
  if (findings.missingIdSet.has(artifact.artifactId)) return;
  if (artifact.storageLayout === 'content-addressed-sha256') {
    const cached = verifiedContentBlobs.get(artifact.sha256);
    if (cached === 'ok') return;
    if (cached === 'missing') {
      findings.missingIds.push(artifact.artifactId);
      return;
    }
    if (cached === 'corrupt') {
      findings.corruptIds.push(artifact.artifactId);
      return;
    }
    const prefix = artifact.sha256.slice(0, 2);
    const relPath = `artifacts-v1/objects/sha256/${prefix}/${artifact.sha256}.blob`;
    const blobPath = join(objectsRoot, 'sha256', prefix, `${artifact.sha256}.blob`);
    try {
      const valid = await verifyBlobDigest({
        blobPath,
        expectedSizeBytes: artifact.sizeBytes,
        expectedSha256: artifact.sha256,
        digestKey: relPath,
        verifiedDigests: options.verifiedDigests,
        maxFileBytes,
        label: relPath,
        onFileHashed: options.onFileHashed,
      });
      if (!valid) {
        verifiedContentBlobs.set(artifact.sha256, 'corrupt');
        findings.corruptIds.push(artifact.artifactId);
      } else {
        verifiedContentBlobs.set(artifact.sha256, 'ok');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        verifiedContentBlobs.set(artifact.sha256, 'missing');
        findings.missingIds.push(artifact.artifactId);
      } else {
        verifiedContentBlobs.set(artifact.sha256, 'corrupt');
        findings.corruptIds.push(artifact.artifactId);
      }
    }
    return;
  }

  const relPath = `artifacts-v1/objects/${artifact.kind}/${artifact.artifactId}.blob`;
  const blobPath = join(objectsRoot, artifact.kind, `${artifact.artifactId}.blob`);
  try {
    const valid = await verifyBlobDigest({
      blobPath,
      expectedSizeBytes: artifact.sizeBytes,
      expectedSha256: artifact.sha256,
      digestKey: relPath,
      verifiedDigests: options.verifiedDigests,
      maxFileBytes,
      label: relPath,
      onFileHashed: options.onFileHashed,
    });
    if (!valid) findings.corruptIds.push(artifact.artifactId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      findings.missingIds.push(artifact.artifactId);
    } else {
      findings.corruptIds.push(artifact.artifactId);
    }
  }
}

function assertArtifactLineage(
  artifact: NativeArtifactMetadata,
  projectIds: ReadonlySet<string>,
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>,
): void {
  if (!projectIds.has(artifact.projectId)) {
    throw new Error(`Artifact backup has a project reference outside the workspace: ${artifact.artifactId}`);
  }
  if (!artifact.sourceArtifactId) return;
  const source = sourceArtifacts.get(artifact.sourceArtifactId);
  if (!source || source.projectId !== artifact.projectId) {
    throw new Error(`Artifact backup has a missing or foreign source lineage: ${artifact.artifactId}`);
  }
}

export async function verifyAndNormalizeArtifactStore(params: {
  artifactRoot: string;
  projectIds: ReadonlySet<string>;
  options: VerifyArtifactStoreOptions;
  maxManifestBytes: number;
  maxFileBytes: number;
  modifiedPaths: string[];
  verifyBlobDigest: (input: VerifyArtifactBlobFnParams) => Promise<boolean>;
}): Promise<{
  artifactsById: Map<string, NativeArtifactMetadata>;
  sourceArtifacts: Map<string, NativeArtifactMetadata>;
}> {
  const { artifactRoot, projectIds, options, maxManifestBytes, maxFileBytes, modifiedPaths, verifyBlobDigest } = params;
  const artifactManifestPath = join(artifactRoot, ARTIFACT_MANIFEST);
  const artifactBytes = await readPrivateFile(artifactManifestPath, maxManifestBytes, 'artifact manifest');
  verifyPreVerifiedManifestDigest({
    manifestBytes: artifactBytes,
    digestKey: `artifacts-v1/${ARTIFACT_MANIFEST}`,
    verifiedDigests: options.verifiedDigests,
    onFileHashed: options.onFileHashed,
    errorMessage: 'Artifact backup manifest integrity check failed',
  });

  const { artifactRecords, artifactsById, artifactsByKind, legacyByKind, expectedContentBlobs } = parseAndIndexArtifactManifest(artifactBytes);
  const normalizedArtifactBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: artifactRecords }));
  if (Buffer.compare(normalizedArtifactBytes, artifactBytes) !== 0) {
    await replacePrivateFile(artifactManifestPath, normalizedArtifactBytes);
    modifiedPaths.push(`artifacts-v1/${ARTIFACT_MANIFEST}`);
  }

  const objectsRoot = await ensurePrivateDirectory(join(artifactRoot, 'objects'), 'artifact objects directory');
  const findings = await scanArtifactDirectories(objectsRoot, legacyByKind, expectedContentBlobs);
  const verifiedContentBlobs = new Map<string, 'ok' | 'missing' | 'corrupt'>();
  const sourceArtifacts = artifactsByKind.get('source')!;
  for (const artifact of artifactsById.values()) {
    await verifySingleArtifactBlob({
      objectsRoot,
      artifact,
      options,
      maxFileBytes,
      findings,
      verifiedContentBlobs,
      verifyBlobDigest,
    });
    assertArtifactLineage(artifact, projectIds, sourceArtifacts);
  }

  const hasFinding = findings.orphanIds.length > 0 ||
    findings.missingIds.length > 0 ||
    findings.corruptIds.length > 0 ||
    findings.unexpectedEntries.length > 0;
  if (hasFinding) {
    throw new Error(formatArtifactIntegrityError(findings));
  }

  return { artifactsById, sourceArtifacts };
}
