import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
} from '../packages/idml-core/src/index.ts';
import {
  composeIdmlStories,
  composeIdmlStoriesWithSessions,
  composeMultiFrameIdmlFromOverflowLayout,
  composeMultiFrameIdmlFromOverflowLayoutWithSessions,
  composeMultiFrameIdmlPackage,
  composeMultiFrameIdmlPackageWithSessions,
} from '../packages/idml-core/src/composer/index.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../packages/story-flow/src/index.ts';
import {
  computeDocxLossReportDigest,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import {
  composeOverflowSafeV1,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Parses the raw ZIP Central Directory and returns compression method per entry path.
 * Method 0 = STORE, Method 8 = DEFLATE.
 */
function readZipCompressionMethods(zipBuffer: Buffer): Map<string, number> {
  const minEocdOffset = Math.max(0, zipBuffer.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'EOCD signature not found in ZIP');

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const methods = new Map<string, number>();
  let offset = cdOffset;
  for (let i = 0; i < totalEntries && offset + 46 <= cdOffset + cdSize; i++) {
    assert.equal(zipBuffer.readUInt32LE(offset), 0x02014b50, 'Central directory signature mismatch');
    const compressionMethod = zipBuffer.readUInt16LE(offset + 10);
    const nameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const name = zipBuffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    methods.set(name, compressionMethod);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return methods;
}

test('combined composeIdmlStoriesWithSessions + validateIssueCompositionOutput performs 1 source and 1 output decompression', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const replacements = [
    {
      storyId: 'u320',
      paragraphs: [
        {
          text: 'Iğdır ve İstanbul ekseninde Türkçe başlık: ŞĞÜÖÇİ şğüöçı',
          paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        },
        {
          text: 'İkinci paragraf sınırları ve içerik bütünlüğü korunur.',
          paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        },
      ],
    },
  ];

  const originalLoadAsync = JSZip.loadAsync;
  let loadAsyncCalls = 0;
  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  try {
    const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
      source,
      replacements,
    });
    const qc = await validateIssueCompositionOutput(source, result.buffer, replacements, {
      sourceSession,
      outputSession,
    });

    assert.equal(loadAsyncCalls, 2, `Expected 2 ZIP decompressions (1 source + 1 output), got ${loadAsyncCalls}`);
    assert.equal(qc.status, 'passed');
    assert.equal(qc.sourceSha256, sha256(source));
    assert.equal(qc.outputSha256, sha256(result.buffer));
    assert.deepEqual(qc.verifiedStories, ['u320']);

    // Standalone 3-arg validateIssueCompositionOutput should perform at most 2 decompressions (1 source + 1 output)
    loadAsyncCalls = 0;
    const standaloneQc = await validateIssueCompositionOutput(source, result.buffer, replacements);
    assert.equal(loadAsyncCalls, 2, `Expected 2 ZIP decompressions in standalone QC, got ${loadAsyncCalls}`);
    assert.deepEqual(standaloneQc, qc);

    // Determinism: calling composeIdmlStories again produces byte-identical IDML buffer
    const second = await composeIdmlStories({ source, replacements });
    assert.equal(second.buffer.equals(result.buffer), true);
    assert.equal(second.outputSha256, result.outputSha256);
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
  }
});

