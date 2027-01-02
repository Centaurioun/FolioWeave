import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import { fingerprint } from '../agent-proposal-store.ts';
import { fencedLinkNewFile } from '../fenced-persistence.ts';
import { assertWriterFencePolicy, type WriterFencePolicy } from '../writer-authority.ts';
import { includePackageAsset, isValidLinkMtimeMs, readBounded, sha256Hex, verifyArtifactDigestAndSize } from './delivery-files.ts';
import type { NativeStageRecord } from './neon106/native-run-stages.ts';
import { restoreDelivery, type PackageEntry } from './restore-delivery.ts';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const artifact = z.object({
  name: z.string().max(128),
  sha256: hash,
  sizeBytes: z.number().int().positive().max(128 * 1024 * 1024),
}).strict();
const linkEntry = artifact.extend({ mtimeMs: z.number().int().refine(isValidLinkMtimeMs) });
const plannedLink = ({ name, sha256 }: { name: string; sha256: string }) =>
  name === `Links/fw-fixed-${sha256}.pdf` ||
  ['png','jpg','tif','psd','ai','eps'].some(ext=>name===`Links/fw-${sha256}.${ext}`);
const expectedLink = linkEntry.refine(plannedLink);
export type NativeDraftLink = z.infer<typeof expectedLink>;

const draftClaims = {
  packageScope: 'native-stage-draft',
  validationStatus: 'inventory-verified',
  coverage: 'planned-links-only',
  fontsIncluded: false,
  publicationApproved: false,
  printReady: false,
  relocationVerified: false,
  projectRestoreCompleted: false,
  requiresNativeReopen: true,
  requiresEditorialApproval: true,
} as const;

const draftStage = z.enum(['native_proof_render', 'three_way_revision']);
type ProofPair = {
  runRef: string;
  stage: z.infer<typeof draftStage>;
  indd: { name: string };
  pdf: { name: string };
};

function matchesProofPair({ runRef, stage, indd, pdf }: ProofPair) {
  const prefix = `proof-${runRef.slice(0, 12)}-`;
  const id = pdf.name.slice(prefix.length, -4);
  if (!z.uuidv4().safeParse(id).success || pdf.name !== prefix + id + '.pdf') return false;
  const kind = stage === 'three_way_revision' ? 'revised' : 'derivative';
  return indd.name === `${kind}-${runRef.slice(0, 12)}-${id}.indd`;
}

// Only the draft's own proof pair and content-addressed planned assets can be extracted.
// No legacy publishing-engine receipt, host qualification or article measurements are inferred.
const legacyDraftManifest = z.object({
  schemaVersion: z.literal('1.0.0'),
  packageScope: z.literal(draftClaims.packageScope),
  validationStatus: z.literal(draftClaims.validationStatus),
  coverage: z.literal(draftClaims.coverage),
  fontsIncluded: z.literal(false),
  publicationApproved: z.literal(false),
  printReady: z.literal(false),
  relocationVerified: z.literal(false),
  projectRestoreCompleted: z.literal(false),
  requiresNativeReopen: z.literal(true),
  requiresEditorialApproval: z.literal(true),
  runRef: hash,
  stage: draftStage,
  proofDigest: hash,
  draftLinksSha256: hash,
  pageCount: z.number().int().positive().max(500),
  indd: artifact,
  pdf: artifact,
  linkInventory: z.array(expectedLink).max(4997),
}).strict();

// The ledger's v1 fingerprint uses plan order for placements and first-use order
// for unique files. The ZIP inventory itself is sorted independently by filename.
function matchesPlacementInventory(data: {
  linkInventory: NativeDraftLink[]; placementNames: string[]; draftLinksSha256: string;
}) {
  const inventory = new Map(data.linkInventory.map(link => [link.name, link]));
  const firstUse = new Map<string, NativeDraftLink>();
  const placements = [];
  for (const name of data.placementNames) {
    const link = inventory.get(name);
    if (!link) return false;
    const { sha256, sizeBytes, mtimeMs } = link;
    placements.push({ name, sha256, sizeBytes });
    firstUse.set(name, { name, sha256, sizeBytes, mtimeMs });
  }
  if (firstUse.size !== data.linkInventory.length) return false;
  return fingerprint(['native-draft-links-v1', placements, [...firstUse.values()]]) === data.draftLinksSha256;
}

