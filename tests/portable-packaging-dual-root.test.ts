import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { SUPPORTED_NON_FONT_LINK_EXTENSIONS } from '../packages/contracts/src/index.ts';
import type { NativePublishingEngineReceipt } from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  buildPortableAssetManifest,
  resolveNonFontLinkExtension,
} from '../src/server/image-link-delivery.ts';
import {
  readNativeDelivery,
  recordNativeDelivery,
  restoreDownloadedDelivery,
  verifyDualRootOfflinePackage,
} from '../src/server/native-issue-delivery.ts';
import { compareDeliveryInventory } from '../src/server/production/delivery-inventory.ts';
import { restoreReferenceCopy } from '../src/server/production/restore-reference.ts';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function buildSignedRunPackage(params: {
  root: string;
  key: string;
  imageCount: number;
  templateAssetExts?: ReadonlyArray<(typeof SUPPORTED_NON_FONT_LINK_EXTENSIONS)[number]>;
  verifiedFonts?: Array<{
    name: string;
    bytes: Buffer;
    redistributionVerified: true;
    licenseId: string;
  }>;
}) {
  const { root, key, imageCount, templateAssetExts = [], verifiedFonts = [] } = params;
  const runId = 'r59-' + sha(`run-${imageCount}-${templateAssetExts.join(',')}-${randomUUID()}`);
  const jobId = randomUUID();
  const composed = sha(`composed-${runId}`);
  const dir = path.join(root, 'artifacts', 'publishing', runId);
  await mkdir(path.join(dir, 'Links'), { recursive: true, mode: 0o700 });

  const inddBytes = Buffer.from(`indd-binary-${runId}`);
  const pdfBytes = Buffer.from(`%PDF-1.4\n${runId}\n`);
  const inddPath = path.join(dir, `derivative-${runId}.indd`);
  const pdfPath = path.join(dir, `proof-${runId}.pdf`);
  await writeFile(inddPath, inddBytes, { mode: 0o600 });
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });

  const mtimeMs = 1700000000000;
  const images = [];
  for (let i = 0; i < imageCount; i++) {
    const ext = i % 2 === 0 ? 'jpg' : 'png';
    const bytes = Buffer.from(`image-link-${i}-${runId}`);
    const digestHex = sha(bytes);
    const linkPath = path.join(dir, 'Links', `fw-${digestHex}.${ext}`);
    await writeFile(linkPath, bytes, { mode: 0o600 });
    await utimes(linkPath, new Date(mtimeMs), new Date(mtimeMs));
    images.push({
      mtimeMs,
      sha256: digestHex,
      frameRef: sha(`frame-${i}-${runId}`),
      pageIndex: i % 16,
      ext: ext as 'jpg' | 'png',
      fit: (i % 2 === 0 ? 'contain' : 'cover') as 'contain' | 'cover',
    });
  }

  const templateAssets = [];
  for (const [idx, ext] of templateAssetExts.entries()) {
    const bytes = Buffer.from(`template-asset-${idx}-${ext}-${runId}`);
    const digestHex = sha(bytes);
    const name = `Links/template-${idx}-${digestHex.slice(0, 12)}.${ext}`;
    const assetPath = path.join(dir, name);
    await writeFile(assetPath, bytes, { mode: 0o600 });
    await utimes(assetPath, new Date(mtimeMs), new Date(mtimeMs));
    templateAssets.push({
      name,
      sha256: digestHex,
      sizeBytes: bytes.length,
      mtimeMs,
      ext,
      assetRole: idx % 2 === 0 ? ('template-graphic' as const) : ('ad-placement' as const),
    });
  }

  const fontMeta = [];
  if (verifiedFonts.length > 0) {
    await mkdir(path.join(dir, 'Document fonts'), { recursive: true, mode: 0o700 });
    for (const font of verifiedFonts) {
      await writeFile(path.join(dir, font.name), font.bytes, { mode: 0o600 });
      fontMeta.push({
        name: font.name,
        sha256: sha(font.bytes),
        sizeBytes: font.bytes.length,
        redistributionVerified: font.redistributionVerified,
        licenseId: font.licenseId,
      });
    }
  }

  const totalAssets = images.length + templateAssets.length;
  const receipt = {
    runId,
    jobId,
    runDir: dir,
    derivativeIndd: {
      path: inddPath,
      sha256: sha(inddBytes),
      sizeBytes: inddBytes.length,
      saved: true,
      reopenVerified: true,
    },
    pdfProof: {
      path: pdfPath,
      sha256: sha(pdfBytes),
      sizeBytes: pdfBytes.length,
    },
    placement: { overflows: false, textMatchVerified: true },
    composedIdmlQualification: {
      liveQualificationAccepted: true,
      qualificationEvidenceMode: 'live-poppler-verified',
      pdfPageCount: 16,
      composedIdmlSha256Before: composed,
      composedIdmlSha256After: composed,
      issueContinuity: {
        pages: 16,
        pageLabels: Array.from({ length: 16 }, (_, i) => String(i + 1)),
        spreadPages: [[1], [2, 3]],
        links: { roots: { inside: totalAssets, outside: 0, unresolved: 0 } },
        linkRepairs: { restored: 0, datesReset: 0 },
        flowAdjustments: { balanced: 2, keeps: 1, rolledBack: false },
        fitChanges: [],
        images,
        templateAssets,
        verifiedFonts: fontMeta,
        articles: [{
          position: 1,
          frameCount: 4,
          firstComposedPageIndex: 0,
          lastComposedPageIndex: 3,
          emptyFrameCount: 0,
          unmeasuredFrameCount: 0,
          singleLineFramePageIndices: [],
        }],
        graphicReview: null,
      },
    },
  } as unknown as NativePublishingEngineReceipt;

  await recordNativeDelivery(root, key, receipt, { mode: 'explicit-unfenced', reason: 'unit-test' });
  const packed = await readNativeDelivery(root, key, runId, jobId, composed, 'package');
  assert.ok('file' in packed && packed.file);
  return { dir, runId, jobId, composed, packed };
}