test('composeMultiFrameIdmlPackage performs 1 source and 1 output decompression and reuses spread page transforms', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceReport = await inspectIdmlBuffer(source, { fileId: 'mf-check', fileName: 'minimal.idml' });
  const targetStory = sourceReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const existingFrameId = targetStory.referencedByFrameIds[0]!;
  const existingFrame = sourceReport.textFrames.find((f) => f.frameId === existingFrameId)!;
  const originalLoadAsync = JSZip.loadAsync;
  let loadAsyncCalls = 0;
  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  try {
    const composed = await composeMultiFrameIdmlPackage({
      source,
      storyId: targetStory.storyId,
      paragraphs: [
        { text: 'Çoklu çerçeve başlık: Çağdaş Tipografi', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        { text: 'İkinci çerçeveye akan gövde metni: şğüöçı İ.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
      frames: [
        {
          frameId: existingFrame.frameId,
          spreadId: existingFrame.spreadId,
          pageId: existingFrame.pageId!,
          geometricBounds: [48, 36, 760, 553],
        },
        {
          frameId: 'tf_cont_2',
          spreadId: 'u_sp_extra_1',
          pageId: 'u_pg_extra_1',
          pageName: 'E1',
          pageBounds: [0, 0, 841.89, 595.28],
          geometricBounds: [48, 36, 760, 553],
        },
      ],
    });

    assert.equal(loadAsyncCalls, 2, `Expected 2 ZIP decompressions in multi-frame compose, got ${loadAsyncCalls}`);
    assert.equal(composed.storyFlowStatus, 'verified-structural-chain');
    assert.deepEqual(composed.orderedFrameIds, [existingFrame.frameId, 'tf_cont_2']);
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
  }
});

test('compileDocxFidelity performs 1 DOCX ZIP unpack and 1 word/document.xml parse while preserving IR and tables', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const standaloneLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: 'art-1',
    sourceFileId: 'file-1',
    fileName: 'complex.docx',
  });

  const originalLoadAsync = JSZip.loadAsync;
  const originalParse = XMLParser.prototype.parse;
  let loadAsyncCalls = 0;
  let documentXmlParseCalls = 0;

  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  XMLParser.prototype.parse = function (xmlData: string | Buffer, ...rest: unknown[]) {
    const text = typeof xmlData === 'string' ? xmlData : xmlData.toString('utf8');
    if (text.includes('<w:document') || text.includes('<w:body')) {
      documentXmlParseCalls++;
    }
    return (originalParse as (data: string | Buffer, ...args: unknown[]) => unknown).call(this, xmlData, ...rest);
  };

  try {
    const compiled = await compileDocxFidelity(docxBuffer, {
      articleId: 'art-1',
      sourceFileId: 'file-1',
      fileName: 'complex.docx',
    });

    assert.equal(loadAsyncCalls, 1, `Expected 1 DOCX ZIP unpack, got ${loadAsyncCalls}`);
    assert.equal(documentXmlParseCalls, 1, `Expected 1 word/document.xml parse, got ${documentXmlParseCalls}`);
    assert.equal(compiled.ir.source.sha256, standaloneLedger.fingerprints.sourceBytesSha256);
    assert.equal(compiled.ir.fingerprints.sourceBytesSha256, standaloneLedger.fingerprints.sourceBytesSha256);
    assert.equal(compiled.ir.fingerprints.sourceTextSha256, standaloneLedger.fingerprints.sourceTextSha256);
    assert.equal(compiled.ir.blocks.length, standaloneLedger.blocks.length);

    // Verify block ordering and table XML extraction are preserved
    for (let i = 0; i < compiled.ir.blocks.length; i++) {
      assert.equal(compiled.ir.blocks[i]!.sourceOrder, standaloneLedger.blocks[i]!.sourceOrder);
    }
    const tableBlocks = compiled.ir.blocks.filter((b) => b.kind === 'table');
    assert.ok(tableBlocks.length > 0, 'Expected at least one table block in complex-article fixture');
    for (const tbl of tableBlocks) {
      assert.ok(tbl.table.rows.length > 0, 'Expected parsed table rows');
    }
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
    XMLParser.prototype.parse = originalParse;
  }
});

