import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import {
  AtomicStageError,
  ensurePrivateStagingDirectory,
  stageImmutableFile,
} from '../../../packages/native-bridge/src/atomic-stage-file.ts';
import { inspectExportedPdfFile } from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import { resolveFinalFixedPages, validFixedPageReservations, type FixedPageSelection } from './pages.ts';

export function fixedPageName(sha256: string) {
  return 'fw-fixed-' + sha256 + '.pdf';
}

type FixedPageAsset = NonNullable<FixedPageSelection['fixedPageAssets']>[number];

function selectedPdf(repo: ProjectRepository, projectId: string, row: FixedPageAsset) {
  const file = repo.getFile(row.fileId);
  const matches = file?.kind === 'pdf' && file.projectId === projectId && file.sha256 === row.sourceSha256;
  if (!matches) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  return file;
}

function readFixedPageSource(repo: ProjectRepository, projectId: string, row: FixedPageAsset) {
  const file = selectedPdf(repo, projectId, row);
  const bytes = repo.getFileBuffer(row.fileId);
  if (!bytes || bytes.length !== file.sizeBytes) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  if (createHash('sha256').update(bytes).digest('hex') !== row.sourceSha256) {
    throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  }
  return { row: { ...row }, bytes };
}

export function resolveFixedPageAssets(repo: ProjectRepository, projectId: string, selection: FixedPageSelection) {
  if (!validFixedPageReservations(selection)) throw new IssueError('FIXED_PAGE_RESERVATION_INVALID');
  return {
    assets: (selection.fixedPageAssets ?? []).map(row => readFixedPageSource(repo, projectId, row)),
    reservedPages: [...selection.reservedPages],
    fixedStarts: selection.fixedStarts?.map(start => ({ ...start })),
  };
}

interface FixedPageLink {
  readonly target: string;
  readonly sha256: string;
}

function fixedPageLink(folder: string, row: FixedPageAsset): FixedPageLink {
  return { target: path.join(folder, fixedPageName(row.sourceSha256)), sha256: row.sourceSha256 };
}

async function verifyFixedPageLink({ target, sha256 }: FixedPageLink) {
  const file = await verifyAndHashRegularFile(target);
  if (file.canonicalPath !== target || file.sha256 !== sha256) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
}

async function ensureFixedPageLinkFolder(folder: string, mode: 'stage' | 'verify') {
  if (mode === 'verify') {
    if (await realpath(folder) !== folder) throw new IssueError('FIXED_PAGE_LINK_DIRECTORY_UNSAFE');
    return;
  }
  try {
    await ensurePrivateStagingDirectory(folder);
  } catch (error) {
    if (error instanceof AtomicStageError && error.code === 'UNSAFE_STAGING_DIRECTORY') {
      throw new IssueError('FIXED_PAGE_LINK_DIRECTORY_UNSAFE');
    }
    throw error;
  }
}

async function stageOrVerifyFixedPageLink(link: FixedPageLink, bytes: Buffer, mode: 'stage' | 'verify') {
  if (mode === 'verify') {
    await verifyFixedPageLink(link);
    return;
  }
  try {
    await stageImmutableFile({
      targetPath: link.target,
      bytes,
      expectedSha256: link.sha256,
      alignTwoSecondMtime: true,
    });
  } catch (error) {
    if (error instanceof AtomicStageError && error.code === 'STAGED_FILE_MISMATCH') {
      throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
    }
    throw error;
  }
}

export async function stageFixedPageAssets(
  runDir: string, selection: ReturnType<typeof resolveFixedPageAssets>, mode: 'stage' | 'verify' = 'stage',
) {
  const folder = path.join(runDir, 'Links');
  await ensureFixedPageLinkFolder(folder, mode);
  const verified = new Set<string>();
  for (const { row, bytes } of selection.assets) {
    if (verified.has(row.sourceSha256)) continue;
    const link = fixedPageLink(folder, row);
    await stageOrVerifyFixedPageLink(link, bytes, mode);
    if ((await inspectExportedPdfFile(link.target)).pageCount !== 1) throw new IssueError('FIXED_PAGE_PDF_MUST_BE_SINGLE_PAGE');
    verified.add(link.sha256);
  }
  return {
    folder,
    reservedPages: selection.reservedPages,
    fixedStarts: selection.fixedStarts,
    fixedPageAssets: selection.assets.map(({ row }) => row),
  };
}