test('P28/V08 compares legacy 87-link vs expanded full-asset package across JPG/PNG/PDF/AI/PSD/TIFF/EPS and verifies offline dual-root reopen with detached source folders', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p28-dual-root-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const prevDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = prevDataDir;
  });

  const key = randomUUID();

  // 1. Legacy 87-link package (approved-images-only)
  const legacy = await buildSignedRunPackage({ root: dataDir, key, imageCount: 87 });
  const legacyZipPath = path.join(root, 'legacy-87.zip');
  await writeFile(legacyZipPath, legacy.packed.file.bytes, { mode: 0o600 });
  const legacyRestored = await restoreDownloadedDelivery(legacyZipPath, legacy.packed.file.sha256);
  t.after(() => rm(legacyRestored.root, { recursive: true, force: true }));
  assert.equal(legacyRestored.coverage, 'approved-images-only');
  assert.equal(legacyRestored.datedLinks, 87);
  assert.equal(legacyRestored.fontsIncluded, false);
  assert.equal(legacyRestored.restoreKind, 'archive-extraction-only');
  assert.equal(legacyRestored.projectRestoreCompleted, false);

  // 2. Expanded full-asset package (>87 assets covering all non-font extensions: jpg, jpeg, png, pdf, ai, psd, tif, tiff, eps)
  const expanded = await buildSignedRunPackage({
    root: dataDir,
    key,
    imageCount: 92,
    templateAssetExts: SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  });
  assert.ok('verifiedEntries' in expanded.packed);
  assert.equal(expanded.packed.verifiedEntries, 92 + SUPPORTED_NON_FONT_LINK_EXTENSIONS.length + 3); // +indd, +pdf, +manifest
  const expandedZipPath = path.join(root, 'expanded-full.zip');
  await writeFile(expandedZipPath, expanded.packed.file.bytes, { mode: 0o600 });

  // Detach / delete original source runDir so original link folders are completely unavailable!
  await rm(expanded.dir, { recursive: true, force: true });
  await assert.rejects(stat(path.join(expanded.dir, 'Links')), { code: 'ENOENT' });

  // Verify dual-root offline extraction & link/manifest parity while original folders are unavailable
  const parentA = path.join(root, 'offline-root-a');
  const parentB = path.join(root, 'offline-root-b');
  await mkdir(parentA, { mode: 0o700 });
  await mkdir(parentB, { mode: 0o700 });
  const dual = await verifyDualRootOfflinePackage({
    packagePath: expandedZipPath,
    expectedSha256: expanded.packed.file.sha256,
    rootParentA: parentA,
    rootParentB: parentB,
  });
  t.after(() => rm(dual.rootA, { recursive: true, force: true }));
  t.after(() => rm(dual.rootB, { recursive: true, force: true }));

  assert.equal(dual.dualRootVerified, true);
  assert.equal(dual.assetCount, 92 + SUPPORTED_NON_FONT_LINK_EXTENSIONS.length);
  assert.ok(dual.assetCount > legacyRestored.datedLinks);
  assert.deepEqual(dual.assetExtensions, [...SUPPORTED_NON_FONT_LINK_EXTENSIONS].sort());
  assert.equal(dual.coverage, 'full-non-font-assets');
  assert.equal(dual.fontsIncluded, false);
  assert.equal(dual.restoreKind, 'archive-extraction-only');
  assert.equal(dual.projectRestoreCompleted, false);
  assert.equal(dual.requiresNativeReopen, true);
  // Dual-root archive extraction does NOT restore projects-v1/artifacts-v1/native-jobs-v1
  await assert.rejects(stat(path.join(dual.rootA, 'projects-v1')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(dual.rootB, 'artifacts-v1')), { code: 'ENOENT' });
});