const currentDraftManifest = legacyDraftManifest.extend({
  schemaVersion: z.literal('1.1.0'),
  placementNames: z.array(z.string().min(1).max(128)).max(5497),
}).refine(matchesProofPair).refine(matchesPlacementInventory, 'NATIVE_DRAFT_LINK_CHANGED');

// Legacy drafts can still be extracted but lack recoverable placement evidence.
export const NativeDraftManifestSchema = z.discriminatedUnion('schemaVersion', [
  legacyDraftManifest.refine(matchesProofPair), currentDraftManifest,
]);

function hasOrderedPages({ pageCount, proofPages }: NativeStageRecord) {
  if (!pageCount || proofPages?.length !== pageCount) return false;
  return proofPages.every((page, index) => page.pageNumber === index + 1);
}

function hasRevisionEvidence(proof: NativeStageRecord) {
  const { threeWayRevision, oversetAfter, tocConvergence } = proof;
  if (!threeWayRevision?.applicable || threeWayRevision.conflicts || !threeWayRevision.remeasuredOverset ||
      oversetAfter !== false) return false;
  return tocConvergence?.converged && threeWayRevision.revisedInddSha256 === proof.derivativeInddSha256;
}

// Project the required fields from the stage record. Only revisions also need
// convergence and a matching revised document fingerprint.
const proofEvidence = z.object({
  stage: draftStage,
  status: z.literal('completed'),
  reopenVerified: z.literal(true),
  draftLinksSha256: z.string().min(1),
  derivativeInddPath: z.string().min(1),
  derivativeInddSha256: z.string().min(1),
  pdfProofPath: z.string().min(1),
  pdfProofSha256: z.string().min(1),
});

function requireProofEvidence(proof: NativeStageRecord) {
  const result = proofEvidence.safeParse(proof);
  if (!result.success || !hasOrderedPages(proof)) throw new Error('NATIVE_DRAFT_PROOF_INCOMPLETE');
  if (result.data.stage === 'three_way_revision' && !hasRevisionEvidence(proof)) {
    throw new Error('NATIVE_DRAFT_PROOF_INCOMPLETE');
  }
  return result.data;
}

function scopedFileName(dir: string, path: string) {
  const name = basename(path);
  if (join(dir, name) !== path) throw new Error('NATIVE_DRAFT_PROOF_SCOPE_CHANGED');
  return name;
}

function proofEntries(dir: string, runRef: string, proof: NativeStageRecord) {
  const evidence = requireProofEvidence(proof);
  const indd = { name: scopedFileName(dir, evidence.derivativeInddPath) };
  const pdf = { name: scopedFileName(dir, evidence.pdfProofPath) };
  if (!matchesProofPair({ runRef, stage: evidence.stage, indd, pdf })) {
    throw new Error('NATIVE_DRAFT_PROOF_SCOPE_CHANGED');
  }
  return [
    { ...indd, sha256: hash.parse(evidence.derivativeInddSha256) },
    { ...pdf, sha256: hash.parse(evidence.pdfProofSha256) },
  ];
}

function sameLinkMetadata(a: NativeDraftLink, b: NativeDraftLink) {
  return a.sizeBytes === b.sizeBytes && a.mtimeMs === b.mtimeMs;
}

function uniqueLinks(links: readonly NativeDraftLink[]) {
  const byName = new Map<string, NativeDraftLink>();
  for (const item of z.array(expectedLink).max(5497).parse(links)) {
    const previous = byName.get(item.name);
    if (previous && !sameLinkMetadata(previous, item)) {
      throw new Error('CONFLICTING_SHARED_ASSET');
    }
    byName.set(item.name, item);
  }
  if (byName.size > 4997) throw new Error('NATIVE_DRAFT_LINK_LIMIT');
  return [...byName.keys()].sort().map(name => byName.get(name)!);
}

async function assertPrivateDirectory(dir: string) {
  const stat = await lstat(dir);
  const privateToOwner = stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  if (!stat.isDirectory() || !privateToOwner) throw new Error('NATIVE_DRAFT_DIRECTORY_UNSAFE');
  if (await realpath(dir) !== dir) throw new Error('NATIVE_DRAFT_DIRECTORY_UNSAFE');
}