const receiptSchema = z.object({
  ok: z.literal(true),
  operation: z.literal('fixed-page-assets'),
  documentId: z.union([z.string().min(1), z.number().int().positive()]).transform(String),
  physicalPages: z.number().int().positive(),
  pages: z.array(z.number().int().positive()).min(1).max(500),
  sourceSha256s: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(500),
});

async function verifyFixedPageLinks(links: Iterable<FixedPageLink>) {
  for (const link of links) await verifyFixedPageLink(link);
}

interface FixedPageOperation {
  runDir: string;
  staged: Awaited<ReturnType<typeof stageFixedPageAssets>>;
  target: { id: string | number; filePath: string | null };
  physicalPages: number;
  apply: boolean;
  runner: AppleEventScriptRunner;
}

function validateReopenTarget({ runDir, target }: FixedPageOperation) {
  const { filePath } = target;
  if (!filePath) throw new IssueError('FIXED_PAGE_REOPEN_TARGET_INVALID');
  const localIndd = path.dirname(filePath) === runDir && path.extname(filePath).toLowerCase() === '.indd';
  if (!localIndd) throw new IssueError('FIXED_PAGE_REOPEN_TARGET_INVALID');
}

function resolvePlacementRows(input: FixedPageOperation) {
  if (input.staged.folder !== path.join(input.runDir, 'Links') || !input.staged.fixedPageAssets.length) {
    throw new IssueError('FIXED_PAGE_SCOPE_INVALID');
  }
  if (!input.apply) validateReopenTarget(input);
  try {
    return resolveFinalFixedPages(input.staged, input.physicalPages).rows;
  } catch (error) {
    throw new IssueError(error instanceof Error ? error.message : 'FIXED_PAGE_RESERVATION_INVALID');
  }
}

function verifyPlacementReceipt(result: unknown, input: FixedPageOperation, rows: readonly FixedPageAsset[]) {
  const receipt = receiptSchema.safeParse(result);
  const expected: z.infer<typeof receiptSchema> = {
    ok: true,
    operation: 'fixed-page-assets',
    documentId: String(input.target.id),
    physicalPages: input.physicalPages,
    pages: rows.map(row => row.page),
    sourceSha256s: rows.map(row => row.sourceSha256),
  };
  if (!receipt.success || !isDeepStrictEqual(receipt.data, expected)) {
    throw new IssueError('FIXED_PAGE_RECEIPT_MISMATCH');
  }
}

function placementRequest(input: FixedPageOperation, rows: readonly FixedPageAsset[]) {
  return {
    runDir: input.runDir,
    stepName: input.apply ? 'place-fixed-pages' : 'verify-fixed-pages',
    timeoutMs: 60_000,
    params: {
      operation: 'fixed-page-assets',
      expectedNativeDocumentId: input.target.id,
      expectedPath: input.target.filePath,
      allowUnsaved: input.apply,
      apply: input.apply,
      folder: input.staged.folder,
      expectedPhysicalPages: input.physicalPages,
      rows: rows.map(({ page, sourceSha256 }) => ({ page, sourceSha256, name: fixedPageName(sourceSha256) })),
    },
  };
}

export async function applyOrVerifyFixedPageAssets(input: FixedPageOperation) {
  const rows = resolvePlacementRows(input);
  const links = new Map(rows.map(row => [row.sourceSha256, fixedPageLink(input.staged.folder, row)]));
  await verifyFixedPageLinks(links.values());
  const response = await input.runner(placementRequest(input, rows));
  verifyPlacementReceipt(response.parsedResult, input, rows);
  await verifyFixedPageLinks(links.values());
}
