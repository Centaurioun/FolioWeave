import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  BoundedLruByteCache,
  clearSharedIdmlSnapshotCache,
  getOrInspectIdmlSnapshot,
  getSharedIdmlSnapshotCacheStats,
  inspectIdmlBuffer,
  parseRawZipArchive,
  writeDeterministicZip,
  type ZipSecurityLimits,
} from '../packages/idml-core/src/index.ts';
import {
  composeIdmlStories,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/index.ts';
import {
  clearSharedValidatedDocxCache,
  compileDocxFidelity,
  getSharedValidatedDocxCacheStats,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  SCHEMA_VERSION,
  validateStoryTarget,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import {
  ParsedArchiveCache,
  serverParsedArchiveCache,
} from '../src/server/parsed-archive-cache.ts';

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

const IDML_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'IDML',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500,
  maxCompressionRatio: 120,
};

test('security: zip bombs, path traversal, and XML/RELS entity injections are rejected before cache insertion', async () => {
  const cache = new ParsedArchiveCache({ idmlMaxBytes: 16 * 1024 * 1024, idmlMaxEntries: 16 });
  clearSharedIdmlSnapshotCache();
  clearSharedValidatedDocxCache();

  // 1. Zip bomb rejected before cache insertion
  const bombZip = new JSZip();
  bombZip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>');
  bombZip.file('Stories/Story_bomb.xml', 'A'.repeat(2 * 1024 * 1024));
  const zipBomb = await bombZip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  await assert.rejects(
    () => cache.getOrInspectIdml(zipBomb, { fileId: 'bomb', fileName: 'bomb.idml', maxCompressionRatio: 50 }),
    /ZIP_BOMBASI_TESPITI|TOPLAM_ACILMIS_BOYUT_ASILDI|GIRIS_ACILMIS_BOYUT_ASILDI/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 2. Zip-Slip path traversal rejected before cache insertion
  const slipZip = new JSZip();
  slipZip.file('aaa/evil.xml', '<evil/>');
  const slipRaw = Buffer.from(await slipZip.generateAsync({ type: 'nodebuffer' }));
  // Mutate entry name in-place to '../evil.xml' (same byte length = 11) in local + central headers
  const targetBytes = Buffer.from('aaa/evil.xml', 'utf8');
  const slipBytes = Buffer.from('../xevil.xml', 'utf8');
  for (let idx = slipRaw.indexOf(targetBytes); idx !== -1; idx = slipRaw.indexOf(targetBytes, idx + 1)) {
    slipBytes.copy(slipRaw, idx);
  }
  await assert.rejects(
    () => cache.getOrInspectIdml(slipRaw, { fileId: 'slip', fileName: 'slip.idml' }),
    /GUVENSIZ_ARSIV_YOLU/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 3. XML DOCTYPE/ENTITY injection in IDML rejected before cache insertion
  const validIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const xxeIdmlZip = await JSZip.loadAsync(validIdml);
  xxeIdmlZip.file('Resources/evil.rels', '<!DOCTYPE Relationships [<!ENTITY xxe "leak">]><Relationships/>');
  const xxeIdml = await xxeIdmlZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () => cache.getOrInspectIdml(xxeIdml, { fileId: 'xxe-idml', fileName: 'xxe.idml' }),
    /GUVENLIK_IHLALI_XXE/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 4. XML DOCTYPE/ENTITY injection in DOCX rejected before cache insertion
  const validDocx = await buildSyntheticDocxBuffer('simple-article');
  const xxeDocxZip = await JSZip.loadAsync(validDocx);
  xxeDocxZip.file('word/document.xml', '<?xml version="1.0"?><!DOCTYPE doc [<!ENTITY xxe "bad">]><w:document/>');
  const xxeDocx = await xxeDocxZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () => compileDocxFidelity(xxeDocx, { articleId: 'xxe-art', sourceFileId: 'xxe-file' }),
    /GUVENLIK_IHLALI_XXE/
  );
  assert.equal(getSharedValidatedDocxCacheStats().size, 0);

  // 5. Stricter security limits never reuse a looser-limit cache entry
  await cache.getOrInspectIdml(validIdml, { fileId: 'loose', fileName: 'valid.idml', maxEntries: 1500 });
  assert.equal(cache.getStats().idml.size, 1);
  await assert.rejects(
    () => cache.getOrInspectIdml(validIdml, { fileId: 'strict', fileName: 'valid.idml', maxEntries: 2 }),
    /GIRIS_SINIRI_ASILDI/
  );
});

test('determinism: cold-cache and warm-cache IDML composition and streaming passthrough produce byte-identical outputs', async () => {
  const source = await buildSyntheticIdmlBuffer('three-active-stories');
  const sourceRaw = parseRawZipArchive(source, IDML_LIMITS);
  const replacements = [
    {
      storyId: 'batch_a',
      paragraphs: [
        { text: 'İstanbul Çağdaş Kültür', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        { text: 'Iğdır ve İzmir ekseninde şğüöçı İ metni korunur.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
    },
    {
      storyId: 'batch_b',
      paragraphs: [
        { text: 'İkinci Makale Başlığı', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        { text: 'İkinci makale gövde metni.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
    },
  ];

  // Cold-cache composition + QC
  clearSharedIdmlSnapshotCache();
  serverParsedArchiveCache.clear();
  const coldResult = await composeIdmlStories({ source, replacements });
  const coldQc = await validateIssueCompositionOutput(source, coldResult.buffer, replacements);
  assert.equal(coldQc.status, 'passed');

  // Warm-cache composition + QC
  const statsBeforeWarm = getSharedIdmlSnapshotCacheStats();
  const warmResult = await composeIdmlStories({ source, replacements });
  const warmQc = await validateIssueCompositionOutput(source, warmResult.buffer, replacements);
  const statsAfterWarm = getSharedIdmlSnapshotCacheStats();

  assert.equal(warmQc.status, 'passed');
  assert.ok(statsAfterWarm.hits > statsBeforeWarm.hits, 'Warm composition + QC should hit content-addressed cache');
  assert.equal(coldResult.outputSha256, warmResult.outputSha256);
  assert.ok(coldResult.buffer.equals(warmResult.buffer), 'Cold and warm composed IDML buffers must be byte-identical');

  // Verify mimetype is stored first (method 0) and untouched entries passed through with identical raw bytes & CRC32
  const outRaw = parseRawZipArchive(warmResult.buffer, IDML_LIMITS);
  assert.equal(outRaw.entryOrder[0], 'mimetype');
  assert.equal(outRaw.entries.get('mimetype')!.compressionMethod, 0);

  const untouchedStylesBefore = sourceRaw.entries.get('Resources/Styles.xml')!;
  const untouchedStylesAfter = outRaw.entries.get('Resources/Styles.xml')!;
  assert.equal(untouchedStylesAfter.crc32, untouchedStylesBefore.crc32);
  assert.equal(untouchedStylesAfter.compressionMethod, untouchedStylesBefore.compressionMethod);
  assert.ok(
    untouchedStylesAfter.compressedData.equals(untouchedStylesBefore.compressedData),
    'Untouched Resources/Styles.xml should pass through raw compressed bytes without re-DEFLATE'
  );
});

test('determinism: composeMultiFrameIdmlPackage is byte-identical across cold and warm cache paths', async () => {
  const source = await buildSyntheticIdmlBuffer('three-active-stories');
  const sourceReport = await inspectIdmlBuffer(source, { fileId: 'mf-probe', fileName: 'probe.idml' });
  const existingFrame = sourceReport.textFrames.find((f) => f.parentStoryId === 'batch_a')!;
  const existingSpread = sourceReport.spreads.find((s) => s.spreadId === existingFrame.spreadId)!;
  const existingPageId = existingSpread.pages[0]!.pageId;

  const req = {
    source,
    storyId: 'batch_a',
    paragraphs: [
      { text: 'Çoklu Çerçeve Başlık', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'Türkçe karakterler: şğüöçı İ ŞĞÜÖÇI.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: [
      { frameId: existingFrame.frameId, spreadId: existingFrame.spreadId, pageId: existingPageId },
      {
        frameId: `${existingFrame.frameId}_cont`,
        spreadId: existingFrame.spreadId,
        pageId: existingPageId,
        geometricBounds: [400, 36, 760, 553] as const,
      },
    ],
  };

  clearSharedIdmlSnapshotCache();
  const cold = await composeMultiFrameIdmlPackage(req);
  const warm = await composeMultiFrameIdmlPackage(req);

  assert.equal(cold.outputSha256, warm.outputSha256);
  assert.ok(cold.buffer.equals(warm.buffer));
});

test('determinism & STORE mode: buildIssueProductionOutput stores nested IDML/DOCX without re-DEFLATE and deflates JSON sidecars', async () => {
  const layoutBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const layoutFile: UploadedFileRecord = {
    fileId: 'layout-store-1',
    projectId: 'project-store',
    originalName: 'issue.idml',
    sanitizedName: 'issue.idml',
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: layoutBytes.byteLength,
    sha256: sha256(layoutBytes),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: true,
  };
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'article-store-1',
    sourceFileId: 'docx-store-1',
    fileName: 'article.docx',
    isSampleData: true,
  });
  const report = await inspectIdmlBuffer(layoutBytes, {
    fileId: layoutFile.fileId,
    fileName: layoutFile.originalName,
    isSampleData: true,
  });
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-store-1',
    projectId: 'project-store',
    publicationId: 'pub-store-1',
    issueTitle: 'Store Mode Issue',
    issueNumber: '42',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved',
    targetPageBudget: 16,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
    articles: [
      {
        articleId: article.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        archetypeCandidates: ['essay'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        targetIssueFileId: layoutFile.fileId,
        targetStoryId: 'u320',
        bindingStatus: 'confirmed',
        locked: true,
        reviewRequired: false,
      },
    ],
  };

  const out1 = await buildIssueProductionOutput({
    projectId: 'project-store',
    plan,
    layoutFile,
    layoutBytes,
    layoutReport: report,
    articles: [article],
    sourceDocxBytesByFileId: new Map([['docx-store-1', docxBytes]]),
  });
  const out2 = await buildIssueProductionOutput({
    projectId: 'project-store',
    plan,
    layoutFile,
    layoutBytes,
    layoutReport: report,
    articles: [article],
    sourceDocxBytesByFileId: new Map([['docx-store-1', docxBytes]]),
  });

  assert.equal(out1.sha256, out2.sha256);
  assert.ok(out1.bytes.equals(out2.bytes), 'Repeated production ZIP bundles must be byte-identical');

  const rawBundle = parseRawZipArchive(out1.bytes, IDML_LIMITS);
  const key = crypto.createHash('sha256').update(article.articleId).digest('hex').slice(0, 20);

  // Nested ZIP archives must use STORE (method 0)
  assert.equal(rawBundle.entries.get('sources/layout.idml')!.compressionMethod, 0);
  assert.equal(rawBundle.entries.get(`sources/article-${key}.docx`)!.compressionMethod, 0);

  // JSON sidecars must use DEFLATE (method 8)
  assert.equal(rawBundle.entries.get(`editorial/article-${key}.json`)!.compressionMethod, 8);
  assert.equal(rawBundle.entries.get('manifest.json')!.compressionMethod, 8);
});

test('regression: validateStoryTarget rejects orphan uc29 and Turkish prose + DOCX block ordering are preserved', async () => {
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const report = await inspectIdmlBuffer(idmlBytes, {
    fileId: 'reg-idml',
    fileName: 'two-stories-with-orphan.idml',
    isSampleData: true,
  });

  const semanticDoc = {
    fingerprint: report.documentFingerprint,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    visibleFrameIds: new Set(report.textFrames.filter((f) => f.isVisible).map((f) => f.frameId)),
    knownFrameIds: new Set(report.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set<string>(),
    approvedOperationIds: new Set(['op-orphan-uc29', 'op-active-u320']),
  };

  assert.throws(
    () =>
      validateStoryTarget(
        {
          schemaVersion: SCHEMA_VERSION,
          operationId: 'op-orphan-uc29',
          documentFingerprint: report.documentFingerprint,
          operation: 'replace_story_content',
          target: { storyId: 'uc29' },
          bindingState: 'confirmed',
          preconditions: [],
          preserve: [],
          requiresApproval: true,
        },
        semanticDoc
      ),
    /YETIM_OYKU_HEDEFLENDI/
  );

  const activeCheck = validateStoryTarget(
    {
      schemaVersion: SCHEMA_VERSION,
      operationId: 'op-active-u320',
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: 'u320' },
      bindingState: 'confirmed',
      preconditions: [],
      preserve: [],
      requiresApproval: true,
    },
    semanticDoc
  );
  assert.equal(activeCheck.valid, true);

  // DOCX block ordering (block-1, block-2, ...) and Turkish characters preserved across cold & warm compileDocxFidelity
  clearSharedValidatedDocxCache();
  const docxBytes = await buildSyntheticDocxBuffer('complex-article');
  const parsedArticle = await parseDocxBuffer(docxBytes, {
    articleId: 'tr-art',
    sourceFileId: 'tr-docx',
    fileName: 'complex.docx',
    isSampleData: true,
  });
  assert.equal(parsedArticle.segments[0]!.sourceBlockId, 'block-1');
  assert.equal(parsedArticle.segments[1]!.sourceBlockId, 'block-2');

  const statsBeforeCold = getSharedValidatedDocxCacheStats();
  const coldCompiled = await compileDocxFidelity(docxBytes, {
    articleId: 'tr-art',
    sourceFileId: 'tr-docx',
    fileName: 'complex.docx',
  });
  const statsAfterCold = getSharedValidatedDocxCacheStats();
  assert.equal(statsAfterCold.size, 1);
  assert.equal(statsAfterCold.misses - statsBeforeCold.misses, 1);

  const warmCompiled = await compileDocxFidelity(docxBytes, {
    articleId: 'tr-art',
    sourceFileId: 'tr-docx',
    fileName: 'complex.docx',
  });
  const statsAfterWarm = getSharedValidatedDocxCacheStats();
  assert.ok(statsAfterWarm.hits > statsAfterCold.hits, 'Second compileDocxFidelity should hit validated DOCX cache');
  assert.deepEqual(warmCompiled.ir.blocks, coldCompiled.ir.blocks);
  assert.deepEqual(warmCompiled.lossReport, coldCompiled.lossReport);
});

test('cache eviction & immutability: bounded LRU cache stays within byte cap under distinct-archive churn', async () => {
  // 1. Direct BoundedLruByteCache cap & LRU eviction order
  const lru = new BoundedLruByteCache<string>({ maxBytes: 1000, maxEntries: 10 });
  assert.equal(lru.set('a', 'val-a', 400), true);
  assert.equal(lru.set('b', 'val-b', 400), true);
  // Access 'a' so 'b' becomes LRU
  assert.equal(lru.get('a'), 'val-a');
  // Insert 'c' (400 bytes) -> must evict 'b', keeping totalBytes <= 1000
  assert.equal(lru.set('c', 'val-c', 400), true);
  assert.equal(lru.has('b'), false);
  assert.equal(lru.has('a'), true);
  assert.equal(lru.has('c'), true);
  assert.ok(lru.getStats().totalBytes <= 1000);
  assert.equal(lru.getStats().evictions, 1);
  // Oversized item (> maxBytes) is rejected without evicting existing entries
  assert.equal(lru.set('huge', 'val-huge', 1500), false);
  assert.equal(lru.has('huge'), false);
  assert.ok(lru.getStats().totalBytes <= 1000);

  // 2. ParsedArchiveCache under distinct-archive churn stays strictly within configured byte cap
  const baseIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const firstSnap = await getOrInspectIdmlSnapshot(baseIdml, { fileId: 'cap-probe', fileName: 'probe.idml' });
  const byteCap = Math.max(firstSnap.estimatedBytes * 2 + 1024, 1);
  const boundedServerCache = new ParsedArchiveCache({
    idmlMaxBytes: byteCap,
    idmlMaxEntries: 100,
  });

  for (let i = 0; i < 6; i++) {
    const composed = await composeIdmlStories({
      source: baseIdml,
      replacements: [
        {
          storyId: 'batch_a',
          paragraphs: [
            { text: `Churn Heading ${i}`, paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
            { text: `Churn body ${i}`, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
          ],
        },
      ],
    });
    const snap = await boundedServerCache.getOrInspectIdml(composed.buffer, {
      fileId: `churn-${i}`,
      fileName: `churn-${i}.idml`,
    });
    assert.ok(Object.isFrozen(snap), 'Cached snapshot must be frozen/immutable');
    assert.ok(Object.isFrozen(snap.report), 'Cached IdmlInspectionReport must be frozen/immutable');
    assert.ok(
      boundedServerCache.getStats().idml.totalBytes <= byteCap,
      `Cache totalBytes (${boundedServerCache.getStats().idml.totalBytes}) exceeded cap (${byteCap})`
    );
  }
  assert.ok(boundedServerCache.getStats().idml.evictions >= 3, 'Distinct archive churn should trigger LRU evictions');

  // 3. writeDeterministicZip round-trip with non-ASCII path
  const customZip = writeDeterministicZip([
    { kind: 'uncompressed', path: 'mimetype', data: Buffer.from('text/plain', 'utf8'), compression: 'STORE' },
    { kind: 'uncompressed', path: 'notlar/çalışma.txt', data: Buffer.from('Türkçe içerik', 'utf8'), compression: 'DEFLATE' },
  ]);
  const loaded = await JSZip.loadAsync(customZip);
  assert.equal(await loaded.file('notlar/çalışma.txt')!.async('string'), 'Türkçe içerik');
});