async function verifyLinkDirectory(dir: string, links: readonly NativeDraftLink[]) {
  const folder = join(dir, 'Links');
  try {
    await assertPrivateDirectory(folder);
  } catch (error) {
    if (!links.length && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const files = (await readdir(folder)).sort();
  if (files.length !== links.length || files.some((file, i) => 'Links/' + file !== links[i].name)) {
    throw new Error('NATIVE_DRAFT_LINK_SCOPE_CHANGED');
  }
}

async function publishArchive(input: {
  dir: string;
  bytes: Buffer;
  sha256: string;
  fencePolicy: WriterFencePolicy;
  onBeforeLink?: () => void | Promise<void>;
}) {
  const { dir, bytes, sha256, fencePolicy, onBeforeLink } = input;
  const archivePath = join(dir, `draft-${sha256}.zip`);
  await fencedLinkNewFile({
    targetPath: archivePath,
    tempPath: join(dir, '.' + randomUUID()),
    content: bytes,
    directoryPath: dir,
    fencePolicy,
    mode: 0o600,
    ignoreEexist: true,
    onBeforeLink,
  });
  if (((await lstat(archivePath)).mode & 0o077) !== 0) throw new Error('NATIVE_DRAFT_ARCHIVE_UNSAFE');
  const stored = await readBounded({ path: archivePath, limit: bytes.length });
  verifyArtifactDigestAndSize({ bytes: stored, sha256, size: bytes.length });
  return archivePath;
}

export async function writeNativeDraftDelivery(input: {
  root: string;
  runRef: string;
  proof: NativeStageRecord;
  links: readonly NativeDraftLink[];
  placementNames: readonly string[];
  fencePolicy: WriterFencePolicy;
  onBeforeLink?: () => void | Promise<void>;
}) {
  assertWriterFencePolicy(input.fencePolicy);
  const runRef = hash.parse(input.runRef);
  const dir = join(await realpath(input.root), '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  await assertPrivateDirectory(dir);
  const pair = proofEntries(dir, runRef, input.proof);
  const links = uniqueLinks(input.links);
  await verifyLinkDirectory(dir, links);

  const zip = new JSZip();
  const expected: PackageEntry[] = [];
  const defaultDate = new Date('2000-01-01T00:00:00Z');
  const shared = {
    dir, zip, expected, defaultDate, included: new Map<string, number | undefined>(),
    remaining: { bytes: 384 * 1024 * 1024 },
  };
  for (const entry of pair) await includePackageAsset({ ...shared, entry });
  for (const item of links) {
    await includePackageAsset({ ...shared, entry: { ...item, size: item.sizeBytes } });
  }
  const [indd, pdf, ...linkInventory] = expected;
  const manifest = Buffer.from(JSON.stringify(currentDraftManifest.parse({
    schemaVersion: '1.1.0', ...draftClaims, runRef, stage: input.proof.stage, placementNames: input.placementNames,
    proofDigest: input.proof.digest, draftLinksSha256: input.proof.draftLinksSha256, pageCount: input.proof.pageCount,
    indd: { ...pair[0], sizeBytes: indd.sizeBytes }, pdf: { ...pair[1], sizeBytes: pdf.sizeBytes }, linkInventory,
  })));
  zip.file('manifest.json', manifest, { date: defaultDate, compression: 'STORE' });
  const manifestSha256 = sha256Hex(manifest);
  expected.push({ name: 'manifest.json', sizeBytes: manifest.length, sha256: manifestSha256 });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const { root, verifiedEntries, datedLinks } = await restoreDelivery(bytes, expected);
  await rm(root, { recursive: true, force: true });
  await assertPrivateDirectory(dir);
  await verifyLinkDirectory(dir, links);
  const sha256 = sha256Hex(bytes);
  const path = await publishArchive({
    dir, bytes, sha256, fencePolicy: input.fencePolicy, onBeforeLink: input.onBeforeLink,
  });
  return {
    path, sha256, manifestSha256, sizeBytes: bytes.length, verifiedEntries, datedLinks,
    placementCount: input.placementNames.length, placementInventoryVerified: true, ...draftClaims,
  };
}
