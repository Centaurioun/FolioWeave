import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
} from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('source downloads block rejected files and apply safe browser headers and inline policy', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-file-download-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Download security', publicationTitle: 'Synthetic' });
  const pdf = await repository.ingestBuffer(
    project.projectId,
    '../../Issue ' + String.fromCharCode(13, 10) + 'X "proof".pdf',
    buildSampleSourceProofPdfBuffer(),
    false,
  );
  const docx = await repository.ingestBuffer(
    project.projectId,
    'article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  const masqueradingImage = await repository.ingestBuffer(
    project.projectId,
    'not-really-an-image.png',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    false,
  );
  await assert.rejects(repository.ingestBuffer(
    project.projectId,
    'broken.docx',
    Buffer.from('synthetic docx bytes are not a valid package'),
    false,
  ));
  assert.ok(pdf.file);
  assert.equal(pdf.file.status, 'parsed');
  assert.equal(docx.file.status, 'parsed');

  const rejectedFile = repository.getWorkspaceSnapshot(project.projectId)!.files.find(
    (file) => file.originalName === 'broken.docx',
  );
  assert.ok(rejectedFile);
  assert.equal(rejectedFile.status, 'rejected');

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime'),
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) =>
    target.server.close((error) => error ? reject(error) : resolve())));
  const sameOriginHeaders = { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin' };
  const localFetch = (url: string, init: RequestInit = {}) => fetch(url, {
    ...init,
    headers: { ...sameOriginHeaders, ...(init.headers as Record<string, string> | undefined) },
  });

  const crossOriginDownload = await fetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`, {
    headers: { Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossOriginDownload.status, 403, 'same-origin loopback middleware blocks a cross-origin download request');

  const missingOriginDownload = await fetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(missingOriginDownload.status, 403, 'download rejects requests without same-origin loopback context');

  const inlinePdf = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download?inline=1`);
  assert.equal(inlinePdf.status, 200);
  assert.match(inlinePdf.headers.get('content-disposition') ?? '', /^inline; filename="[a-zA-Z0-9._-]+"$/);
  assert.equal(inlinePdf.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(inlinePdf.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  const blockedRejected = await localFetch(
    `${target.baseUrl}/api/files/${rejectedFile.fileId}/download?inline=1`,
  );
  assert.equal(blockedRejected.status, 403);

  const attachment = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(attachment.status, 200);
  assert.match(attachment.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/);

  const inlineDocx = await localFetch(`${target.baseUrl}/api/files/${docx.file.fileId}/download?inline=1`);
  assert.equal(inlineDocx.status, 200);
  assert.match(inlineDocx.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/);

  assert.equal(masqueradingImage.file.status, 'parsed', 'current ingest labels image files from extension without decoding');
  const inlineMasqueradingImage = await localFetch(`${target.baseUrl}/api/files/${masqueradingImage.file.fileId}/download?inline=1`);
  assert.equal(inlineMasqueradingImage.status, 200);
  assert.match(inlineMasqueradingImage.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/, 'unvalidated SVG bytes must not enter an inline image path');

  const pdfRecord = repository.getFile(pdf.file.fileId)!;
  const originalMimeType = pdfRecord.mimeType;
  pdfRecord.mimeType = 'text/html';
  const inconsistentLegacyPdf = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download?inline=1`);
  assert.equal(inconsistentLegacyPdf.status, 200);
  assert.match(inconsistentLegacyPdf.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/, 'inconsistent stored MIME metadata must not enter the inline path');
  pdfRecord.mimeType = originalMimeType;
});