test('P28 rejects stale timestamps, corrupt bytes, partial packages, path traversal, and conflicting shared assets', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p28-rejections-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const prevDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = prevDataDir;
  });

  // buildPortableAssetManifest & resolveNonFontLinkExtension checks
  assert.equal(resolveNonFontLinkExtension({ mimeType: 'application/postscript', sanitizedName: 'vector.eps' }), 'eps');
  assert.equal(resolveNonFontLinkExtension({ mimeType: 'image/tiff', sanitizedName: 'scan.tiff' }), 'tiff');
  assert.equal(resolveNonFontLinkExtension({ mimeType: 'image/vnd.adobe.photoshop', sanitizedName: 'art.psd' }), 'psd');
  assert.throws(() => resolveNonFontLinkExtension({ mimeType: 'font/otf', sanitizedName: 'font.otf' }), /INCOMPATIBLE_LINK_TYPE/);

  const goodBytes = Buffer.from('asset-payload');
  const otherBytes = Buffer.from('different-payload');
  assert.throws(
    () => buildPortableAssetManifest([
      { name: 'Links/shared.eps', bytes: goodBytes, sha256: sha(goodBytes), mtimeMs: 1700000000000 },
      { name: 'Links/shared.eps', bytes: otherBytes, sha256: sha(otherBytes), mtimeMs: 1700000000000 },
    ]),
    /CONFLICTING_SHARED_ASSET/,
  );
  assert.throws(
    () => buildPortableAssetManifest([
      { name: 'Links/../escape.pdf', bytes: goodBytes, sha256: sha(goodBytes), mtimeMs: 1700000000000 },
    ]),
    /UNSAFE_ASSET_PATH/,
  );
  assert.throws(
    () => buildPortableAssetManifest([
      { name: 'Links/stale.ai', bytes: goodBytes, sha256: sha(goodBytes), mtimeMs: Date.UTC(1975, 0) },
    ]),
    /INVALID_LINK_DATE/,
  );

  // Build valid expanded package, then tamper archive variants
  const key = randomUUID();
  const pkg = await buildSignedRunPackage({
    root: dataDir,
    key,
    imageCount: 2,
    templateAssetExts: ['eps', 'psd', 'ai', 'tiff', 'pdf'],
  });
  const zipPath = path.join(root, 'bad.zip');

  // Partial / truncated archive
  await writeFile(zipPath, pkg.packed.file.bytes.subarray(0, -8), { mode: 0o600 });
  await assert.rejects(restoreDownloadedDelivery(zipPath, sha(pkg.packed.file.bytes.subarray(0, -8))));

  // Corrupt entry bytes while keeping archive hash updated
  const zip = await JSZip.loadAsync(pkg.packed.file.bytes);
  const epsName = Object.keys(zip.files).find((n) => n.endsWith('.eps'))!;
  zip.file(epsName, Buffer.from('corrupted-eps'), { createFolders: false });
  const corruptBytes = await zip.generateAsync({ type: 'nodebuffer' });
  await writeFile(zipPath, corruptBytes, { mode: 0o600 });
  await assert.rejects(restoreDownloadedDelivery(zipPath, sha(corruptBytes)), /DELIVERY_INVENTORY_CHANGED/);

  // Path traversal entry inside archive
  const zipTrav = await JSZip.loadAsync(pkg.packed.file.bytes);
  zipTrav.file('../evil.txt', Buffer.from('evil'), { createFolders: false });
  const travBytes = await zipTrav.generateAsync({ type: 'nodebuffer' });
  await writeFile(zipPath, travBytes, { mode: 0o600 });
  await assert.rejects(restoreDownloadedDelivery(zipPath, sha(travBytes)));

  // Stale timestamp in manifest
  const zipStale = await JSZip.loadAsync(pkg.packed.file.bytes);
  const manifest = JSON.parse(await zipStale.file('manifest.json')!.async('string')) as {
    linkInventory: Array<{ mtimeMs: number }>;
  };
  manifest.linkInventory[0]!.mtimeMs = 1000; // pre-1980
  zipStale.file('manifest.json', JSON.stringify(manifest), { createFolders: false });
  const staleBytes = await zipStale.generateAsync({ type: 'nodebuffer' });
  await writeFile(zipPath, staleBytes, { mode: 0o600 });
  await assert.rejects(restoreDownloadedDelivery(zipPath, sha(staleBytes)), /INVALID_LINK_DATE|LINK_SCOPE_CHANGED/);
});