test('buildIssueProductionOutput stores nested IDML/DOCX with STORE, compresses JSON with DEFLATE, preserves SHA-256 and determinism', async () => {
  const layoutBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const docxA = await buildSyntheticDocxBuffer('simple-article');
  const docxB = await buildSyntheticDocxBuffer('complex-article');

  const projectId = 'proj-store-test';
  const layoutFileId = 'layout-file-1';
  const layoutReport = await inspectIdmlBuffer(layoutBytes, {
    fileId: layoutFileId,
    fileName: 'issue.idml',
    isSampleData: true,
  });
  const layoutFile: UploadedFileRecord = {
    fileId: layoutFileId,
    projectId,
    originalName: 'issue.idml',
    sanitizedName: 'issue.idml',
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: layoutBytes.byteLength,
    sha256: sha256(layoutBytes),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    isSampleData: true,
    proofKind: 'approximate-idml-preview',
  };

  const articleA = await parseDocxBuffer(docxA, {
    articleId: 'art-a',
    sourceFileId: 'docx-file-a',
    fileName: 'a.docx',
    isSampleData: true,
  });
  const articleB = await parseDocxBuffer(docxB, {
    articleId: 'art-b',
    sourceFileId: 'docx-file-b',
    fileName: 'b.docx',
    isSampleData: true,
  });

  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-store-test',
    projectId,
    publicationId: 'pub-store-test',
    issueTitle: 'Store Compression Test Issue',
    issueNumber: 'SAYI-42',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved',
    targetPageBudget: 2,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
    articles: [
      {
        articleId: articleA.articleId,
        position: 1,
        sectionLabel: 'Kapak',
        archetypeCandidates: ['essay'],
        estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' },
        locked: false,
        reviewRequired: false,
        targetIssueFileId: layoutFileId,
        targetStoryId: 'u201',
        bindingStatus: 'confirmed',
      },
      {
        articleId: articleB.articleId,
        position: 2,
        sectionLabel: 'Dosya',
        archetypeCandidates: ['essay'],
        estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' },
        locked: false,
        reviewRequired: false,
        targetIssueFileId: layoutFileId,
        targetStoryId: 'u201',
        bindingStatus: 'confirmed',
      },
    ],
  };

  const sourceDocxBytesByFileId = new Map<string, Buffer>([
    ['docx-file-a', docxA],
    ['docx-file-b', docxB],
  ]);

  const first = await buildIssueProductionOutput({
    projectId,
    plan,
    layoutFile,
    layoutBytes,
    layoutReport,
    articles: [articleA, articleB],
    sourceDocxBytesByFileId,
  });
  const second = await buildIssueProductionOutput({
    projectId,
    plan,
    layoutFile,
    layoutBytes,
    layoutReport,
    articles: [articleA, articleB],
    sourceDocxBytesByFileId,
  });

  // Byte-deterministic across repeated runs
  assert.equal(first.bytes.equals(second.bytes), true);
  assert.equal(first.sha256, second.sha256);

  // Verify ZIP compression methods directly from Central Directory
  const methods = readZipCompressionMethods(first.bytes);
  assert.equal(methods.get('sources/layout.idml'), 0, 'sources/layout.idml must use STORE (method 0)');
  assert.equal(methods.get('manifest.json'), 8, 'manifest.json must use DEFLATE (method 8)');

  const docxPaths = [...methods.keys()].filter((p) => p.startsWith('sources/article-') && p.endsWith('.docx'));
  assert.equal(docxPaths.length, 2);
  for (const p of docxPaths) {
    assert.equal(methods.get(p), 0, `${p} must use STORE (method 0)`);
  }

  const editorialPaths = [...methods.keys()].filter((p) => p.startsWith('editorial/') && p.endsWith('.json'));
  assert.equal(editorialPaths.length, 2);
  for (const p of editorialPaths) {
    assert.equal(methods.get(p), 8, `${p} must use DEFLATE (method 8)`);
  }

  // Verify exact uncompressed payload bytes & SHA-256 hashes
  const unzipped = await JSZip.loadAsync(first.bytes);
  const extractedLayout = await unzipped.file('sources/layout.idml')!.async('nodebuffer');
  assert.equal(extractedLayout.equals(layoutBytes), true);
  assert.equal(sha256(extractedLayout), layoutFile.sha256);

  const extractedDocxHashes = new Set<string>();
  for (const p of docxPaths) {
    const buf = await unzipped.file(p)!.async('nodebuffer');
    extractedDocxHashes.add(sha256(buf));
  }
  assert.equal(extractedDocxHashes.has(sha256(docxA)), true);
  assert.equal(extractedDocxHashes.has(sha256(docxB)), true);
});

