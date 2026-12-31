import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LocalArtifactStore } from './artifact-store.ts';
import { acquireLocalDataLease } from './local-backup.ts';
import { NativeJobStore } from './native-job-store.ts';

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
type ArtifactRecord = Awaited<ReturnType<LocalArtifactStore['list']>>[number];
type JobStateLookup = NonNullable<NonNullable<ConstructorParameters<typeof LocalArtifactStore>[1]>['jobStateLookup']>;

interface RawArtifactAudit {
  orphanFileIds: string[];
  missingArtifactIds: string[];
  corruptArtifactIds: string[];
}

interface LabeledPath {
  targetPath: string;
  label: string;
}

interface CleanupExecutionMode {
  dryRun: boolean;
  confirmQuarantineOrphans: boolean;
  confirmCleanupDerivatives: boolean;
  now: () => Date;
}

interface OpenArtifactStoreRequest {
  dataRoot: string;
  missingManifestMessage: string;
  jobStateLookup?: JobStateLookup;
}

interface OrphanArtifactEntry {
  artifactId: string;
  kind: ArtifactKind;
  sourcePath: string;
}

interface QuarantineManifestEntry {
  artifactId: string;
  kind: ArtifactKind;
  sha256: string;
  sizeBytes: number;
  relativePath: string;
}

interface QuarantineOrphansRequest {
  dataRoot: string;
  artifactRoot: string;
  knownArtifactIds: ReadonlySet<string>;
  requestedQuarantineDir?: string;
  now: () => Date;
}

interface QuarantineOrphansResult {
  quarantineDir: string;
  quarantineManifestPath: string;
  quarantinedOrphanIds: string[];
}

interface PrivateFileReadRequest {
  filePath: string;
  maxBytes: number;
  label: string;
}

interface WritePrivateFileRequest {
  filePath: string;
  bytes: Buffer;
}

interface FileStatCheck {
  stat: Stats;
  maxBytes: number;
}

interface OpenedFileCheck {
  before: Stats;
  after: Stats;
  maxBytes: number;
}

interface PathContainmentCheck {
  parentPath: string;
  childPath: string;
}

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

