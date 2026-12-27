import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LocalArtifactStore } from './artifact-store.ts';
import { acquireLocalDataLease } from './local-backup.ts';
import { NativeJobStore } from './native-job-store.ts';

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

export interface OfflineArtifactAuditResult {
  status: 'clean' | 'issues-detected';
  auditedAt: string;
  counts: {
    orphanFiles: number;
    missingArtifacts: number;
    corruptArtifacts: number;
    totalIssues: number;
  };
  orphanFileIds: string[];
  missingArtifactIds: string[];
  corruptArtifactIds: string[];
}

export interface CleanupApplicationArtifactsOptions {
  dryRun?: boolean;
  confirmQuarantineOrphans?: boolean;
  confirmCleanupDerivatives?: boolean;
  quarantineDir?: string;
  now?: () => Date;
}

export interface OfflineArtifactCleanupResult {
  mode: 'dry-run' | 'applied';
  dryRun: boolean;
  auditedAt: string;
  auditBefore: OfflineArtifactAuditResult;
  auditAfter: OfflineArtifactAuditResult;
  plannedQuarantineOrphanIds: string[];
  plannedCleanupDerivativeIds: string[];
  quarantinedOrphanIds: string[];
  removedDerivativeIds: string[];
  quarantineDir: string | null;
  quarantineManifestPath: string | null;
}

function formatArtifactAuditSummary(
  audit: { orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] },
  now: () => Date,
): OfflineArtifactAuditResult {
  const totalIssues =
    audit.orphanFileIds.length +
    audit.missingArtifactIds.length +
    audit.corruptArtifactIds.length;
  return {
    status: totalIssues === 0 ? 'clean' : 'issues-detected',
    auditedAt: now().toISOString(),
    counts: {
      orphanFiles: audit.orphanFileIds.length,
      missingArtifacts: audit.missingArtifactIds.length,
      corruptArtifacts: audit.corruptArtifactIds.length,
      totalIssues,
    },
    orphanFileIds: audit.orphanFileIds,
    missingArtifactIds: audit.missingArtifactIds,
    corruptArtifactIds: audit.corruptArtifactIds,
  };
}

/** Runs an offline, read-only artifact integrity audit under the exclusive data-root lease. */
export async function auditApplicationArtifacts(
  dataRoot: string,
  options: { now?: () => Date } = {},
): Promise<OfflineArtifactAuditResult> {
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifacts-v1 store');
    if (!await exists(join(artifactRoot, 'artifact-manifest-v1.json'))) {
      throw new Error('Artifact manifest is missing; refusing to audit an uninitialized store');
    }
    const artifactStore = new LocalArtifactStore(artifactRoot);
    await artifactStore.load();
    const audit = await artifactStore.audit();
    return formatArtifactAuditSummary(audit, options.now ?? (() => new Date()));
  } finally {
    await lease.release();
  }
}

/**
 * Offline artifact maintenance under the exclusive data-root lease.
 * Defaults to dry-run; orphan remediation quarantines files outside artifacts-v1
 * with 0700/0600 permissions without deleting source bytes, and derivative cleanup
 * remains strictly bound to NativeJobStore terminal states.
 */