test('security invariants: .rels XXE, orphan story uc29, and mismatched ValidatedArchiveSession fail closed', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');

  // 1. Orphan story uc29 guard
  await assert.rejects(
    composeIdmlStories({
      source,
      replacements: [
        {
          storyId: 'uc29',
          paragraphs: [{ text: 'Yetim öyküye yazılamaz', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        },
      ],
    }),
    /not an active editable document Story/
  );

  // 2. .rels entry containing <!ENTITY must fail closed in inspectIdmlArchiveSession and QC
  const zip = await JSZip.loadAsync(source);
  zip.file(
    'META-INF/evil.rels',
    '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Relationships/>'
  );
  const evilIdml = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    inspectIdmlArchiveSession(evilIdml, { fileId: 'evil', fileName: 'evil.idml' }),
    /GUVENLIK_IHLALI_XXE/
  );

  // 3. Mismatched ValidatedArchiveSession SHA-256 fails closed in composeIdmlStories and QC
  const session = await inspectIdmlArchiveSession(source, { fileId: 'src', fileName: 'source.idml' });
  const composed = await composeIdmlStories({
    source,
    replacements: [
      {
        storyId: 'u320',
        paragraphs: [{ text: 'Farklı içerik', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
      },
    ],
  });

  await assert.rejects(
    composeIdmlStories({
      source: composed.buffer,
      sourceSession: session,
      replacements: [
        {
          storyId: 'u320',
          paragraphs: [{ text: 'Test', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        },
      ],
    }),
    /ARCHIVE_SESSION_SHA256_MISMATCH/
  );

  await assert.rejects(
    validateIssueCompositionOutput(
      source,
      composed.buffer,
      [{ storyId: 'u320', paragraphs: [{ text: 'Farklı içerik', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }] }],
      { sourceSession: session, outputSession: session }
    ),
    /QC_OUTPUT_SESSION_SHA256_MISMATCH/
  );
});

test('composeOverflowSafeV1 performs exactly 2 IDML JSZip.loadAsync calls (1 source + 1 output) with identical QC and deterministic bytes', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceDocxBytes = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-overflow-session-reuse',
    sourceFileId: 'file-docx-overflow-session-reuse',
    fileName: 'simple-article.docx',
  });
  const compiled = await compileDocxFidelity(sourceDocxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'composition-source.docx',
  });

  const styleForRole = (role: string): string => {
    if (role === 'headline' || role === 'heading') return 'ParagraphStyle/Baslik_Ana';
    if (role === 'subtitle' || role === 'byline' || role === 'lead' || role === 'pullQuote') {
      return 'ParagraphStyle/Spot_Giris';
    }
    return 'ParagraphStyle/Govde_Metin';
  };
  const roles = [...new Set(article.segments.map((segment) => segment.role))];
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-overflow-session-reuse',
    idmlSourceFileId: 'file-idml-overflow-base',
    idmlSourceSha256: sha256(sourceIdmlBytes),
    planId: 'plan-overflow-session-reuse',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [
      {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId: 'u201',
        lossReportDigest: computeDocxLossReportDigest(compiled.lossReport),
        roleStyleMappings: roles.map((role) => ({
          role,
          paragraphStyleId: styleForRole(role),
          characterStyleId: 'CharacterStyle/Vurgu_Italik',
        })),
        blocks: article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
    ],
    idempotencyKey: 'overflow-session-reuse-1',
  };
  const request: IssueCompositionRequest = {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  };

  const originalLoadAsync = JSZip.loadAsync;
  const idmlLoadBuffers: Buffer[] = [];
  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    const firstArg = args[0];
    if (Buffer.isBuffer(firstArg) && !firstArg.equals(sourceDocxBytes)) {
      idmlLoadBuffers.push(firstArg);
    }
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  try {
    const first = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes,
      article,
      sourceDocxBytes,
    });

    assert.equal(
      idmlLoadBuffers.length,
      2,
      `Expected exactly 2 IDML JSZip.loadAsync calls (1 source + 1 output), got ${idmlLoadBuffers.length}`
    );
    assert.equal(idmlLoadBuffers[0]!.equals(sourceIdmlBytes), true, 'First IDML load must be source archive');
    assert.equal(idmlLoadBuffers[1]!.equals(first.buffer), true, 'Second IDML load must be composed output archive');
    assert.equal(first.structuralValidationReport.status, 'passed');
    assert.equal(first.structuralValidationReport.sourceSha256, sha256(sourceIdmlBytes));
    assert.equal(first.structuralValidationReport.outputSha256, sha256(first.buffer));
    assert.equal(first.structuralValidationReport.nativeLayoutVerified, false);

    // Determinism & standalone QC parity
    idmlLoadBuffers.length = 0;
    const second = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes,
      article,
      sourceDocxBytes,
    });
    assert.equal(idmlLoadBuffers.length, 2);
    assert.equal(second.buffer.equals(first.buffer), true);
    assert.equal(second.outputSha256, first.outputSha256);
    assert.deepEqual(second.structuralValidationReport, first.structuralValidationReport);

    const validatedCompiled = await validateAndResolveCompiledArticle({
      article,
      sourceDocxBytes,
      requested: request.articles[0]!,
      capabilities: request.capabilities,
    });
    const standaloneQc = await validateIssueCompositionOutput(
      sourceIdmlBytes,
      first.buffer,
      [
        {
          storyId: 'u201',
          paragraphs: validatedCompiled.paragraphs,
        },
      ],
      { allowLayoutSpreadChanges: true }
    );
    assert.equal(first.structuralValidationReport.unchangedEntryCount, standaloneQc.unchangedEntryCount);
    assert.equal(first.structuralValidationReport.outputSha256, standaloneQc.outputSha256);
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
  }
});

