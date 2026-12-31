import { type Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { LocalArtifactStore } from './artifact-store.ts';
import { acquireLocalDataLease } from './local-backup.ts';
import {
  isPrivateRegularFileStat,
  matchesFileIdentity,
  pathExists,
  pathsOverlap,
  readPrivateFile,
  readPrivateFileWithIdentity,
  requireAbsolute,
  requireDirectory,
  requirePrivateDirectory,
  syncDirectory,
  writePrivateFile,
  type FileIdentity,
} from './local-artifact-fs.ts';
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

interface ResolvedCleanupPlan {
  dataRoot: string;
  confirmQuarantineOrphans: boolean;
  confirmCleanupDerivatives: boolean;
  dryRun: boolean;
  quarantineDir: string | null;
}

interface QuarantineDirValidationSpec {
  dataRoot: string;
  quarantineDir?: string;
  required: boolean;
}

interface DryRunCleanupContext {
  plan: ResolvedCleanupPlan;
  initialStore: LocalArtifactStore;
  initialArtifacts: readonly NativeArtifactMetadata[];
  orphans: readonly OrphanBlobEntry[];
}

interface ConfirmedCleanupContext {
  plan: ResolvedCleanupPlan;
  artifactRoot: string;
  orphans: readonly OrphanBlobEntry[];
}

interface DerivativeCleanupOutcome {
  plannedDerivativeCleanupIds: string[];
  cleanedDerivativeIds: string[];
}

interface OrphanScanSpec {
  artifactRoot: string;
  knownIds: ReadonlySet<string>;
}

interface KindOrphanScanSpec extends OrphanScanSpec {
  kind: ArtifactKind;
}

interface QuarantineOrphansSpec {
  dataRoot: string;
  quarantineDir: string;
  orphans: readonly OrphanBlobEntry[];
}

interface SingleOrphanQuarantineSpec {
  canonicalQuarantine: string;
  orphan: OrphanBlobEntry;
  createdKinds: Set<ArtifactKind>;
}

interface EligibleDerivativeSelectionSpec {
  artifacts: readonly NativeArtifactMetadata[];
  jobStates: ReadonlyMap<string, NativeJobState>;
}

/**
 * Audits artifacts-v1 strictly offline under the exclusive application data-root lease.
 * Performs no filesystem writes.
 */
export async function auditApplicationArtifacts(dataRoot: string): Promise<ArtifactAuditResult> {
  const source = await requirePrivateDirectory({ targetPath: dataRoot, label: 'application data root' });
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
export async function cleanupApplicationArtifacts(
  dataRoot: string,
  options: ArtifactCleanupOptions = {},
): Promise<ArtifactCleanupResult> {
  const plan = await resolveCleanupPlan(dataRoot, options);
  const lease = await acquireLocalDataLease(plan.dataRoot);
  try {
    return await executeCleanupPlan(plan);
  } finally {
    await lease.release();
  }
}

async function resolveCleanupPlan(dataRoot: string, options: ArtifactCleanupOptions): Promise<ResolvedCleanupPlan> {
  const confirmQuarantineOrphans = options.confirmQuarantineOrphans === true;
  const confirmCleanupDerivatives = options.confirmCleanupDerivatives === true;
  const source = await requirePrivateDirectory({ targetPath: dataRoot, label: 'application data root' });
  const quarantineDir = await resolveValidatedQuarantineDir({
    dataRoot: source,
    quarantineDir: options.quarantineDir,
    required: confirmQuarantineOrphans,
  });
  return {
    dataRoot: source,
    confirmQuarantineOrphans,
    confirmCleanupDerivatives,
    dryRun: !confirmQuarantineOrphans && !confirmCleanupDerivatives,
    quarantineDir,
  };
}

async function resolveValidatedQuarantineDir(spec: QuarantineDirValidationSpec): Promise<string | null> {
  if (spec.required && !spec.quarantineDir) {
    throw new Error('Quarantine directory (--quarantine-dir) is required with --confirm-quarantine-orphans');
  }
  if (spec.quarantineDir === undefined) return null;

  const targetInput = requireAbsolute({ targetPath: spec.quarantineDir, label: 'quarantine directory' });
  const targetParent = await requireDirectory({ targetPath: dirname(targetInput), label: 'quarantine parent' });
  const target = join(targetParent, basename(targetInput));
  if (pathsOverlap({ first: spec.dataRoot, second: target })) {
    throw new Error('Quarantine directory must be outside the data root');
  }
  if (await pathExists(target)) {
    throw new Error('Quarantine directory already exists');
  }
  return target;
}

async function executeCleanupPlan(plan: ResolvedCleanupPlan): Promise<ArtifactCleanupResult> {
  const artifactRoot = await requireInitializedArtifactStoreRoot(plan.dataRoot);
  const initialStore = new LocalArtifactStore(artifactRoot);
  await initialStore.load();
  const initialArtifacts = await initialStore.list();
  const knownIds = new Set(initialArtifacts.map((item) => item.artifactId));
  const orphans = await findOrphanBlobs({ artifactRoot, knownIds });

  if (plan.dryRun) {
    return await buildDryRunCleanupResult({ plan, initialStore, initialArtifacts, orphans });
  }
  return await runConfirmedCleanup({ plan, artifactRoot, orphans });
}

async function buildDryRunCleanupResult(context: DryRunCleanupContext): Promise<ArtifactCleanupResult> {
  const jobStates = await readNativeJobStatesReadOnly(join(context.plan.dataRoot, 'native-jobs-v1'));
  const plannedDerivativeCleanupIds = selectEligibleDerivativeIds({
    artifacts: context.initialArtifacts,
    jobStates,
  });
  const audit = await context.initialStore.audit();
  return {
    mode: 'dry-run',
    dryRun: true,
    dataRoot: context.plan.dataRoot,
    quarantineDir: context.plan.quarantineDir,
    plannedOrphanQuarantineIds: context.orphans.map((entry) => entry.artifactId),
    plannedDerivativeCleanupIds,
    quarantinedOrphanIds: [],
    cleanedDerivativeIds: [],
    audit,
  };
}

async function runConfirmedCleanup(context: ConfirmedCleanupContext): Promise<ArtifactCleanupResult> {
  const { plan, artifactRoot, orphans } = context;
  const quarantinedOrphanIds = plan.confirmQuarantineOrphans && plan.quarantineDir
    ? await quarantineOrphanBlobs({ dataRoot: plan.dataRoot, quarantineDir: plan.quarantineDir, orphans })
    : [];
  const derivativeOutcome = plan.confirmCleanupDerivatives
    ? await cleanupEligibleDerivativesForRoot({ dataRoot: plan.dataRoot, artifactRoot })
    : { plannedDerivativeCleanupIds: [], cleanedDerivativeIds: [] };

  const finalStore = new LocalArtifactStore(artifactRoot);
  await finalStore.load();
  const audit = await finalStore.audit();
  const plannedOrphanIds = plan.confirmQuarantineOrphans
    ? orphans.map((entry) => entry.artifactId)
    : [];

  return {
    mode: 'execute',
    dryRun: false,
    dataRoot: plan.dataRoot,
    quarantineDir: plan.quarantineDir,
    plannedOrphanQuarantineIds: plannedOrphanIds,
    plannedDerivativeCleanupIds: derivativeOutcome.plannedDerivativeCleanupIds,
    quarantinedOrphanIds: quarantinedOrphanIds.sort(),
    cleanedDerivativeIds: derivativeOutcome.cleanedDerivativeIds,
    audit,
  };
}

async function cleanupEligibleDerivativesForRoot(
  context: { dataRoot: string; artifactRoot: string },
): Promise<DerivativeCleanupOutcome> {
  const jobRoot = await requirePrivateDirectory({
    targetPath: join(context.dataRoot, 'native-jobs-v1'),
    label: 'native-jobs-v1 store',
  });
  const jobStore = new NativeJobStore(jobRoot);
  await jobStore.load();
  await jobStore.recover();
  const jobs = await jobStore.list();
  const recoveredStates = new Map<string, NativeJobState>(jobs.map((job) => [job.jobId, job.state]));
  const artifactStore = new LocalArtifactStore(context.artifactRoot, {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
  });
  await artifactStore.load();
  const plannedDerivativeCleanupIds = selectEligibleDerivativeIds({
    artifacts: await artifactStore.list(),
    jobStates: recoveredStates,
  });
  const removed = await artifactStore.cleanupEligibleDerivatives();
  return {
    plannedDerivativeCleanupIds,
    cleanedDerivativeIds: removed.sort(),
  };
}

async function requireInitializedArtifactStoreRoot(dataRoot: string): Promise<string> {
  const artifactRoot = await requirePrivateDirectory({
    targetPath: join(dataRoot, 'artifacts-v1'),
    label: 'artifacts-v1 store',
  });
  const manifestPath = join(artifactRoot, 'artifact-manifest-v1.json');
  const manifestStat = await lstat(manifestPath);
  if (!isPrivateRegularFileStat(manifestStat)) {
    throw new Error('Artifact manifest is missing or unsafe');
  }
  await requirePrivateDirectory({
    targetPath: join(artifactRoot, 'objects'),
    label: 'artifacts-v1 objects directory',
  });
  for (const kind of ARTIFACT_KINDS) {
    await requirePrivateDirectory({
      targetPath: join(artifactRoot, 'objects', kind),
      label: `artifacts-v1 objects/${kind} directory`,
    });
  }
  return artifactRoot;
}

async function findOrphanBlobsForKind(spec: KindOrphanScanSpec): Promise<OrphanBlobEntry[]> {
  const dir = join(spec.artifactRoot, 'objects', spec.kind);
  const entries = await readdir(dir);
  const found: OrphanBlobEntry[] = [];
  for (const name of entries) {
    const match = ARTIFACT_BLOB_NAME.exec(name);
    if (!match) continue;
    const artifactId = match[1]!;
    if (spec.knownIds.has(artifactId)) continue;
    found.push({ artifactId, kind: spec.kind, sourcePath: join(dir, name) });
  }
  return found;
}

async function findOrphanBlobs(spec: OrphanScanSpec): Promise<OrphanBlobEntry[]> {
  const found: OrphanBlobEntry[] = [];
  for (const kind of ARTIFACT_KINDS) {
    const kindOrphans = await findOrphanBlobsForKind({ ...spec, kind });
    found.push(...kindOrphans);
  }
  return found.sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.kind.localeCompare(b.kind));
}

async function assertOrphanBlobSafe(orphan: OrphanBlobEntry): Promise<void> {
  const stat = await lstat(orphan.sourcePath);
  if (!isPrivateRegularFileStat(stat) || stat.size > DEFAULT_MAX_BYTES) {
    throw new Error(`Unsafe orphan artifact file: ${orphan.artifactId}`);
  }
}

async function initializeQuarantineDirectory(spec: { dataRoot: string; quarantineDir: string }): Promise<string> {
  await mkdir(spec.quarantineDir, { mode: 0o700 });
  await chmod(spec.quarantineDir, 0o700);
  const canonicalQuarantine = await realpath(spec.quarantineDir);
  if (pathsOverlap({ first: spec.dataRoot, second: canonicalQuarantine })) {
    throw new Error('Unsafe quarantine directory');
  }
  return canonicalQuarantine;
}

async function ensureQuarantineKindDir(spec: {
  canonicalQuarantine: string;
  kind: ArtifactKind;
  createdKinds: Set<ArtifactKind>;
}): Promise<string> {
  const kindDir = join(spec.canonicalQuarantine, spec.kind);
  if (spec.createdKinds.has(spec.kind)) return kindDir;
  await mkdir(kindDir, { mode: 0o700 });
  await chmod(kindDir, 0o700);
  spec.createdKinds.add(spec.kind);
  return kindDir;
}

function isUnlinkTargetUnchanged(current: Stats, identity: FileIdentity): boolean {
  if (!current.isFile()) return false;
  if (current.isSymbolicLink()) return false;
  if (current.nlink !== 1) return false;
  return matchesFileIdentity(current, identity);
}

async function verifyOrphanIdentityBeforeUnlink(spec: {
  orphan: OrphanBlobEntry;
  identity: FileIdentity;
}): Promise<void> {
  const current = await lstat(spec.orphan.sourcePath);
  if (!isUnlinkTargetUnchanged(current, spec.identity)) {
    throw new Error(`Orphan artifact changed during quarantine: ${spec.orphan.artifactId}`);
  }
}

async function quarantineSingleOrphanBlob(spec: SingleOrphanQuarantineSpec): Promise<string> {
  const { orphan, canonicalQuarantine, createdKinds } = spec;
  const { bytes, identity } = await readPrivateFileWithIdentity({
    targetPath: orphan.sourcePath,
    maxBytes: DEFAULT_MAX_BYTES,
    label: `orphan artifact ${orphan.artifactId}`,
  });
  const kindDir = await ensureQuarantineKindDir({ canonicalQuarantine, kind: orphan.kind, createdKinds });
  const destinationPath = join(kindDir, `${orphan.artifactId}.blob`);
  await writePrivateFile({ filePath: destinationPath, bytes });
  await syncDirectory(kindDir);
  await syncDirectory(canonicalQuarantine);
  await verifyOrphanIdentityBeforeUnlink({ orphan, identity });
  await unlink(orphan.sourcePath);
  return dirname(orphan.sourcePath);
}

async function quarantineOrphanBlobs(spec: QuarantineOrphansSpec): Promise<string[]> {
  if (spec.orphans.length === 0) return [];
  for (const orphan of spec.orphans) {
    await assertOrphanBlobSafe(orphan);
  }
  const canonicalQuarantine = await initializeQuarantineDirectory({
    dataRoot: spec.dataRoot,
    quarantineDir: spec.quarantineDir,
  });

  const moved: string[] = [];
  const createdKinds = new Set<ArtifactKind>();
  const touchedSourceDirs = new Set<string>();
  for (const orphan of spec.orphans) {
    const sourceDir = await quarantineSingleOrphanBlob({ canonicalQuarantine, orphan, createdKinds });
    touchedSourceDirs.add(sourceDir);
    moved.push(orphan.artifactId);
  }
  for (const dir of touchedSourceDirs) {
    await syncDirectory(dir);
  }
  return moved;
}

function parseJobJournalLine(line: string): { jobId: string; state: NativeJobState } | null {
  const parsed = JSON.parse(line) as { job?: { jobId?: unknown; state?: unknown } };
  const jobId = parsed?.job?.jobId;
  const state = parsed?.job?.state;
  if (typeof jobId !== 'string') return null;
  if (typeof state !== 'string') return null;
  return { jobId, state: state as NativeJobState };
}

function collectParsedJournalStates(lines: readonly string[]): Map<string, NativeJobState> {
  const states = new Map<string, NativeJobState>();
  for (const line of lines) {
    if (!line) continue;
    const entry = parseJobJournalLine(line);
    if (entry) states.set(entry.jobId, entry.state);
  }
  return states;
}

function parseCompleteJobJournalLines(completeText: string): Map<string, NativeJobState> {
  try {
    return collectParsedJournalStates(completeText.split('\n'));
  } catch {
    // Fail closed in dry-run: an unreadable journal never authorizes derivative cleanup.
    return new Map();
  }
}

async function readNativeJobStatesReadOnly(jobRoot: string): Promise<Map<string, NativeJobState>> {
  if (!(await pathExists(jobRoot))) return new Map();
  const canonicalRoot = await requirePrivateDirectory({ targetPath: jobRoot, label: 'native-jobs-v1 store' });
  const journalPath = join(canonicalRoot, 'jobs.journal');
  if (!(await pathExists(journalPath))) return new Map();
  const bytes = await readPrivateFile({
    targetPath: journalPath,
    maxBytes: DEFAULT_MAX_BYTES,
    label: 'native job journal',
  });
  const completeLength = bytes.lastIndexOf(0x0a) + 1;
  if (completeLength <= 0) return new Map();
  const completeText = bytes.subarray(0, completeLength).toString('utf8');
  return parseCompleteJobJournalLines(completeText);
}

function isTerminalJobState(state: NativeJobState | undefined): boolean {
  return state === 'succeeded' || state === 'failed';
}

function isCleanupEligibleDerivative(
  item: NativeArtifactMetadata,
  jobStates: ReadonlyMap<string, NativeJobState>,
): boolean {
  if (item.kind !== 'derivative') return false;
  if (!item.cleanupEligible) return false;
  if (!item.jobId) return false;
  return isTerminalJobState(jobStates.get(item.jobId));
}

function selectEligibleDerivativeIds(spec: EligibleDerivativeSelectionSpec): string[] {
  return spec.artifacts
    .filter((item) => isCleanupEligibleDerivative(item, spec.jobStates))
    .map((item) => item.artifactId)
    .sort();
}