export async function cleanupApplicationArtifacts(
  dataRoot: string,
  options: CleanupApplicationArtifactsOptions = {},
): Promise<OfflineArtifactCleanupResult> {
  const confirmQuarantineOrphans = options.confirmQuarantineOrphans === true;
  const confirmCleanupDerivatives = options.confirmCleanupDerivatives === true;
  if (options.dryRun === true && (confirmQuarantineOrphans || confirmCleanupDerivatives)) {
    throw new Error('Cannot combine --dry-run with --confirm-quarantine-orphans or --confirm-cleanup-derivatives');
  }
  const dryRun = options.dryRun === true || (!confirmQuarantineOrphans && !confirmCleanupDerivatives);
  const now = options.now ?? (() => new Date());

  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifacts-v1 store');
    if (!await exists(join(artifactRoot, 'artifact-manifest-v1.json'))) {
      throw new Error('Artifact manifest is missing; refusing to inspect an uninitialized store');
    }

    let jobStore: NativeJobStore | null = null;
    const jobRootPath = join(source, 'native-jobs-v1');
    if (await exists(jobRootPath)) {
      const verifiedJobRoot = await requirePrivateDirectory(jobRootPath, 'native-jobs-v1 store');
      const candidateJobStore = new NativeJobStore(verifiedJobRoot);
      await candidateJobStore.load();
      jobStore = candidateJobStore;
    }

    const jobStateLookup = async (jobId: string) => {
      if (!jobStore) return null;
      return (await jobStore.get(jobId))?.state ?? null;
    };

    const artifactStore = new LocalArtifactStore(artifactRoot, { jobStateLookup });
    await artifactStore.load();
    const rawAuditBefore = await artifactStore.audit();
    const auditBefore = formatArtifactAuditSummary(rawAuditBefore, now);

    const artifacts = await artifactStore.list();
    const plannedCleanupDerivativeIds: string[] = [];
    for (const item of artifacts) {
      if (item.kind !== 'derivative' || !item.cleanupEligible || !item.jobId) continue;
      try {
        const state = await jobStateLookup(item.jobId);
        if (state === 'succeeded' || state === 'failed') plannedCleanupDerivativeIds.push(item.artifactId);
      } catch {
        // Fail closed when job state lookup is unavailable.
      }
    }
    plannedCleanupDerivativeIds.sort();

    if (dryRun) {
      return {
        mode: 'dry-run',
        dryRun: true,
        auditedAt: auditBefore.auditedAt,
        auditBefore,
        auditAfter: auditBefore,
        plannedQuarantineOrphanIds: [...auditBefore.orphanFileIds],
        plannedCleanupDerivativeIds,
        quarantinedOrphanIds: [],
        removedDerivativeIds: [],
        quarantineDir: null,
        quarantineManifestPath: null,
      };
    }

    let quarantinedOrphanIds: string[] = [];
    let quarantineDir: string | null = null;
    let quarantineManifestPath: string | null = null;
    if (confirmQuarantineOrphans && rawAuditBefore.orphanFileIds.length > 0) {
      const quarantineResult = await quarantineOrphanArtifacts(
        source,
        artifactRoot,
        new Set(artifacts.map((item) => item.artifactId)),
        options.quarantineDir,
        now,
      );
      quarantinedOrphanIds = quarantineResult.quarantinedOrphanIds;
      quarantineDir = quarantineResult.quarantineDir;
      quarantineManifestPath = quarantineResult.quarantineManifestPath;
    }

    let removedDerivativeIds: string[] = [];
    if (confirmCleanupDerivatives) {
      removedDerivativeIds = (await artifactStore.cleanupEligibleDerivatives()).sort();
    }

    const auditAfter = formatArtifactAuditSummary(await artifactStore.audit(), now);
    return {
      mode: 'applied',
      dryRun: false,
      auditedAt: auditAfter.auditedAt,
      auditBefore,
      auditAfter,
      plannedQuarantineOrphanIds: [...auditBefore.orphanFileIds],
      plannedCleanupDerivativeIds,
      quarantinedOrphanIds,
      removedDerivativeIds,
      quarantineDir,
      quarantineManifestPath,
    };
  } finally {
    await lease.release();
  }
}

