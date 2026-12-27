import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LocalArtifactStore } from './artifact-store.ts';
import { acquireLocalDataLease } from './local-backup.ts';
import { NativeJobStore } from './native-job-store.ts';
import { type NativeArtifactMetadata, type NativeJobState } from '../../packages/contracts/src/index.ts';

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
type ArtifactKind = typeof ARTIFACT_KINDS[number];

export interface ArtifactAuditResult {
  dataRoot: string;
  orphanFileIds: string[];
  missingArtifactIds: string[];
  corruptArtifactIds: string[];
}

export interface ArtifactCleanupOptions {
  confirmQuarantineOrphans?: boolean;
  quarantineDir?: string;
  confirmCleanupDerivatives?: boolean;
}

export interface ArtifactCleanupResult {
  mode: 'dry-run' | 'execute';
  dryRun: boolean;
  dataRoot: string;
  quarantineDir: string | null;
  plannedOrphanQuarantineIds: string[];
  plannedDerivativeCleanupIds: string[];
  quarantinedOrphanIds: string[];
  cleanedDerivativeIds: string[];
  audit: {
    orphanFileIds: string[];
    missingArtifactIds: string[];
    corruptArtifactIds: string[];
  };
}

interface OrphanBlobEntry {
  artifactId: string;
  kind: ArtifactKind;
  sourcePath: string;
}

/**
 * Audits artifacts-v1 strictly offline under the exclusive application data-root lease.
 * Performs no filesystem writes.
 */
export async function auditApplicationArtifacts(dataRoot: string): Promise<ArtifactAuditResult> {
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requireInitializedArtifactStoreRoot(source);
    const artifactStore = new LocalArtifactStore(artifactRoot);
    await artifactStore.load();
    const audit = await artifactStore.audit();
    return {
      dataRoot: source,
      orphanFileIds: audit.orphanFileIds,
      missingArtifactIds: audit.missingArtifactIds,
      corruptArtifactIds: audit.corruptArtifactIds,
    };
  } finally {
    await lease.release();
  }
}

/**
 * Previews (default dry-run) or executes guarded offline artifact remediation under the
 * exclusive application data-root lease.
 * - Dry-run makes zero filesystem writes.
 * - Orphan remediation moves unmanifested `.blob` files into a new external `0700`
 *   quarantine directory with `0600` files instead of deleting them.
 * - Derivative cleanup requires `NativeJobStore.load()` + `recover()` and delegates to
 *   `LocalArtifactStore.cleanupEligibleDerivatives()`.
 */