function formatArtifactAuditSummary(audit: RawArtifactAudit, now: () => Date): OfflineArtifactAuditResult {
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

function resolveCleanupExecutionMode(options: CleanupApplicationArtifactsOptions): CleanupExecutionMode {
  const confirmQuarantineOrphans = options.confirmQuarantineOrphans === true;
  const confirmCleanupDerivatives = options.confirmCleanupDerivatives === true;
  const hasConfirmFlag = confirmQuarantineOrphans || confirmCleanupDerivatives;
  if (options.dryRun === true && hasConfirmFlag) {
    throw new Error('Cannot combine --dry-run with --confirm-quarantine-orphans or --confirm-cleanup-derivatives');
  }
  return {
    dryRun: options.dryRun === true || !hasConfirmFlag,
    confirmQuarantineOrphans,
    confirmCleanupDerivatives,
    now: options.now ?? (() => new Date()),
  };
}

async function openInitializedArtifactStore(
  request: OpenArtifactStoreRequest,
): Promise<{ artifactRoot: string; artifactStore: LocalArtifactStore }> {
  const artifactRoot = await requirePrivateDirectory({
    targetPath: join(request.dataRoot, 'artifacts-v1'),
    label: 'artifacts-v1 store',
  });
  if (!await exists(join(artifactRoot, 'artifact-manifest-v1.json'))) {
    throw new Error(request.missingManifestMessage);
  }
  const artifactStore = request.jobStateLookup
    ? new LocalArtifactStore(artifactRoot, { jobStateLookup: request.jobStateLookup })
    : new LocalArtifactStore(artifactRoot);
  await artifactStore.load();
  return { artifactRoot, artifactStore };
}

async function loadOptionalJobStore(dataRoot: string): Promise<NativeJobStore | null> {
  const jobRootPath = join(dataRoot, 'native-jobs-v1');
  if (!await exists(jobRootPath)) return null;
  const verifiedJobRoot = await requirePrivateDirectory({
    targetPath: jobRootPath,
    label: 'native-jobs-v1 store',
  });
  const candidateJobStore = new NativeJobStore(verifiedJobRoot);
  await candidateJobStore.load();
  return candidateJobStore;
}

async function isDerivativeEligibleForCleanup(
  item: ArtifactRecord,
  jobStateLookup: JobStateLookup,
): Promise<boolean> {
  if (item.kind !== 'derivative' || !item.cleanupEligible) return false;
  if (!item.jobId) return false;
  try {
    const state = await jobStateLookup(item.jobId);
    return state === 'succeeded' || state === 'failed';
  } catch {
    return false;
  }
}

async function collectPlannedCleanupDerivativeIds(
  artifacts: ReadonlyArray<ArtifactRecord>,
  jobStateLookup: JobStateLookup,
): Promise<string[]> {
  const eligibleIds: string[] = [];
  for (const item of artifacts) {
    if (await isDerivativeEligibleForCleanup(item, jobStateLookup)) {
      eligibleIds.push(item.artifactId);
    }
  }
  return eligibleIds.sort();
}

function buildDryRunCleanupResult(params: {
  auditBefore: OfflineArtifactAuditResult;
  plannedCleanupDerivativeIds: string[];
}): OfflineArtifactCleanupResult {
  const { auditBefore, plannedCleanupDerivativeIds } = params;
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

/** Runs an offline, read-only artifact integrity audit under the exclusive data-root lease. */
export async function auditApplicationArtifacts(
  dataRoot: string,
  options: { now?: () => Date } = {},
): Promise<OfflineArtifactAuditResult> {
  const source = await requirePrivateDirectory({ targetPath: dataRoot, label: 'application data root' });
  const lease = await acquireLocalDataLease(source);
  try {
    const { artifactStore } = await openInitializedArtifactStore({
      dataRoot: source,
      missingManifestMessage: 'Artifact manifest is missing; refusing to audit an uninitialized store',
    });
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
  const mode = resolveCleanupExecutionMode(options);
  const source = await requirePrivateDirectory({ targetPath: dataRoot, label: 'application data root' });
  const lease = await acquireLocalDataLease(source);
  try {
    const jobStore = await loadOptionalJobStore(source);
    const jobStateLookup: JobStateLookup = async (jobId) => (await jobStore?.get(jobId))?.state ?? null;
    const { artifactRoot, artifactStore } = await openInitializedArtifactStore({
      dataRoot: source,
      missingManifestMessage: 'Artifact manifest is missing; refusing to inspect an uninitialized store',
      jobStateLookup,
    });
    const rawAuditBefore = await artifactStore.audit();
    const auditBefore = formatArtifactAuditSummary(rawAuditBefore, mode.now);
    const artifacts = await artifactStore.list();
    const plannedCleanupDerivativeIds = await collectPlannedCleanupDerivativeIds(artifacts, jobStateLookup);

    if (mode.dryRun) {
      return buildDryRunCleanupResult({ auditBefore, plannedCleanupDerivativeIds });
    }

    const quarantineResult =
      mode.confirmQuarantineOrphans && rawAuditBefore.orphanFileIds.length > 0
        ? await quarantineOrphanArtifacts({
            dataRoot: source,
            artifactRoot,
            knownArtifactIds: new Set(artifacts.map((item) => item.artifactId)),
            requestedQuarantineDir: options.quarantineDir,
            now: mode.now,
          })
        : null;

    const removedDerivativeIds = mode.confirmCleanupDerivatives
      ? (await artifactStore.cleanupEligibleDerivatives()).sort()
      : [];

    const auditAfter = formatArtifactAuditSummary(await artifactStore.audit(), mode.now);
    return {
      mode: 'applied',
      dryRun: false,
      auditedAt: auditAfter.auditedAt,
      auditBefore,
      auditAfter,
      plannedQuarantineOrphanIds: [...auditBefore.orphanFileIds],
      plannedCleanupDerivativeIds,
      quarantinedOrphanIds: quarantineResult?.quarantinedOrphanIds ?? [],
      removedDerivativeIds,
      quarantineDir: quarantineResult?.quarantineDir ?? null,
      quarantineManifestPath: quarantineResult?.quarantineManifestPath ?? null,
    };
  } finally {
    await lease.release();
  }
}

async function collectKindOrphans(params: {
  artifactRoot: string;
  kind: ArtifactKind;
  knownArtifactIds: ReadonlySet<string>;
}): Promise<OrphanArtifactEntry[]> {
  const dirPath = join(params.artifactRoot, 'objects', params.kind);
  const entries = await readdir(dirPath, { withFileTypes: true });
  const orphans: OrphanArtifactEntry[] = [];
  for (const entry of entries) {
    const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(entry.name);
    if (match && !params.knownArtifactIds.has(match[1]!)) {
      orphans.push({ artifactId: match[1]!, kind: params.kind, sourcePath: join(dirPath, entry.name) });
    }
  }
  return orphans;
}

async function discoverOrphanArtifacts(params: {
  artifactRoot: string;
  knownArtifactIds: ReadonlySet<string>;
}): Promise<OrphanArtifactEntry[]> {
  const orphans: OrphanArtifactEntry[] = [];
  for (const kind of ARTIFACT_KINDS) {
    const kindOrphans = await collectKindOrphans({
      artifactRoot: params.artifactRoot,
      kind,
      knownArtifactIds: params.knownArtifactIds,
    });
    orphans.push(...kindOrphans);
  }
  return orphans.sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.kind.localeCompare(b.kind));
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  if (await exists(dirPath)) return;
  await mkdir(dirPath, { mode: 0o700 });
  await chmod(dirPath, 0o700);
}

async function resolveQuarantineTarget(request: QuarantineOrphansRequest): Promise<string> {
  if (request.requestedQuarantineDir) {
    const targetInput = requireAbsolute({
      targetPath: request.requestedQuarantineDir,
      label: 'quarantine directory',
    });
    const targetParent = await requireDirectory({
      targetPath: dirname(targetInput),
      label: 'quarantine parent',
    });
    return join(targetParent, basename(targetInput));
  }
  const defaultBase = join(request.dataRoot, 'artifacts-quarantine-v1');
  await ensurePrivateDir(defaultBase);
  const verifiedBase = await requirePrivateDirectory({
    targetPath: defaultBase,
    label: 'artifacts quarantine root',
  });
  const stamp = request.now().toISOString().replace(/[:.]/g, '-');
  return join(verifiedBase, `quarantine-${stamp}-${randomUUID().slice(0, 8)}`);
}

function assertOutsideArtifactRoot(params: { artifactRoot: string; candidatePath: string }): void {
  const insideArtifact = isWithin({ parentPath: params.artifactRoot, childPath: params.candidatePath });
  const containsArtifact = isWithin({ parentPath: params.candidatePath, childPath: params.artifactRoot });
  if (insideArtifact || containsArtifact) {
    throw new Error('Quarantine directory must be outside artifacts-v1');
  }
}

async function prepareQuarantineDirectory(request: QuarantineOrphansRequest): Promise<string> {
  const target = await resolveQuarantineTarget(request);
  assertOutsideArtifactRoot({ artifactRoot: request.artifactRoot, candidatePath: target });
  if (await exists(target)) {
    throw new Error('Quarantine directory already exists');
  }
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  const canonicalTarget = await realpath(target);
  assertOutsideArtifactRoot({ artifactRoot: request.artifactRoot, candidatePath: canonicalTarget });
  return canonicalTarget;
}

async function copyOrphanToQuarantine(params: {
  orphan: OrphanArtifactEntry;
  canonicalTarget: string;
}): Promise<QuarantineManifestEntry> {
  const { orphan, canonicalTarget } = params;
  const bytes = await readPrivateFile({
    filePath: orphan.sourcePath,
    maxBytes: DEFAULT_MAX_BYTES,
    label: `orphan artifact ${orphan.artifactId}`,
  });
  const kindDir = join(canonicalTarget, orphan.kind);
  await ensurePrivateDir(kindDir);
  await writePrivateFile({ filePath: join(kindDir, `${orphan.artifactId}.blob`), bytes });
  return {
    artifactId: orphan.artifactId,
    kind: orphan.kind,
    sha256: digest(bytes),
    sizeBytes: bytes.length,
    relativePath: `${orphan.kind}/${orphan.artifactId}.blob`,
  };
}

async function writeQuarantineManifest(params: {
  canonicalTarget: string;
  entries: QuarantineManifestEntry[];
  now: () => Date;
}): Promise<string> {
  const quarantineManifestPath = join(params.canonicalTarget, 'quarantine-manifest-v1.json');
  const payload = JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-artifact-quarantine-v1',
    quarantinedAt: params.now().toISOString(),
    entries: params.entries,
  });
  await writePrivateFile({ filePath: quarantineManifestPath, bytes: Buffer.from(payload) });
  await syncTreeDirectories(params.canonicalTarget);
  return quarantineManifestPath;
}

