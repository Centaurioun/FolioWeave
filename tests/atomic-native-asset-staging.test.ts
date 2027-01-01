import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildSampleSourceProofPdfBuffer } from '../packages/fixtures/src/index.ts';
import { buildGoldenMagazineMultiSpreadIdmlBuffer } from '../packages/fixtures/src/corpus-fixtures.ts';
import { stageReadOnlyFileAtomic } from '../packages/native-bridge/src/atomic-stage-file.ts';
import { inspectExportedPdfFile } from '../packages/native-bridge/src/r05/pdf-inspector.ts';
import { ImageInstruction, imageName, stageImages, type NativeImages } from '../packages/native-bridge/src/issue-images.ts';
import { fixedPageName, resolveFixedPageAssets, stageFixedPageAssets } from '../src/server/production/fixed-page-assets.ts';
import { ensureMaterializedDerivativeIdml } from '../src/server/production/neon106/native-stage-document.ts';
import { PagePolicy } from '../src/server/production/pages.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function tempRunDir(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-atomic-stage-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sampleImages(bytes: Buffer = Buffer.from('synthetic-image-bytes')): {
  images: NativeImages;
  row: ImageInstruction;
  fileName: string;
} {
  const sha256 = sha256Hex(bytes);
  const row = ImageInstruction.parse({
    frameRef: 'a'.repeat(64),
    sha256,
    ext: 'jpg',
    fit: 'cover',
    pageIndex: 0,
    originalName: 'photo.jpg',
    rect: [0, 0, 100, 100],
  });
  return {
    images: { instructions: [row], assets: new Map([[sha256, bytes]]) },
    row,
    fileName: imageName(row),
  };
}

function hasPoppler(): boolean {
  return ['pdfinfo', 'pdftotext'].every((bin) =>
    ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].some((dir) => existsSync(join(dir, bin))),
  );
}

test('stageReadOnlyFileAtomic leaves no partial final file or temp file on interrupted write and succeeds on retry', async (t) => {
  const dir = await tempRunDir(t);
  const targetPath = join(dir, 'fw-asset.bin');
  const bytes = Buffer.from('atomic-staging-payload');

  await assert.rejects(
    stageReadOnlyFileAtomic({
      targetPath,
      tempPrefix: 'fw-asset',
      bytes,
      alignZipMtime: true,
      onAfterWrite: () => {
        throw new Error('SIMULATED_CRASH_BEFORE_LINK');
      },
    }),
    /SIMULATED_CRASH_BEFORE_LINK/,
  );

  assert.equal(existsSync(targetPath), false);
  assert.deepEqual(await readdir(dir), []);

  await stageReadOnlyFileAtomic({
    targetPath,
    tempPrefix: 'fw-asset',
    bytes,
    alignZipMtime: true,
  });

  const info = await stat(targetPath);
  assert.equal(info.mode & 0o777, 0o400);
  assert.equal(info.mtimeMs % 2000, 0);
  assert.deepEqual(await readFile(targetPath), bytes);
  assert.deepEqual(await readdir(dir), ['fw-asset.bin']);
});

test('ensureMaterializedDerivativeIdml is idempotent across retries, tolerates orphan temp files, and rejects corruption or symlinks', async (t) => {
  const runDir = await tempRunDir(t);
  const idmlBytes = await buildGoldenMagazineMultiSpreadIdmlBuffer();
  const expectedSha256 = sha256Hex(idmlBytes);

  // Simulate a leftover hidden temp file from a crashed prior attempt.
  await writeFile(join(runDir, '.composed-deadbeef0000-99999-crashed.tmp'), Buffer.from('partial'), { mode: 0o600 });

  const first = await ensureMaterializedDerivativeIdml(idmlBytes, runDir, expectedSha256, [], new Map());
  const firstStat = await stat(first.filePath);
  assert.equal(firstStat.mode & 0o777, 0o400);

  // Idempotent retry in the same runDir succeeds and keeps the same verified inode.
  const second = await ensureMaterializedDerivativeIdml(idmlBytes, runDir, expectedSha256, [], new Map());
  assert.equal(second.filePath, first.filePath);
  const secondStat = await stat(second.filePath);
  assert.equal(secondStat.ino, firstStat.ino);
  assert.equal(secondStat.mode & 0o777, 0o400);

  // Existing corrupted file at destPath fails closed rather than being overwritten.
  const corruptDir = await tempRunDir(t);
  const corruptDest = join(corruptDir, first.filePath.split('/').pop()!);
  await writeFile(corruptDest, Buffer.from('truncated-bytes'), { mode: 0o400 });
  await assert.rejects(
    ensureMaterializedDerivativeIdml(idmlBytes, corruptDir, expectedSha256, [], new Map()),
    /COMPOSITION_DERIVATIVE_CORRUPT/,
  );
  assert.deepEqual(await readFile(corruptDest), Buffer.from('truncated-bytes'));

  // Existing symlink at destPath is rejected.
  const symlinkDir = await tempRunDir(t);
  const decoy = join(symlinkDir, 'decoy.idml');
  await writeFile(decoy, idmlBytes, { mode: 0o400 });
  await symlink(decoy, join(symlinkDir, first.filePath.split('/').pop()!));
  await assert.rejects(
    ensureMaterializedDerivativeIdml(idmlBytes, symlinkDir, expectedSha256, [], new Map()),
  );
});