test('P28 font policy rejects unverified font binaries and allows fonts only when redistribution rights are explicitly verified', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p28-fonts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  const prevDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = prevDataDir;
  });

  const fontBytes = Buffer.from('OTTO-synthetic-open-font-data');
  const fontHash = sha(fontBytes);

  // Default inventory rejects font binary
  const rejected = compareDeliveryInventory(
    [{ name: 'Document fonts/TestSerif.otf', sha256: fontHash, sizeBytes: fontBytes.length }],
    [{ name: 'Document fonts/TestSerif.otf', sha256: fontHash, sizeBytes: fontBytes.length }],
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.claims.fontsBundled, false);
  assert.ok(rejected.rejections.some((r) => r.code === 'unsafe-path' || r.code === 'font-binary'));

  // Inventory with allowVerifiedFonts=true still rejects if license map lacks matching verified entry
  const missingLicense = compareDeliveryInventory(
    [{ name: 'Document fonts/TestSerif.otf', sha256: fontHash, sizeBytes: fontBytes.length }],
    [{ name: 'Document fonts/TestSerif.otf', sha256: fontHash, sizeBytes: fontBytes.length }],
    { allowVerifiedFonts: true, verifiedFontLicenses: new Map() },
  );
  assert.equal(missingLicense.ok, false);
  assert.ok(missingLicense.rejections.some((r) => r.code === 'font-binary'));

  // Full package with explicitly verified font redistribution rights succeeds
  const key = randomUUID();
  const licensedPkg = await buildSignedRunPackage({
    root: dataDir,
    key,
    imageCount: 2,
    templateAssetExts: ['eps'],
    verifiedFonts: [{
      name: 'Document fonts/TestSerif-OFL.otf',
      bytes: fontBytes,
      redistributionVerified: true,
      licenseId: 'OFL-1.1-verified',
    }],
  });
  const zipPath = path.join(root, 'licensed-fonts.zip');
  await writeFile(zipPath, licensedPkg.packed.file.bytes, { mode: 0o600 });
  const restored = await restoreDownloadedDelivery(zipPath, licensedPkg.packed.file.sha256);
  t.after(() => rm(restored.root, { recursive: true, force: true }));
  assert.equal(restored.fontsIncluded, true);
  assert.equal(restored.restoreKind, 'archive-extraction-only');
  assert.equal(restored.projectRestoreCompleted, false);

  // Tampering fontsIncluded=true when verifiedFonts=[] in manifest fails closed
  const noFontPkg = await buildSignedRunPackage({ root: dataDir, key, imageCount: 1 });
  const zip = await JSZip.loadAsync(noFontPkg.packed.file.bytes);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as Record<string, unknown>;
  zip.file('manifest.json', JSON.stringify({ ...manifest, fontsIncluded: true }));
  const badBytes = await zip.generateAsync({ type: 'nodebuffer' });
  const badZipPath = path.join(root, 'spoof-fonts.zip');
  await writeFile(badZipPath, badBytes, { mode: 0o600 });
  await assert.rejects(restoreDownloadedDelivery(badZipPath, sha(badBytes)), /FONT_SCOPE_CHANGED/);
});