export async function cleanupApplicationArtifacts(dataRoot: string, options: ArtifactCleanupOptions = {}): Promise<ArtifactCleanupResult> {
  const confirmQuarantineOrphans = options.confirmQuarantineOrphans === true;
  const confirmCleanupDerivatives = options.confirmCleanupDerivatives === true;
  const dryRun = !confirmQuarantineOrphans && !confirmCleanupDerivatives;

  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  if (confirmQuarantineOrphans && !options.quarantineDir) {
    throw new Error('Quarantine directory (--quarantine-dir) is required with --confirm-quarantine-orphans');
  }

  let validatedQuarantineDir: string | null = null;
  if (options.quarantineDir !== undefined) {
    const targetInput = requireAbsolute(options.quarantineDir, 'quarantine directory');
    const targetParent = await requireDirectory(dirname(targetInput), 'quarantine parent');
    const target = join(targetParent, basename(targetInput));
    if (isWithin(source, target) || isWithin(target, source)) {
      throw new Error('Quarantine directory must be outside the data root');
    }
    if (await exists(target)) {
      throw new Error('Quarantine directory already exists');
    }
    validatedQuarantineDir = target;
  }

  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requireInitializedArtifactStoreRoot(source);
    const initialStore = new LocalArtifactStore(artifactRoot);
    await initialStore.load();
    const initialArtifacts = await initialStore.list();
    const knownIds = new Set(initialArtifacts.map((item) => item.artifactId));
    const orphans = await findOrphanBlobs(artifactRoot, knownIds);
    const plannedOrphanQuarantineIds = orphans.map((entry) => entry.artifactId);

    if (dryRun) {
      const jobStates = await readNativeJobStatesReadOnly(join(source, 'native-jobs-v1'));
      const plannedDerivativeCleanupIds = selectEligibleDerivativeIds(initialArtifacts, jobStates);
      const audit = await initialStore.audit();
      return {
        mode: 'dry-run',
        dryRun: true,
        dataRoot: source,
        quarantineDir: validatedQuarantineDir,
        plannedOrphanQuarantineIds,
        plannedDerivativeCleanupIds,
        quarantinedOrphanIds: [],
        cleanedDerivativeIds: [],
        audit,
      };
    }

    const quarantinedOrphanIds: string[] = [];
    if (confirmQuarantineOrphans && validatedQuarantineDir) {
      const moved = await quarantineOrphanBlobs(source, validatedQuarantineDir, orphans);
      quarantinedOrphanIds.push(...moved);
    }

    let plannedDerivativeCleanupIds: string[] = [];
    const cleanedDerivativeIds: string[] = [];
    if (confirmCleanupDerivatives) {
      const jobRoot = await requirePrivateDirectory(join(source, 'native-jobs-v1'), 'native-jobs-v1 store');
      const jobStore = new NativeJobStore(jobRoot);
      await jobStore.load();
      await jobStore.recover();
      const jobs = await jobStore.list();
      const recoveredStates = new Map<string, NativeJobState>(jobs.map((job) => [job.jobId, job.state]));
      const artifactStore = new LocalArtifactStore(artifactRoot, {
        jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
      });
      await artifactStore.load();
      plannedDerivativeCleanupIds = selectEligibleDerivativeIds(await artifactStore.list(), recoveredStates);
      const removed = await artifactStore.cleanupEligibleDerivatives();
      cleanedDerivativeIds.push(...removed.sort());
    }

    const finalStore = new LocalArtifactStore(artifactRoot);
    await finalStore.load();
    const audit = await finalStore.audit();

    return {
      mode: 'execute',
      dryRun: false,
      dataRoot: source,
      quarantineDir: validatedQuarantineDir,
      plannedOrphanQuarantineIds: confirmQuarantineOrphans ? plannedOrphanQuarantineIds : [],
      plannedDerivativeCleanupIds,
      quarantinedOrphanIds: quarantinedOrphanIds.sort(),
      cleanedDerivativeIds,
      audit,
    };
  } finally {
    await lease.release();
  }
}

async function requireInitializedArtifactStoreRoot(dataRoot: string): Promise<string> {
  const artifactRoot = await requirePrivateDirectory(join(dataRoot, 'artifacts-v1'), 'artifacts-v1 store');
  const manifestPath = join(artifactRoot, 'artifact-manifest-v1.json');
  const manifestStat = await lstat(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.nlink !== 1 || (manifestStat.mode & 0o077) !== 0 || !ownedByCurrentUser(manifestStat.uid)) {
    throw new Error('Artifact manifest is missing or unsafe');
  }
  await requirePrivateDirectory(join(artifactRoot, 'objects'), 'artifacts-v1 objects directory');
  for (const kind of ARTIFACT_KINDS) {
    await requirePrivateDirectory(join(artifactRoot, 'objects', kind), `artifacts-v1 objects/${kind} directory`);
  }
  return artifactRoot;
}

async function findOrphanBlobs(artifactRoot: string, knownIds: ReadonlySet<string>): Promise<OrphanBlobEntry[]> {
  const found: OrphanBlobEntry[] = [];
  for (const kind of ARTIFACT_KINDS) {
    const dir = join(artifactRoot, 'objects', kind);
    const entries = await readdir(dir);
    for (const name of entries) {
      const match = ARTIFACT_BLOB_NAME.exec(name);
      if (match && !knownIds.has(match[1]!)) {
        found.push({
          artifactId: match[1]!,
          kind,
          sourcePath: join(dir, name),
        });
      }
    }
  }
  return found.sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.kind.localeCompare(b.kind));
}

