import { lstat, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import type { NativeProofPageImage } from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { ProjectRepository } from '../repository.ts';
import { readBounded, verifyArtifactDigestAndSize } from './delivery-files.ts';
import { measureProofPage } from './native-proof-page-review.ts';
import { IssueError } from './issue.ts';
import {
  currentNativeProof, hasVerifiedNativeLayout, NativeStageRecordSchema, resolveNextNativeStageFromLedger,
  type NativeStageLedger,
} from './neon106/native-run-stages.ts';
import { verifyStageRecordJobScope } from './neon106/native-stage-authority.ts';
import { readNativeRunLedger, resolveNativeRun } from './neon106/native-stage-executor.ts';
import type { RunSelectionData } from './neon106/run-storage.ts';

type ResolvedRun = Awaited<ReturnType<typeof resolveNativeRun>>;
type DraftSelection = { expectedPdfSha256: string; page?: number; measurePage?: boolean };

// The ledger also holds intermediate stages. A readable draft needs a
// reopened derivative and a complete, addressable set of proof artifacts.
const DraftProofSchema = NativeStageRecordSchema.extend({ reopenVerified: z.literal(true) }).required({
  derivativeInddPath: true, derivativeInddSha256: true, workingDocumentPath: true,
  pdfProofPath: true, pdfProofSha256: true, pageCount: true, proofPages: true,
}).refine(proof => proof.workingDocumentPath === proof.derivativeInddPath)
  .refine(proof => proof.proofPages.length === proof.pageCount && proof.proofPages.every(matchesPageIndex));

function matchesSelection(ledger: NativeStageLedger, selection: RunSelectionData, plan: ResolvedRun['plan']) {
  if (ledger.projectId !== selection.projectId || plan.projectId !== selection.projectId) return false;
  return ledger.runRef === selection.runRef && ProposalHash.safeParse(selection.runRef).success;
}

function completedRun(selection: RunSelectionData, resolved: ResolvedRun) {
  const { plan, composition, ledger } = resolved;
  if (!composition || !ledger) throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  if (!matchesSelection(ledger, selection, plan)) throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  const revised = plan.derivedFrom?.purpose === 'manuscript-revision';
  if (resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: revised })) {
    throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  }
  return { composition, ledger, revised };
}

function draftProof({ ledger, revised }: ReturnType<typeof completedRun>) {
  const stage = revised ? 'three_way_revision' : 'native_proof_render';
  const result = DraftProofSchema.safeParse(currentNativeProof(ledger, revised));
  if (!result.success) throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  const proof = result.data;
  if (proof.stage !== stage || !proof.jobId) throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  return { stage, proof } as const;
}

function matchesPageIndex(page: NativeProofPageImage, index: number) {
  return page.pageNumber === index + 1 && page.pngArtifactId === pageName(index + 1);
}

function selectProof(selection: RunSelectionData, resolved: ResolvedRun, options: DraftSelection) {
  const run = completedRun(selection, resolved);
  const { stage, proof } = draftProof(run);
  if (proof.pdfProofSha256 !== options.expectedPdfSha256) throw new IssueError('NATIVE_DRAFT_CHANGED');
  const pageNumber = options.page ?? 1;
  if (!Number.isSafeInteger(pageNumber)) throw new IssueError('NATIVE_DRAFT_PAGE_OUT_OF_RANGE');
  if (pageNumber < 1 || pageNumber > proof.pageCount) throw new IssueError('NATIVE_DRAFT_PAGE_OUT_OF_RANGE');
  return {
    stage, page: proof.proofPages[pageNumber - 1], pageCount: proof.pageCount, composition: run.composition, ledger: run.ledger,
    jobId: proof.jobId,
    pdfPath: proof.pdfProofPath, pdfSha256: proof.pdfProofSha256,
    inddPath: proof.derivativeInddPath, inddSha256: proof.derivativeInddSha256,
  } as const;
}

function pageName(page: number) {
  return 'page-' + String(page).padStart(3, '0');
}

// The host lock ID and the proof attempt UUID are independent. Derive all
// names from a single attempt and compare the full paths before opening them.
function proofPaths(root: string, runRef: string, selected: ReturnType<typeof selectProof>) {
  const { pdfPath, inddPath, stage, page } = selected;
  const runDir = join(root, '.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16));
  const prefix = runRef.slice(0, 12) + '-';
  const uuid = basename(pdfPath, '.pdf').slice(('proof-' + prefix).length);
  if (!z.uuidv4().safeParse(uuid).success) throw new IssueError('NATIVE_DRAFT_CHANGED');
  const attempt = prefix + uuid;
  const pdf = join(runDir, 'proof-' + attempt + '.pdf');
  const indd = join(runDir, (stage === 'three_way_revision' ? 'revised-' : 'derivative-') + attempt + '.indd');
  const pagesDir = join(runDir, 'proof-pages-' + attempt);
  if (pdfPath !== pdf || inddPath !== indd) {
    throw new IssueError('NATIVE_DRAFT_CHANGED');
  }
  return { runDir, pagesDir, indd, pdf, png: join(pagesDir, pageName(page.pageNumber) + '.png') };
}

async function privateDirectory(dir: string) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error('UNSAFE_DRAFT_DIRECTORY');
  if ((info.mode & 0o077) !== 0 || await realpath(dir) !== dir) throw new Error('UNSAFE_DRAFT_DIRECTORY');
  return [info.dev, info.ino];
}