test('restoreReferenceCopy supports all non-font template extensions including EPS and TIFF and marks archive extraction separately', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p28-ref-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const refRoot = path.join(root, 'reference');
  const linksDir = path.join(refRoot, 'Links');
  await mkdir(linksDir, { recursive: true, mode: 0o700 });

  const zip = new JSZip();
  const expected: Array<{ name: string; sizeBytes: number; sha256: string }> = [];
  const names = [
    'issue.indd',
    'proof.pdf',
    ...SUPPORTED_NON_FONT_LINK_EXTENSIONS.map((ext, i) => `Links/asset-${i}.${ext}`),
  ];
  for (const name of names) {
    const content = Buffer.from(`ref-asset-${name}`);
    const full = path.join(refRoot, name);
    await writeFile(full, content, { mode: 0o600 });
    zip.file(name, content, { createFolders: false });
    expected.push({ name, sizeBytes: content.length, sha256: sha(content) });
  }
  const manifest = JSON.stringify({ fontsIncluded: false, printReady: false, expected });
  await writeFile(path.join(refRoot, 'manifest.json'), manifest, { mode: 0o600 });
  zip.file('manifest.json', manifest);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const archivePath = path.join(root, 'ref-package.zip');
  await writeFile(archivePath, bytes, { mode: 0o600 });

  const restored = await restoreReferenceCopy({
    path: archivePath,
    sha256: sha(bytes),
    referenceRoot: refRoot,
    manifestSha256: sha(manifest),
  });
  t.after(() => rm(restored.root, { recursive: true, force: true }));
  assert.equal(restored.assetCount, SUPPORTED_NON_FONT_LINK_EXTENSIONS.length);
  assert.deepEqual(restored.coveredExtensions, [...SUPPORTED_NON_FONT_LINK_EXTENSIONS].sort());
  assert.equal(restored.restoreKind, 'archive-extraction-only');
  assert.equal(restored.projectRestoreCompleted, false);
  assert.equal(restored.requiresNativeReopen, true);
  assert.equal(restored.fontsIncluded, false);
});