async function quarantineOrphanBlobs(dataRoot: string, quarantineDir: string, orphans: readonly OrphanBlobEntry[]): Promise<string[]> {
  if (orphans.length === 0) return [];
  for (const orphan of orphans) {
    const stat = await lstat(orphan.sourcePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat.uid) || stat.size > DEFAULT_MAX_BYTES) {
      throw new Error(`Unsafe orphan artifact file: ${orphan.artifactId}`);
    }
  }
  await mkdir(quarantineDir, { mode: 0o700 });
  await chmod(quarantineDir, 0o700);
  const canonicalQuarantine = await realpath(quarantineDir);
  if (isWithin(dataRoot, canonicalQuarantine) || isWithin(canonicalQuarantine, dataRoot)) {
    throw new Error('Unsafe quarantine directory');
  }

  const moved: string[] = [];
  const createdKinds = new Set<ArtifactKind>();
  const touchedSourceDirs = new Set<string>();
  for (const orphan of orphans) {
    const { bytes, identity } = await readPrivateFileWithIdentity(orphan.sourcePath, DEFAULT_MAX_BYTES, `orphan artifact ${orphan.artifactId}`);
    const kindDir = join(canonicalQuarantine, orphan.kind);
    if (!createdKinds.has(orphan.kind)) {
      await mkdir(kindDir, { mode: 0o700 });
      await chmod(kindDir, 0o700);
      createdKinds.add(orphan.kind);
    }
    const destinationPath = join(kindDir, `${orphan.artifactId}.blob`);
    await writePrivateFile(destinationPath, bytes);
    await syncDirectory(kindDir);
    await syncDirectory(canonicalQuarantine);

    const current = await lstat(orphan.sourcePath);
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error(`Orphan artifact changed during quarantine: ${orphan.artifactId}`);
    }
    await unlink(orphan.sourcePath);
    touchedSourceDirs.add(dirname(orphan.sourcePath));
    moved.push(orphan.artifactId);
  }
  for (const dir of touchedSourceDirs) {
    await syncDirectory(dir);
  }
  return moved;
}

async function readPrivateFileWithIdentity(value: string, maxBytes: number, label: string): Promise<{ bytes: Buffer; identity: { dev: number; ino: number } }> {
  const before = await lstat(value);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino || after.size > maxBytes) {
      throw new Error(`${label} changed while being read`);
    }
    return { bytes: await file.readFile(), identity: { dev: after.dev, ino: after.ino } };
  } finally {
    await file.close();
  }
}

async function readNativeJobStatesReadOnly(jobRoot: string): Promise<Map<string, NativeJobState>> {
  const states = new Map<string, NativeJobState>();
  if (!(await exists(jobRoot))) return states;
  const canonicalRoot = await requirePrivateDirectory(jobRoot, 'native-jobs-v1 store');
  const journalPath = join(canonicalRoot, 'jobs.journal');
  if (!(await exists(journalPath))) return states;
  const bytes = await readPrivateFile(journalPath, DEFAULT_MAX_BYTES, 'native job journal');
  const completeLength = bytes.lastIndexOf(0x0a) + 1;
  if (completeLength <= 0) return states;
  const completeText = bytes.subarray(0, completeLength).toString('utf8');
  for (const line of completeText.split('\n').filter(Boolean)) {
    try {
      const parsed = JSON.parse(line) as { job?: { jobId?: unknown; state?: unknown } };
      const jobId = parsed?.job?.jobId;
      const state = parsed?.job?.state;
      if (typeof jobId === 'string' && typeof state === 'string') {
        states.set(jobId, state as NativeJobState);
      }
    } catch {
      // Fail closed in dry-run: an unreadable journal never authorizes derivative cleanup.
      return new Map();
    }
  }
  return states;
}

function selectEligibleDerivativeIds(artifacts: readonly NativeArtifactMetadata[], jobStates: ReadonlyMap<string, NativeJobState>): string[] {
  const eligible: string[] = [];
  for (const item of artifacts) {
    if (item.kind !== 'derivative' || !item.cleanupEligible || !item.jobId) continue;
    const state = jobStates.get(item.jobId);
    if (state === 'succeeded' || state === 'failed') {
      eligible.push(item.artifactId);
    }
  }
  return eligible.sort();
}

function requireAbsolute(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) throw new Error(`${label} must be absolute`);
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

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