async function fileIdentity(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('UNSAFE_DRAFT_FILE');
  if (await realpath(file) !== file) throw new Error('UNSAFE_DRAFT_FILE');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

function snapshot(paths: ReturnType<typeof proofPaths>) {
  return Promise.all([privateDirectory(paths.runDir), privateDirectory(paths.pagesDir),
    fileIdentity(paths.indd), fileIdentity(paths.pdf), fileIdentity(paths.png)]);
}

function matchesPng(bytes: Buffer, page: NativeProofPageImage) {
  if (bytes.length < 45 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
  if (bytes.readUInt32BE(16) !== page.widthPx || bytes.readUInt32BE(20) !== page.heightPx) return false;
  return bytes.subarray(-8).toString('hex') === '49454e44ae426082';
}

async function verifiedBytes(path: string, sha256: string, page?: NativeProofPageImage) {
  const bytes = await readBounded({ path, limit: (page ? 20 : 256) * 1024 * 1024 });
  verifyArtifactDigestAndSize({ bytes, sha256 });
  if (!bytes.length) throw new Error('INVALID_DRAFT_ARTIFACT');
  if (page && !matchesPng(bytes, page)) throw new Error('INVALID_DRAFT_ARTIFACT');
  return bytes;
}

async function readDraftFiles(paths: ReturnType<typeof proofPaths>, selected: ReturnType<typeof selectProof>,
  inspectLedger?: NativeStageLedger) {
  const { page } = selected;
  const inddSize = (await verifiedBytes(paths.indd, selected.inddSha256)).length;
  const pdf = await verifiedBytes(paths.pdf, selected.pdfSha256);
  const png = await verifiedBytes(paths.png, page.pngSha256, page);
  return {
    indd: { path: paths.indd, sha256: selected.inddSha256, bytes: inddSize },
    pdf: { path: paths.pdf, sha256: selected.pdfSha256, bytes: pdf.length },
    page: { path: paths.png, sha256: page.pngSha256, bytes: png.length, pageNumber: page.pageNumber,
      widthPx: page.widthPx, heightPx: page.heightPx },
    ...(inspectLedger && { pageReview: await measureProofPage(selected, pdf, inspectLedger) }),
  };
}

function draftStatus(selected: ReturnType<typeof selectProof>, ledger: NativeStageLedger,
  review?: Awaited<ReturnType<typeof measureProofPage>>) {
  if (!hasVerifiedNativeLayout(ledger, selected.stage === 'three_way_revision')) return 'inventory-verified';
  if (!review) return 'native-app-verified';
  return review.renderComparison === 'matched' && review.measuredPdfPages === selected.pageCount
    ? 'native-app-verified' : 'inventory-verified';
}

export async function verifyNativeDraft(
  root: string, selection: RunSelectionData, resolved: ResolvedRun, options: DraftSelection,
) {
  const selected = selectProof(selection, resolved, options);
  const { plan } = resolved;
  const { composition, stage, pageCount, ledger } = selected;
  const canonicalRoot = await realpath(root);
  const jobOk = await verifyStageRecordJobScope({
    canonicalRoot,
    runRef: selection.runRef,
    record: { jobId: selected.jobId, stage },
    projectId: selection.projectId,
    plan,
    composition,
  });
  if (!jobOk) throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  const paths = proofPaths(canonicalRoot, selection.runRef, selected);
  try {
    const before = await snapshot(paths);
    const files = await readDraftFiles(paths, selected, options.measurePage ? ledger : undefined);
    const current = await readNativeRunLedger(canonicalRoot, selection, plan, composition);
    if (!isDeepStrictEqual(current, ledger)) throw new IssueError('NATIVE_DRAFT_CHANGED');
    if (!isDeepStrictEqual(await snapshot(paths), before)) throw new IssueError('NATIVE_DRAFT_ARTIFACT_CHANGED');
    return {
      projectId: selection.projectId, runRef: selection.runRef, planId: plan.planId, planVersion: plan.version,
      compositionId: composition.compositionId, stage, pageCount, ...files,
      validationStatus: draftStatus(selected, ledger, files.pageReview),
      visualApprovalRequired: true,
      printReady: false, publicationApproved: false,
    } as const;
  } catch (error) {
    if (error instanceof IssueError) throw error;
    throw new IssueError('NATIVE_DRAFT_ARTIFACT_CHANGED');
  }
}

export async function inspectNativeDraft(
  root: string, repo: ProjectRepository, selection: RunSelectionData, options: DraftSelection,
) {
  const canonicalRoot = await realpath(root);
  // The shared run resolver lazily initializes these stores. Never create
  // them for an inspection request, including a request for an unknown run.
  try {
    await privateDirectory(join(canonicalRoot, 'production-recipes-v1'));
    await privateDirectory(join(canonicalRoot, 'agent-proposals-v1'));
  } catch {
    throw new IssueError('NATIVE_DRAFT_UNAVAILABLE');
  }
  return verifyNativeDraft(canonicalRoot, selection, await resolveNativeRun(canonicalRoot, repo, selection),
    { ...options, measurePage: true });
}