async function unlinkQuarantinedOrphans(params: {
  orphans: ReadonlyArray<OrphanArtifactEntry>;
  artifactRoot: string;
  touchedKinds: ReadonlySet<ArtifactKind>;
}): Promise<void> {
  for (const orphan of params.orphans) {
    await unlink(orphan.sourcePath);
  }
  for (const kind of params.touchedKinds) {
    await syncDirectory(join(params.artifactRoot, 'objects', kind));
  }
}

async function quarantineOrphanArtifacts(request: QuarantineOrphansRequest): Promise<QuarantineOrphansResult> {
  const orphans = await discoverOrphanArtifacts({
    artifactRoot: request.artifactRoot,
    knownArtifactIds: request.knownArtifactIds,
  });
  const canonicalTarget = await prepareQuarantineDirectory(request);
  const manifestEntries: QuarantineManifestEntry[] = [];
  const touchedKinds = new Set<ArtifactKind>();

  for (const orphan of orphans) {
    manifestEntries.push(await copyOrphanToQuarantine({ orphan, canonicalTarget }));
    touchedKinds.add(orphan.kind);
  }

  const quarantineManifestPath = await writeQuarantineManifest({
    canonicalTarget,
    entries: manifestEntries,
    now: request.now,
  });
  await unlinkQuarantinedOrphans({ orphans, artifactRoot: request.artifactRoot, touchedKinds });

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

function isValidAbsolutePath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\0')) return false;
  return isAbsolute(value);
}