test('stageImages is idempotent across retries, verifies private Links dir, rejects symlinks and tampered bytes', async (t) => {
  const runDir = await tempRunDir(t);
  const { images, fileName } = sampleImages();
  const linksDir = join(runDir, 'Links');

  await mkdir(linksDir, { mode: 0o700 });
  // Simulate leftover hidden temp file from a prior crash.
  await writeFile(join(linksDir, '.fw-000000000000-99999-crashed.tmp'), Buffer.from('partial'), { mode: 0o600 });

  await stageImages(runDir, images);
  const targetPath = join(linksDir, fileName);
  const firstStat = await stat(targetPath);
  assert.equal(firstStat.mode & 0o777, 0o400);
  assert.equal(firstStat.mtimeMs % 2000, 0);

  // Idempotent retry succeeds and preserves the original inode.
  await stageImages(runDir, images);
  const secondStat = await stat(targetPath);
  assert.equal(secondStat.ino, firstStat.ino);
  assert.equal(secondStat.mode & 0o777, 0o400);

  // Tampered existing file at final path fails closed with IMAGE_BYTES_CHANGED and is not overwritten.
  const tamperDir = await tempRunDir(t);
  const tamperLinks = join(tamperDir, 'Links');
  await mkdir(tamperLinks, { mode: 0o700 });
  const tamperedFile = join(tamperLinks, fileName);
  await writeFile(tamperedFile, Buffer.from('corrupt-image'), { mode: 0o400 });
  await assert.rejects(stageImages(tamperDir, images), /IMAGE_BYTES_CHANGED/);
  assert.deepEqual(await readFile(tamperedFile), Buffer.from('corrupt-image'));

  // Non-private Links directory (0o755) is rejected with UNSAFE_IMAGE_DIRECTORY.
  const wideDir = await tempRunDir(t);
  const wideLinks = join(wideDir, 'Links');
  await mkdir(wideLinks, { mode: 0o755 });
  await chmod(wideLinks, 0o755);
  await assert.rejects(stageImages(wideDir, images), /UNSAFE_IMAGE_DIRECTORY/);

  // Symlink Links directory is rejected with UNSAFE_IMAGE_DIRECTORY.
  const symLinksDir = await tempRunDir(t);
  const realTarget = join(symLinksDir, 'real-links');
  await mkdir(realTarget, { mode: 0o700 });
  await symlink(realTarget, join(symLinksDir, 'Links'));
  await assert.rejects(stageImages(symLinksDir, images), /UNSAFE_IMAGE_DIRECTORY/);

  // Symlink at final image file path is rejected.
  const symFileDir = await tempRunDir(t);
  const symFileLinks = join(symFileDir, 'Links');
  await mkdir(symFileLinks, { mode: 0o700 });
  const external = join(symFileDir, 'external.jpg');
  await writeFile(external, Buffer.from('synthetic-image-bytes'), { mode: 0o400 });
  await symlink(external, join(symFileLinks, fileName));
  await assert.rejects(stageImages(symFileDir, images));
});

