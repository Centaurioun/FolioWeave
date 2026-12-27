import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { chromium } from 'playwright';
import test from 'node:test';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LOCAL_API_TOKEN_COOKIE, LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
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

  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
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
  const masqueradingSvgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await assert.rejects(repository.ingestBuffer(
    project.projectId,
    'not-really-an-image.png',
    masqueradingSvgBytes,
    false,
  ));
  // Simulate a legacy persisted image record whose bytes do not carry a valid PNG signature
  // so download-time defense-in-depth remains exercised even after ingest-time signature validation.
  const legacyPngSeed = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(Math.max(0, masqueradingSvgBytes.length - 8)),
  ]);
  const masqueradingImage = await repository.ingestBuffer(
    project.projectId,
    'legacy-masquerading-image.png',
    legacyPngSeed,
    false,
  );
  masqueradingSvgBytes.copy(repository.getFileBuffer(masqueradingImage.file.fileId)!);
  const png = await repository.ingestBuffer(
    project.projectId,
    'pixel.png',
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9p8AAAAASUVORK5CYII=', 'base64'),
    false,
  );
  const jpeg = await repository.ingestBuffer(
    project.projectId,
    'pixel.jpg',
    Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAFf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==', 'base64'),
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
    dataRoot,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) =>
    target.server.close((error) => error ? reject(error) : resolve())));
  t.after(() => releaseLeasedTestProjectRepository(repository));
  const localApiToken = app.locals.localApiToken as string;
  const tokenHeader = { [LOCAL_API_TOKEN_HEADER]: localApiToken };
  const sameOriginHeaders = { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin', ...tokenHeader };
  const localFetch = (url: string, init: RequestInit = {}) => fetch(url, {
    ...init,
    headers: { ...sameOriginHeaders, ...(init.headers as Record<string, string> | undefined) },
  });

  const downloadUrl = `${target.baseUrl}/api/files/${pdf.file.fileId}/download`;
  const contextCases: Array<{ name: string; headers: Record<string, string>; expected: number }> = [
    { name: 'matching Origin and Fetch-Site', headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin' }, expected: 200 },
    { name: 'matching Origin without Fetch-Site', headers: { Origin: target.baseUrl }, expected: 200 },
    { name: 'missing Origin with same-origin Fetch-Site', headers: { 'Sec-Fetch-Site': 'same-origin' }, expected: 200 },
    { name: 'foreign Origin and cross-site Fetch-Site', headers: { Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'cross-site' }, expected: 403 },
    { name: 'foreign Origin cannot be overridden by same-origin Fetch-Site', headers: { Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'same-origin' }, expected: 403 },
    { name: 'null Origin cannot be overridden by same-origin Fetch-Site', headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }, expected: 403 },
    { name: 'matching Origin conflicts with cross-site Fetch-Site', headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'cross-site' }, expected: 403 },
    { name: 'missing Origin with cross-site Fetch-Site', headers: { 'Sec-Fetch-Site': 'cross-site' }, expected: 403 },
    { name: 'missing Origin with Fetch-Site none is unsupported', headers: { 'Sec-Fetch-Site': 'none' }, expected: 403 },
    { name: 'missing Origin and Fetch-Site is unsupported', headers: {}, expected: 403 },
    { name: 'foreign Referer conflicts with otherwise valid Origin', headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin', Referer: 'https://attacker.invalid/page' }, expected: 403 },
    { name: 'matching Origin with mismatched Host', headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin', Host: 'attacker.invalid' }, expected: 403 },
  ];
  for (const item of contextCases) {
    if (item.name === 'matching Origin with mismatched Host') {
      const response = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(downloadUrl, { headers: { ...tokenHeader, ...item.headers } }, (incoming) => {
          incoming.resume();
          incoming.once('end', () => resolve(incoming.statusCode ?? 0));
        });
        request.once('error', reject);
        request.end();
      });
      assert.equal(response, item.expected, item.name);
    } else {
      const response = await fetch(downloadUrl, { headers: { ...tokenHeader, ...item.headers } });
      assert.equal(response.status, item.expected, item.name);
    }
  }

  const inlinePdf = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download?inline=1`);
  assert.equal(inlinePdf.status, 200);
  assert.match(inlinePdf.headers.get('content-disposition') ?? '', /^inline; filename="[a-zA-Z0-9._-]+"$/);
  assert.equal(inlinePdf.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(inlinePdf.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(inlinePdf.headers.get('content-type'), 'application/pdf');

  const inlinePng = await localFetch(`${target.baseUrl}/api/files/${png.file.fileId}/download?inline=1`);
  assert.equal(inlinePng.headers.get('content-disposition')?.startsWith('inline;'), true);
  assert.equal(inlinePng.headers.get('content-type'), 'image/png');
  const inlineJpeg = await localFetch(`${target.baseUrl}/api/files/${jpeg.file.fileId}/download?inline=1`);
  assert.equal(inlineJpeg.headers.get('content-disposition')?.startsWith('inline;'), true);
  assert.equal(inlineJpeg.headers.get('content-type'), 'image/jpeg');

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

  assert.equal(masqueradingImage.file.status, 'parsed', 'legacy persisted image record simulates pre-validation data');
  const inlineMasqueradingImage = await localFetch(`${target.baseUrl}/api/files/${masqueradingImage.file.fileId}/download?inline=1`);
  assert.equal(inlineMasqueradingImage.status, 200);
  assert.match(inlineMasqueradingImage.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/, 'unvalidated SVG bytes must not enter an inline image path');
  assert.equal(inlineMasqueradingImage.headers.get('content-type'), 'application/octet-stream');

  const pdfRecord = repository.getFile(pdf.file.fileId)!;
  const originalMimeType = pdfRecord.mimeType;
  pdfRecord.mimeType = 'text/html';
  const inconsistentLegacyPdf = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download?inline=1`);
  assert.equal(inconsistentLegacyPdf.status, 200);
  assert.match(inconsistentLegacyPdf.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]+"$/, 'inconsistent stored MIME metadata must not enter the inline path');
  assert.equal(inconsistentLegacyPdf.headers.get('content-type'), 'application/octet-stream');
  pdfRecord.mimeType = originalMimeType;

  const originalStatus = pdfRecord.status;
  pdfRecord.status = 'unsupported';
  const unsupported = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(unsupported.status, 200, 'unsupported historical records remain downloadable as attachments');
  assert.equal(unsupported.headers.get('content-type'), 'application/octet-stream');
  pdfRecord.status = 'partially-parsed';
  const partial = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(partial.headers.get('content-type'), 'application/pdf');
  pdfRecord.status = 'importing';
  const invalidStatus = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(invalidStatus.headers.get('content-type'), 'application/octet-stream');
  pdfRecord.status = originalStatus;

  pdfRecord.mimeType = '';
  const missingMime = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(missingMime.headers.get('content-type'), 'application/octet-stream');
  pdfRecord.mimeType = 'text/html\r\nX-Injected: yes';
  const malformedMime = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
  assert.equal(malformedMime.status, 200);
  assert.equal(malformedMime.headers.get('content-type'), 'application/octet-stream');
  pdfRecord.mimeType = originalMimeType;

  const pdfBytes = repository.getFileBuffer(pdf.file.fileId)!;
  const originalSignatureByte = pdfBytes[0]!;
  pdfBytes[0] = originalSignatureByte | 0x80;
  const highBitPdf = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download?inline=1`);
  assert.match(highBitPdf.headers.get('content-disposition') ?? '', /^attachment;/, 'high-bit prefix variants must not pass exact PDF signature checks');
  assert.equal(highBitPdf.headers.get('content-type'), 'application/octet-stream');
  pdfBytes[0] = originalSignatureByte;

  for (const fileName of ['réport📎.pdf', `odd-\ud800-name.pdf`, `${'x'.repeat(200)}.pdf`]) {
    pdfRecord.sanitizedName = fileName;
    const response = await localFetch(`${target.baseUrl}/api/files/${pdf.file.fileId}/download`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="[a-zA-Z0-9._-]{1,120}"$/);
  }
  pdfRecord.sanitizedName = 'Issue_X_proof_.pdf';

  const browser = await chromium.launch({ headless: true });
  t.after(async () => browser.close());
  const page = await browser.newPage();
  await page.context().addCookies([{
    name: LOCAL_API_TOKEN_COOKIE,
    value: localApiToken,
    url: `${target.baseUrl}/api`,
    httpOnly: true,
    sameSite: 'Strict',
  }]);
  await page.goto(`${target.baseUrl}/api/health`);
  for (const fileId of [pdf.file.fileId, png.file.fileId, jpeg.file.fileId]) {
    const previewUrl = `${target.baseUrl}/api/files/${fileId}/download?inline=1`;
    const responsePromise = page.waitForResponse((response) => response.url() === previewUrl);
    await page.evaluate((url) => {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.src = url;
      document.body.append(frame);
    }, previewUrl);
    assert.equal((await responsePromise).status(), 200, `browser same-origin preview request for ${fileId}`);
  }
  await page.goto(`${target.baseUrl}/api/health`);
  const downloadPromise = page.waitForEvent('download');
  await page.evaluate((url) => {
    const link = document.createElement('a');
    link.href = url;
    link.click();
  }, `${target.baseUrl}/api/files/${docx.file.fileId}/download`);
  const browserDownload = await downloadPromise;
  assert.match(browserDownload.suggestedFilename(), /^article\.docx$/);

  const attacker = await listen(((_req: IncomingMessage, res: ServerResponse) => { res.end('attacker origin'); }) as unknown as Express);
  t.after(async () => new Promise<void>((resolve, reject) => attacker.server.close((error) => error ? reject(error) : resolve())));
  await page.goto(attacker.baseUrl);
  const crossOriginResponse = page.waitForResponse((response) => response.url() === downloadUrl);
  await page.evaluate((url) => fetch(url, { mode: 'no-cors' }).catch(() => undefined), downloadUrl);
  assert.equal((await crossOriginResponse).status(), 403, 'cross-origin browser request is rejected by the actual route');

  await page.goto(`${target.baseUrl}/api/health`);
  const activeContentDownload = page.waitForEvent('download');
  await page.evaluate((url) => {
    const link = document.createElement('a');
    link.href = url;
    link.click();
  }, `${target.baseUrl}/api/files/${masqueradingImage.file.fileId}/download?inline=1`);
  await activeContentDownload;
});

test('artifact downloads and issue-plan exports enforce source-download policy for cookie-authenticated requests', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-artifact-export-security-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifactStore.load();

  const project = repository.createProject({ name: 'Artifact Export Security', publicationTitle: 'Synthetic' });
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  await repository.ingestBuffer(project.projectId, 'layout.idml', idmlBytes, false);
  const artifact = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: idmlBytes,
    validationStatus: 'structural',
  });
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;

  const app = await createAppServer({
    projectRepository: repository,
    artifactStore,
    dataRoot,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) =>
    target.server.close((error) => error ? reject(error) : resolve())));
  t.after(() => releaseLeasedTestProjectRepository(repository));

  const localApiToken = app.locals.localApiToken as string;
  const cookieHeader = { Cookie: `${LOCAL_API_TOKEN_COOKIE}=${localApiToken}` };
  const routes = [
    {
      label: 'artifact download',
      url: `${target.baseUrl}/api/artifacts/${encodeURIComponent(artifact.artifactId)}/download`,
      filenamePattern: new RegExp(`^folio-${artifact.artifactId}\\.idml$`),
    },
    {
      label: 'issue-plan export',
      url: `${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/export`,
      filenamePattern: /^issue-plan-[A-Za-z0-9._-]+-v\d+-[a-f0-9]{10}\.json$/,
    },
  ];

  const rejectedCases: Array<{ name: string; headers: Record<string, string> }> = [
    { name: 'Sec-Fetch-Site: none', headers: { 'Sec-Fetch-Site': 'none' } },
    { name: 'Sec-Fetch-Site: cross-site', headers: { 'Sec-Fetch-Site': 'cross-site' } },
    { name: 'headerless request', headers: {} },
    { name: 'foreign Origin with same-origin Fetch-Site', headers: { Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'same-origin' } },
  ];

  for (const route of routes) {
    for (const item of rejectedCases) {
      const response = await fetch(route.url, { headers: { ...cookieHeader, ...item.headers } });
      assert.equal(response.status, 403, `${route.label} must reject cookie-authenticated ${item.name}`);
      const payload = await response.json() as { error?: string };
      assert.equal(payload.error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
    }

    const allowed = await fetch(route.url, {
      headers: { ...cookieHeader, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(allowed.status, 200, `${route.label} must allow cookie-authenticated Sec-Fetch-Site: same-origin`);
    assert.equal(allowed.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(allowed.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.match(allowed.headers.get('content-disposition') ?? '', /^attachment; filename="[^"]+"$/);
  }

  const browser = await chromium.launch({ headless: true });
  t.after(async () => browser.close());
  const page = await browser.newPage();
  await page.context().addCookies([{
    name: LOCAL_API_TOKEN_COOKIE,
    value: localApiToken,
    url: `${target.baseUrl}/api`,
    httpOnly: true,
    sameSite: 'Strict',
  }]);

  for (const route of routes) {
    // Direct top-level navigation sends Sec-Fetch-Site: none and must be rejected with 403
    const directNav = await page.goto(route.url);
    assert.equal(directNav?.status(), 403, `direct top-level navigation to ${route.label} must return 403`);

    // Same-origin anchor click sends Sec-Fetch-Site: same-origin and succeeds
    await page.goto(`${target.baseUrl}/api/health`);
    const downloadPromise = page.waitForEvent('download');
    await page.evaluate((url) => {
      const link = document.createElement('a');
      link.href = url;
      link.click();
    }, route.url);
    const browserDownload = await downloadPromise;
    assert.match(browserDownload.suggestedFilename(), route.filenamePattern);
  }
});
