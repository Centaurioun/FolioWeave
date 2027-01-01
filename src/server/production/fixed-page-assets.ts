import { createHash } from 'node:crypto';
import { mkdir, realpath, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { inspectExportedPdfFile } from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import { resolveFinalFixedPages, validFixedPageReservations, type FixedPageSelection } from './pages.ts';

export function fixedPageName(sha256: string) {
  return 'fw-fixed-' + sha256 + '.pdf';
}

export function resolveFixedPageAssets(repo: ProjectRepository, projectId: string, selection: FixedPageSelection) {
  if (!validFixedPageReservations(selection)) throw new IssueError('FIXED_PAGE_RESERVATION_INVALID');
  const assets = (selection.fixedPageAssets ?? []).map(row => {
    const file = repo.getFile(row.fileId);
    const bytes = repo.getFileBuffer(row.fileId);
    if (file?.projectId !== projectId || file.kind !== 'pdf' || file.sha256 !== row.sourceSha256 ||
        !bytes || bytes.length !== file.sizeBytes ||
        createHash('sha256').update(bytes).digest('hex') !== row.sourceSha256) {
      throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
    }
    return { row: { ...row }, bytes };
  });
  return {
    assets,
    reservedPages: [...selection.reservedPages],
    fixedStarts: selection.fixedStarts?.map(start => ({ ...start })),
  };
}

async function writeNewPage(target: string, bytes: Buffer) {
  const handle = await open(target, 'wx', 0o400).catch(error => {
    if (error.code === 'EEXIST') return null;
    throw error;
  });
  if (!handle) return;
  try {
    await handle.writeFile(bytes);
    // Match portable ZIP precision before InDesign records the link.
    const stamp = new Date(Math.floor(Date.now() / 2000) * 2000);
    await handle.utimes(stamp, stamp);
  } finally { await handle.close(); }
}

export async function stageFixedPageAssets(
  runDir: string, selection: ReturnType<typeof resolveFixedPageAssets>, mode: 'stage' | 'verify' = 'stage',
) {
  const folder = path.join(runDir, 'Links');
  if (mode === 'stage') await mkdir(folder, { mode: 0o700, recursive: true });
  if (await realpath(folder) !== folder) throw new IssueError('FIXED_PAGE_LINK_DIRECTORY_UNSAFE');
  const verified = new Set<string>();
  for (const { row, bytes } of selection.assets) {
    const name = fixedPageName(row.sourceSha256);
    if (verified.has(name)) continue;
    const target = path.join(folder, name);
    if (mode === 'stage') await writeNewPage(target, bytes);
    const file = await verifyAndHashRegularFile(target);
    if (file.canonicalPath !== target || file.sha256 !== row.sourceSha256) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
    if ((await inspectExportedPdfFile(target)).pageCount !== 1) throw new IssueError('FIXED_PAGE_PDF_MUST_BE_SINGLE_PAGE');
    verified.add(name);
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

async function verifyFixedPageLinks(folder: string, rows: readonly { sourceSha256: string }[]) {
  for (const sha256 of new Set(rows.map(row => row.sourceSha256))) {
    const target = path.join(folder, fixedPageName(sha256));
    const file = await verifyAndHashRegularFile(target);
    if (file.canonicalPath !== target || file.sha256 !== sha256) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  }
}

export async function applyOrVerifyFixedPageAssets(input: {
  runDir: string;
  staged: Awaited<ReturnType<typeof stageFixedPageAssets>>;
  target: { id: string | number; filePath: string | null };
  physicalPages: number;
  apply: boolean;
  runner: AppleEventScriptRunner;
}) {
  if (input.staged.folder !== path.join(input.runDir, 'Links') || !input.staged.fixedPageAssets.length) {
    throw new IssueError('FIXED_PAGE_SCOPE_INVALID');
  }
  if (!input.apply && (!input.target.filePath || path.dirname(input.target.filePath) !== input.runDir ||
      path.extname(input.target.filePath).toLowerCase() !== '.indd')) {
    throw new IssueError('FIXED_PAGE_REOPEN_TARGET_INVALID');
  }
  let resolved: ReturnType<typeof resolveFinalFixedPages>;
  try {
    resolved = resolveFinalFixedPages(input.staged, input.physicalPages);
  } catch (error) {
    throw new IssueError(error instanceof Error ? error.message : 'FIXED_PAGE_RESERVATION_INVALID');
  }
  const { rows } = resolved;
  await verifyFixedPageLinks(input.staged.folder, rows);
  const response = await input.runner({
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
  });
  const receipt = receiptSchema.safeParse(response.parsedResult);
  if (!receipt.success || receipt.data.documentId !== String(input.target.id) ||
      receipt.data.physicalPages !== input.physicalPages ||
      receipt.data.pages.length !== rows.length || receipt.data.sourceSha256s.length !== rows.length ||
      rows.some((row, i) => receipt.data.pages[i] !== row.page || receipt.data.sourceSha256s[i] !== row.sourceSha256)) {
    throw new IssueError('FIXED_PAGE_RECEIPT_MISMATCH');
  }
  await verifyFixedPageLinks(input.staged.folder, rows);
}