test('stageFixedPageAssets is idempotent, rejects tampering/symlinks, and co-stages cleanly with stageImages in both orders', async (t) => {
  const inspectPdf = hasPoppler()
    ? inspectExportedPdfFile
    : (pdfPath: string) => inspectExportedPdfFile(pdfPath, { allowDiagnosticFallback: true });

  const repoDir = await tempRunDir(t);
  const repo = await createLeasedTestProjectRepository(repoDir);
  try {
    await repo.ensureInitialized();
    const { projectId } = repo.createProject({ name: 'AtomicStage', publicationTitle: 'Fixture' });
    const pdfBytes = buildSampleSourceProofPdfBuffer();
    const { file } = await repo.ingestBuffer(projectId, 'cover.pdf', pdfBytes, false);
    const policy = PagePolicy.parse({
      reservedPages: [1, 8],
      fixedPageAssets: [{ page: 8, pageAnchor: 'last-page', fileId: file.fileId, sourceSha256: file.sha256, role: 'cover' }],
    });
    const selection = resolveFixedPageAssets(repo, projectId, policy);
    const pdfFileName = fixedPageName(file.sha256);
    const { images, fileName: imgFileName } = sampleImages();

    // Order 1: stageFixedPageAssets first, then stageImages, then idempotent retries of both.
    const runDir1 = await tempRunDir(t);
    await stageFixedPageAssets(runDir1, selection, 'stage', inspectPdf);
    await stageImages(runDir1, images);
    await stageFixedPageAssets(runDir1, selection, 'stage', inspectPdf);
    await stageImages(runDir1, images);

    const pdfStat1 = await stat(join(runDir1, 'Links', pdfFileName));
    const imgStat1 = await stat(join(runDir1, 'Links', imgFileName));
    assert.equal(pdfStat1.mode & 0o777, 0o400);
    assert.equal(pdfStat1.mtimeMs % 2000, 0);
    assert.equal(imgStat1.mode & 0o777, 0o400);
    assert.equal(imgStat1.mtimeMs % 2000, 0);

    // Order 2: stageImages first, then stageFixedPageAssets, then idempotent retries of both.
    const runDir2 = await tempRunDir(t);
    await stageImages(runDir2, images);
    await stageFixedPageAssets(runDir2, selection, 'stage', inspectPdf);
    await stageImages(runDir2, images);
    await stageFixedPageAssets(runDir2, selection, 'stage', inspectPdf);

    assert.equal((await stat(join(runDir2, 'Links', pdfFileName))).mode & 0o777, 0o400);
    assert.equal((await stat(join(runDir2, 'Links', imgFileName))).mode & 0o777, 0o400);

    // Corrupted existing fixed-page PDF fails closed with FIXED_PAGE_SOURCE_CHANGED.
    const tamperDir = await tempRunDir(t);
    const tamperLinks = join(tamperDir, 'Links');
    await mkdir(tamperLinks, { mode: 0o700 });
    const tamperedPdf = join(tamperLinks, pdfFileName);
    await writeFile(tamperedPdf, Buffer.from('corrupt-pdf'), { mode: 0o400 });
    await assert.rejects(stageFixedPageAssets(tamperDir, selection, 'stage', inspectPdf), /FIXED_PAGE_SOURCE_CHANGED/);
    assert.deepEqual(await readFile(tamperedPdf), Buffer.from('corrupt-pdf'));

    // Symlink Links directory is rejected with FIXED_PAGE_LINK_DIRECTORY_UNSAFE.
    const symDir = await tempRunDir(t);
    const realLinks = join(symDir, 'real-links');
    await mkdir(realLinks, { mode: 0o700 });
    await symlink(realLinks, join(symDir, 'Links'));
    await assert.rejects(stageFixedPageAssets(symDir, selection, 'stage', inspectPdf), /FIXED_PAGE_LINK_DIRECTORY_UNSAFE/);

    // Symlink at final fixed-page PDF path is rejected.
    const symPdfDir = await tempRunDir(t);
    const symPdfLinks = join(symPdfDir, 'Links');
    await mkdir(symPdfLinks, { mode: 0o700 });
    const outsidePdf = join(symPdfDir, 'outside.pdf');
    await writeFile(outsidePdf, pdfBytes, { mode: 0o400 });
    await symlink(outsidePdf, join(symPdfLinks, pdfFileName));
    await assert.rejects(stageFixedPageAssets(symPdfDir, selection, 'stage', inspectPdf));
  } finally {
    await releaseLeasedTestProjectRepository(repo);
  }
});