function requireAbsolute(target: LabeledPath): string {
  if (!isValidAbsolutePath(target.targetPath)) {
    throw new Error(`${target.label} must be absolute`);
  }
  const resolved = resolve(target.targetPath);
  if (resolved !== target.targetPath) {
    throw new Error(`${target.label} must not contain traversal or noncanonical segments`);
  }
  return resolved;
}

function isOwnerOnlyMode(mode: number): boolean {
  return (mode & 0o077) === 0;
}

function isOwnedDirectory(metadata: Stats): boolean {
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) return false;
  return ownedByCurrentUser(metadata.uid);
}

async function requirePrivateDirectory(target: LabeledPath): Promise<string> {
  const root = requireAbsolute(target);
  const metadata = await lstat(root);
  if (!isOwnedDirectory(metadata) || !isOwnerOnlyMode(metadata.mode)) {
    throw new Error(`${target.label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

async function requireDirectory(target: LabeledPath): Promise<string> {
  const root = requireAbsolute(target);
  const metadata = await lstat(root);
  if (!isOwnedDirectory(metadata)) {
    throw new Error(`${target.label} must be an owned, non-symlink directory`);
  }
  return await realpath(root);
}

function isSafeRegularFileStat(check: FileStatCheck): boolean {
  const { stat, maxBytes } = check;
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  if (stat.nlink !== 1 || !isOwnerOnlyMode(stat.mode)) return false;
  return ownedByCurrentUser(stat.uid) && stat.size <= maxBytes;
}

function hasSameFileIdentity(check: { first: Stats; second: Stats }): boolean {
  return check.first.dev === check.second.dev && check.first.ino === check.second.ino;
}

function isConsistentOpenedFile(check: OpenedFileCheck): boolean {
  if (!isSafeRegularFileStat({ stat: check.after, maxBytes: check.maxBytes })) return false;
  return hasSameFileIdentity({ first: check.before, second: check.after });
}

async function readPrivateFile(request: PrivateFileReadRequest): Promise<Buffer> {
  const { filePath, maxBytes, label } = request;
  const before = await lstat(filePath);
  if (!isSafeRegularFileStat({ stat: before, maxBytes })) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!isConsistentOpenedFile({ before, after, maxBytes })) {
      throw new Error(`${label} changed while being read`);
    }
    const bytes = await file.readFile();
    if (bytes.length !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalStat = await lstat(filePath);
    if (!isConsistentOpenedFile({ before: after, after: finalStat, maxBytes }) || finalStat.size !== bytes.length) {
      throw new Error(`${label} changed while being read`);
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function writePrivateFile(request: WritePrivateFileRequest): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const file = await open(request.filePath, flags, 0o600);
  try {
    await file.writeFile(request.bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await chmod(request.filePath, 0o600);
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

function isWithin(check: PathContainmentCheck): boolean {
  const rel = relative(check.parentPath, check.childPath);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}