test('composeMultiFrameIdmlPackageWithSessions and composeMultiFrameIdmlFromOverflowLayoutWithSessions reuse valid sourceSession and reject mismatched sourceSession with ARCHIVE_SESSION_SHA256_MISMATCH', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const otherSource = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const sourceSession = await inspectIdmlArchiveSession(source, {
    fileId: 'mf-src',
    fileName: 'minimal.idml',
  });
  const mismatchedSession = await inspectIdmlArchiveSession(otherSource, {
    fileId: 'mf-other',
    fileName: 'other.idml',
  });

  const targetStory = sourceSession.report.stories.find(
    (s) => s.isActive && s.editSafety === 'safe-editable'
  )!;
  const existingFrame = sourceSession.report.textFrames.find(
    (f) => f.frameId === targetStory.referencedByFrameIds[0]
  )!;
  const spread = sourceSession.report.spreads.find((s) => s.spreadId === existingFrame.spreadId)!;
  const page = spread.pages.find((p) => p.pageId === existingFrame.pageId)!;

  const frames = [
    {
      frameId: existingFrame.frameId,
      spreadId: existingFrame.spreadId,
      pageId: existingFrame.pageId!,
      geometricBounds: [48, 36, 760, 553] as const,
    },
    {
      frameId: 'tf_cont_session_2',
      spreadId: 'u_sp_session_extra_1',
      pageId: 'u_pg_session_extra_1',
      pageName: 'E1',
      pageBounds: [0, 0, 841.89, 595.28] as const,
      geometricBounds: [48, 36, 760, 553] as const,
    },
  ];
  const paragraphs = [
    { text: 'Oturum paylaşımı başlık: ŞĞÜÖÇİ', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { text: 'Çoklu çerçeve gövde metni: şğüöçı İ.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
  ];

  // 1. Mismatched sourceSession fails closed in composeMultiFrameIdmlPackageWithSessions
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: mismatchedSession,
    }),
    /ARCHIVE_SESSION_SHA256_MISMATCH/
  );

  // 2. Valid sourceSession avoids source decompression (1 output decompression only)
  const originalLoadAsync = JSZip.loadAsync;
  let loadAsyncCalls = 0;
  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  try {
    const withSessions = await composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession,
    });
    assert.equal(
      loadAsyncCalls,
      1,
      `Expected 1 ZIP decompression (output only) when sourceSession is supplied, got ${loadAsyncCalls}`
    );
    assert.equal(withSessions.sourceSession, sourceSession);
    assert.equal(withSessions.outputSession.sha256, withSessions.result.outputSha256);

    // 3. Overflow layout helper: mismatched sourceSession fails closed, valid sourceSession reuses session
    const frameWidthPt = Number((existingFrame.bounds!.right - existingFrame.bounds!.left).toFixed(4));
    const frameHeightPt = Number((existingFrame.bounds!.bottom - existingFrame.bounds!.top).toFixed(4));
    const pageWidthPt = Number((page.rawBounds!.right - page.rawBounds!.left).toFixed(4));
    const pageHeightPt = Number((page.rawBounds!.bottom - page.rawBounds!.top).toFixed(4));
    const layout = solveOverflowLayout({
      storyId: targetStory.storyId,
      blocks: [
        { sourceBlockId: 'b1', orderIndex: 0, role: 'headline', text: paragraphs[0]!.text, styleName: null, headingLevel: null },
        { sourceBlockId: 'b2', orderIndex: 1, role: 'body', text: paragraphs[1]!.text, styleName: null, headingLevel: null },
      ],
      initialFrames: [
        {
          frameId: existingFrame.frameId,
          pageIndex: 0,
          pageId: existingFrame.pageId!,
          spreadId: existingFrame.spreadId,
          widthPt: frameWidthPt,
          heightPt: frameHeightPt,
          columnCount: existingFrame.columnCount ?? 1,
          columnGutterPt: 0,
          topPt: existingFrame.bounds!.top,
          leftPt: existingFrame.bounds!.left,
          pageBoundsPt: page.rawBounds!,
        },
      ],
      typography: {
        ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        fontSizePt: 10,
        leadingPt: 14,
        marginsPt: { top: 56, right: 56, bottom: 56, left: 56 },
        paragraphSpaceAfterPt: 6,
        avgCharWidthRatio: 0.56,
      },
      existingTotalPageCount: sourceSession.report.counts.pages,
      pageBoundsPt: page.rawBounds!,
      planRevision: 1,
      sourceDocumentSha256: sourceSession.sha256,
      policy: {
        allowFrameExpansion: false,
        allowPageExpansion: true,
        maxContinuationFrames: 0,
        maxContinuationPages: 5,
        targetPageBudget: 6,
        templatePageGeometry: {
          pageWidthPt,
          pageHeightPt,
          frameWidthPt,
          frameHeightPt,
          columnCount: existingFrame.columnCount ?? 1,
          columnGutterPt: 0,
        },
      },
    });
    assert.equal(layout.status, 'fit');

    await assert.rejects(
      composeMultiFrameIdmlFromOverflowLayoutWithSessions(source, layout, {
        expectedStoryId: targetStory.storyId,
        expectedSourceDocumentSha256: sourceSession.sha256,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        sourceSession: mismatchedSession,
      }),
      /ARCHIVE_SESSION_SHA256_MISMATCH/
    );

    loadAsyncCalls = 0;
    const fromLayoutWithSessions = await composeMultiFrameIdmlFromOverflowLayoutWithSessions(
      source,
      layout,
      {
        expectedStoryId: targetStory.storyId,
        expectedSourceDocumentSha256: sourceSession.sha256,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        sourceSession,
      }
    );
    assert.equal(
      loadAsyncCalls,
      1,
      `Expected 1 ZIP decompression (output only) in composeMultiFrameIdmlFromOverflowLayoutWithSessions, got ${loadAsyncCalls}`
    );
    assert.equal(fromLayoutWithSessions.sourceSession, sourceSession);
    assert.equal(
      fromLayoutWithSessions.outputSession.sha256,
      fromLayoutWithSessions.result.outputSha256
    );

    // Backward-compatible wrapper produces byte-identical output
    const fromLayoutPlain = await composeMultiFrameIdmlFromOverflowLayout(source, layout, {
      expectedStoryId: targetStory.storyId,
      expectedSourceDocumentSha256: sourceSession.sha256,
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    });
    assert.equal(fromLayoutPlain.buffer.equals(fromLayoutWithSessions.result.buffer), true);
    assert.equal(fromLayoutPlain.outputSha256, fromLayoutWithSessions.result.outputSha256);
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
  }
});