async function quarantineOrphanArtifacts(
  dataRoot: string,
  artifactRoot: string,
  knownArtifactIds: Set<string>,
  requestedQuarantineDir: string | undefined,
  now: () => Date,
): Promise<{
  quarantineDir: string;
  quarantineManifestPath: string;
  quarantinedOrphanIds: string[];
}> {
  const orphans: Array<{ artifactId: string; kind: 'source' | 'derivative' | 'report'; sourcePath: string }> = [];
  for (const kind of ['source', 'derivative', 'report'] as const) {
    const dirPath = join(artifactRoot, 'objects', kind);
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(entry.name);
      if (match && !knownArtifactIds.has(match[1]!)) {
        orphans.push({ artifactId: match[1]!, kind, sourcePath: join(dirPath, entry.name) });
      }
    }
  }
  orphans.sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.kind.localeCompare(b.kind));

  let target: string;
  if (requestedQuarantineDir) {
    const targetInput = requireAbsolute(requestedQuarantineDir, 'quarantine directory');
    const targetParent = await requireDirectory(dirname(targetInput), 'quarantine parent');
    target = join(targetParent, basename(targetInput));
  } else {
    const defaultBase = join(dataRoot, 'artifacts-quarantine-v1');
    if (!await exists(defaultBase)) {
      await mkdir(defaultBase, { mode: 0o700 });
      await chmod(defaultBase, 0o700);
    }
    const verifiedBase = await requirePrivateDirectory(defaultBase, 'artifacts quarantine root');
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    target = join(verifiedBase, `quarantine-${stamp}-${randomUUID().slice(0, 8)}`);
  }

  if (isWithin(artifactRoot, target) || isWithin(target, artifactRoot)) {
    throw new Error('Quarantine directory must be outside artifacts-v1');
  }
  if (await exists(target)) {
    throw new Error('Quarantine directory already exists');
  }

  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  const canonicalTarget = await realpath(target);
  if (isWithin(artifactRoot, canonicalTarget) || isWithin(canonicalTarget, artifactRoot)) {
    throw new Error('Quarantine directory must be outside artifacts-v1');
  }

  const manifestEntries: Array<{
    artifactId: string;
    kind: 'source' | 'derivative' | 'report';
    sha256: string;
    sizeBytes: number;
    relativePath: string;
  }> = [];
  const touchedKinds = new Set<'source' | 'derivative' | 'report'>();

  for (const orphan of orphans) {
    const bytes = await readPrivateFile(orphan.sourcePath, DEFAULT_MAX_BYTES, `orphan artifact ${orphan.artifactId}`);
    const kindDir = join(canonicalTarget, orphan.kind);
    if (!await exists(kindDir)) {
      await mkdir(kindDir, { mode: 0o700 });
      await chmod(kindDir, 0o700);
    }
    const destPath = join(kindDir, `${orphan.artifactId}.blob`);
    await writePrivateFile(destPath, bytes);
    manifestEntries.push({
      artifactId: orphan.artifactId,
      kind: orphan.kind,
      sha256: digest(bytes),
      sizeBytes: bytes.length,
      relativePath: `${orphan.kind}/${orphan.artifactId}.blob`,
    });
    touchedKinds.add(orphan.kind);
  }

  const quarantineManifestPath = join(canonicalTarget, 'quarantine-manifest-v1.json');
  await writePrivateFile(
    quarantineManifestPath,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        format: 'folioweave-artifact-quarantine-v1',
        quarantinedAt: now().toISOString(),
        entries: manifestEntries,
      }),
    ),
  );
  await syncTreeDirectories(canonicalTarget);

  for (const orphan of orphans) {
    await unlink(orphan.sourcePath);
  }
  for (const kind of touchedKinds) {
    await syncDirectory(join(artifactRoot, 'objects', kind));
  }

  return {
    quarantineDir: canonicalTarget,
    quarantineManifestPath,
    quarantinedOrphanIds: [...new Set(orphans.map((item) => item.artifactId))].sort(),
  };
}

async function syncTreeDirectories(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const target = join(root, name);
    const metadata = await lstat(target);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) await syncTreeDirectories(target);
  }
  await syncDirectory(root);
}

function requireAbsolute(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`${label} must be absolute`);
  }
  const resolved = resolve(value);
  if (resolved !== value) throw new Error(`${label} must not contain traversal or noncanonical segments`);
  return resolved;
}

async function requirePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

async function requireDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owned, non-symlink directory`);
  }
  return await realpath(root);
}

async function readPrivateFile(value: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(value);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!after.isFile() || after.nlink !== 1 || (after.mode & 0o077) !== 0 || !ownedByCurrentUser(after.uid) || before.dev !== after.dev || before.ino !== after.ino || after.size > maxBytes) {
      throw new Error(`${label} changed while being read`);
    }
    const bytes = await file.readFile();
    if (bytes.length !== after.size) throw new Error(`${label} changed while being read`);
    const finalStat = await lstat(value);
    if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink !== 1 || (finalStat.mode & 0o077) !== 0 || !ownedByCurrentUser(finalStat.uid) || finalStat.dev !== after.dev || finalStat.ino !== after.ino || finalStat.size !== bytes.length) {
      throw new Error(`${label} changed while being read`);
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function writePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const file = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await chmod(filePath, 0o600);
}

async function syncDirectory(value: string): Promise<void> {
  const file = await open(value, constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function exists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
