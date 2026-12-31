import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { inspectExportedPdfFile } from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import type { Policy } from './pages.ts';

type Selection = Pick<Policy, 'reservedPages' | 'fixedPageAssets'>;

export function resolveFixedPageAssets(repo: ProjectRepository, projectId: string, selection: Selection) {
  const reserved = new Set(selection.reservedPages);
  const pages = new Set<number>();
  return (selection.fixedPageAssets ?? []).map(row => {
    if (!reserved.has(row.page) || pages.has(row.page)) throw new IssueError('FIXED_PAGE_RESERVATION_INVALID');
    pages.add(row.page);
    const file = repo.getFile(row.fileId);
    const bytes = repo.getFileBuffer(row.fileId);
    if (file?.projectId !== projectId || file.kind !== 'pdf' || file.sha256 !== row.sourceSha256 ||
        !bytes || bytes.length !== file.sizeBytes ||
        createHash('sha256').update(bytes).digest('hex') !== row.sourceSha256) {
      throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
    }
    return { row, bytes };
  });
}

export async function stageFixedPageAssets(runDir: string, assets: ReturnType<typeof resolveFixedPageAssets>) {
  const folder = path.join(runDir, 'Links');
  await mkdir(folder, { mode: 0o700, recursive: true });
  if (await realpath(folder) !== folder) throw new IssueError('FIXED_PAGE_LINK_DIRECTORY_UNSAFE');
  const verified = new Set<string>();
  const rows = [];
  for (const { row, bytes } of assets) {
    const name = 'fw-fixed-' + row.sourceSha256 + '.pdf';
    if (!verified.has(name)) {
      const target = path.join(folder, name);
      try {
        await writeFile(target, bytes, { mode: 0o400, flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const file = await verifyAndHashRegularFile(target);
      if (file.canonicalPath !== target || file.sha256 !== row.sourceSha256) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
      if ((await inspectExportedPdfFile(target)).pageCount !== 1) throw new IssueError('FIXED_PAGE_PDF_MUST_BE_SINGLE_PAGE');
      verified.add(name);
    }
    rows.push({ page: row.page, name, sourceSha256: row.sourceSha256 });
  }
  return { folder, rows };
}

const receiptSchema = z.object({
  ok: z.literal(true),
  operation: z.literal('fixed-page-assets'),
  documentId: z.coerce.string(),
  pages: z.array(z.number().int().positive()),
});

export async function applyOrVerifyFixedPageAssets(input: {
  runDir: string;
  staged: Awaited<ReturnType<typeof stageFixedPageAssets>>;
  target: { id: string | number; filePath: string | null };
  apply: boolean;
  runner: AppleEventScriptRunner;
}) {
  for (const row of input.staged.rows) {
    const target = path.join(input.staged.folder, row.name);
    const file = await verifyAndHashRegularFile(target);
    if (file.canonicalPath !== target || file.sha256 !== row.sourceSha256) throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  }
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
      rows: input.staged.rows,
    },
  });
  const receipt = receiptSchema.parse(response.parsedResult);
  if (receipt.documentId !== String(input.target.id) || receipt.pages.length !== input.staged.rows.length ||
      receipt.pages.some((page, index) => page !== input.staged.rows[index]?.page)) {
    throw new IssueError('FIXED_PAGE_RECEIPT_MISMATCH');
  }
}
