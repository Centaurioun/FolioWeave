import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
  withIdmlArchiveSessionScope,
  zipArchiveReaderHooks,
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

  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  let archiveLoadCalls = 0;
  zipArchiveReaderHooks.readZipArchive = ((...args: Parameters<typeof originalReadZipArchive>) => {
    archiveLoadCalls++;
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

  try {
    const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
      source,
      replacements,
    });
    const qc = await validateIssueCompositionOutput(source, result.buffer, replacements, {
      sourceSession,
      outputSession,
    });

    assert.equal(archiveLoadCalls, 2, `Expected 2 ZIP decompressions (1 source + 1 output), got ${archiveLoadCalls}`);
    assert.equal(qc.status, 'passed');
    assert.equal(qc.sourceSha256, sha256(source));
    assert.equal(qc.outputSha256, sha256(result.buffer));
    assert.deepEqual(qc.verifiedStories, ['u320']);

    // Standalone 3-arg validateIssueCompositionOutput should perform at most 2 decompressions (1 source + 1 output)
    archiveLoadCalls = 0;
    const standaloneQc = await validateIssueCompositionOutput(source, result.buffer, replacements);
    assert.equal(archiveLoadCalls, 2, `Expected 2 ZIP decompressions in standalone QC, got ${archiveLoadCalls}`);
    assert.deepEqual(standaloneQc, qc);

    // Determinism: calling composeIdmlStories again produces byte-identical IDML buffer
    const second = await composeIdmlStories({ source, replacements });
    assert.equal(second.buffer.equals(result.buffer), true);
    assert.equal(second.outputSha256, result.outputSha256);
  } finally {
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
  }
});

test('composeMultiFrameIdmlPackage performs 1 source and 1 output decompression and reuses spread page transforms', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceReport = await inspectIdmlBuffer(source, { fileId: 'mf-check', fileName: 'minimal.idml' });
  const targetStory = sourceReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const existingFrameId = targetStory.referencedByFrameIds[0]!;
  const existingFrame = sourceReport.textFrames.find((f) => f.frameId === existingFrameId)!;
  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  let archiveLoadCalls = 0;
  zipArchiveReaderHooks.readZipArchive = ((...args: Parameters<typeof originalReadZipArchive>) => {
    archiveLoadCalls++;
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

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

    assert.equal(archiveLoadCalls, 2, `Expected 2 ZIP decompressions in multi-frame compose, got ${archiveLoadCalls}`);
    assert.equal(composed.storyFlowStatus, 'verified-structural-chain');
    assert.deepEqual(composed.orderedFrameIds, [existingFrame.frameId, 'tf_cont_2']);
  } finally {
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
  }
});

test('compileDocxFidelity performs 1 DOCX ZIP unpack and 1 word/document.xml parse while preserving IR and tables', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const standaloneLedger = await buildDocxContentLedger(docxBuffer, {
    articleId: 'art-1',
    sourceFileId: 'file-1',
    fileName: 'complex.docx',
  });

  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  const originalParse = XMLParser.prototype.parse;
  let archiveLoadCalls = 0;
  let documentXmlParseCalls = 0;

  zipArchiveReaderHooks.readZipArchive = ((...args: Parameters<typeof originalReadZipArchive>) => {
    archiveLoadCalls++;
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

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

    assert.equal(archiveLoadCalls, 1, `Expected 1 DOCX ZIP unpack, got ${archiveLoadCalls}`);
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
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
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

test('composeOverflowSafeV1 performs exactly 2 IDML zipArchiveReaderHooks.readZipArchive calls (1 source + 1 output) with identical QC and deterministic bytes', async () => {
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

  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  const idmlLoadBuffers: Buffer[] = [];
  zipArchiveReaderHooks.readZipArchive = ((
    ...args: Parameters<typeof originalReadZipArchive>
  ) => {
    const firstArg = args[0];
    if (Buffer.isBuffer(firstArg) && !firstArg.equals(sourceDocxBytes)) {
      idmlLoadBuffers.push(firstArg);
    }
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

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
      `Expected exactly 2 IDML zipArchiveReaderHooks.readZipArchive calls (1 source + 1 output), got ${idmlLoadBuffers.length}`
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
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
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
  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  let archiveLoadCalls = 0;
  zipArchiveReaderHooks.readZipArchive = ((
    ...args: Parameters<typeof originalReadZipArchive>
  ) => {
    archiveLoadCalls++;
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

  try {
    const withSessions = await composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession,
    });
    assert.equal(
      archiveLoadCalls,
      1,
      `Expected 1 ZIP decompression (output only) when sourceSession is supplied, got ${archiveLoadCalls}`
    );
    assert.notEqual(withSessions.sourceSession, sourceSession, 'Must return an isolated verified projection of sourceSession');
    assert.equal(withSessions.sourceSession.sha256, sourceSession.sha256);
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

    archiveLoadCalls = 0;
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
      archiveLoadCalls,
      1,
      `Expected 1 ZIP decompression (output only) in composeMultiFrameIdmlFromOverflowLayoutWithSessions, got ${archiveLoadCalls}`
    );
    assert.notEqual(fromLayoutWithSessions.sourceSession, sourceSession, 'Must return an isolated verified projection of sourceSession');
    assert.equal(fromLayoutWithSessions.sourceSession.sha256, sourceSession.sha256);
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
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
  }
});

test('FW-STITCH-R92: supplied sourceSession mutations, forged objects, and looser security limits fail closed in multi-frame composition', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const baselineSession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-src',
    fileName: 'two-stories-with-orphan.idml',
  });

  const targetStory = baselineSession.report.stories.find(
    (s) => s.storyId === 'u320' && s.isActive && s.editSafety === 'safe-editable'
  )!;
  assert.ok(targetStory, 'Expected active editable story u320 in two-stories-with-orphan fixture');
  const existingFrame = baselineSession.report.textFrames.find(
    (f) => f.frameId === targetStory.referencedByFrameIds[0]
  )!;
  const spread = baselineSession.report.spreads.find((s) => s.spreadId === existingFrame.spreadId)!;
  const page = spread.pages.find((p) => p.pageId === existingFrame.pageId)!;

  const frames = [
    {
      frameId: existingFrame.frameId,
      spreadId: existingFrame.spreadId,
      pageId: existingFrame.pageId!,
      geometricBounds: [48, 36, 760, 553] as const,
    },
    {
      frameId: 'tf_r92_cont_2',
      spreadId: 'u_sp_r92_extra_1',
      pageId: 'u_pg_r92_extra_1',
      pageName: 'E1',
      pageBounds: [0, 0, 841.89, 595.28] as const,
      geometricBounds: [48, 36, 760, 553] as const,
    },
  ];
  const paragraphs = [
    { text: 'Bütünlük testi başlık: ŞĞÜÖÇİ', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { text: 'Yetim öykü baytları asla değiştirilmemelidir.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
  ];

  const frameWidthPt = Number((existingFrame.bounds!.right - existingFrame.bounds!.left).toFixed(4));
  const frameHeightPt = Number((existingFrame.bounds!.bottom - existingFrame.bounds!.top).toFixed(4));
  const pageWidthPt = Number((page.rawBounds!.right - page.rawBounds!.left).toFixed(4));
  const pageHeightPt = Number((page.rawBounds!.bottom - page.rawBounds!.top).toFixed(4));
  const layout = solveOverflowLayout({
    storyId: targetStory.storyId,
    blocks: [
      { sourceBlockId: 'r92-b1', orderIndex: 0, role: 'headline', text: paragraphs[0]!.text, styleName: null, headingLevel: null },
      { sourceBlockId: 'r92-b2', orderIndex: 1, role: 'body', text: paragraphs[1]!.text, styleName: null, headingLevel: null },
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
    existingTotalPageCount: baselineSession.report.counts.pages,
    pageBoundsPt: page.rawBounds!,
    planRevision: 1,
    sourceDocumentSha256: baselineSession.sha256,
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

  // 1. Exact FW-STITCH-R92 repro: replacing orphan Stories/Story_uc29.xml ('UYARI:' -> 'MUTATED:') in sourceSession.entries
  const mutatedEntrySession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-mut-entry',
    fileName: 'two-stories-with-orphan.idml',
  });
  const orphanEntry = mutatedEntrySession.entries.get('Stories/Story_uc29.xml');
  assert.ok(orphanEntry, 'Expected orphan Stories/Story_uc29.xml entry');
  const orphanXml = orphanEntry.buffer.toString('utf8');
  assert.ok(orphanXml.includes('UYARI:'), 'Expected orphan story fixture to contain UYARI:');
  const mutatedXml = orphanXml.replace('UYARI:', 'MUTATED:');
  (mutatedEntrySession.entries as Map<string, typeof orphanEntry>).set('Stories/Story_uc29.xml', {
    ...orphanEntry,
    buffer: Buffer.from(mutatedXml, 'utf8'),
  });
  assert.equal(mutatedEntrySession.sha256, sha256(source));

  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: mutatedEntrySession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );
  await assert.rejects(
    composeMultiFrameIdmlFromOverflowLayoutWithSessions(source, layout, {
      expectedStoryId: targetStory.storyId,
      expectedSourceDocumentSha256: baselineSession.sha256,
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      sourceSession: mutatedEntrySession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );

  // 2. In-place Buffer byte mutation on an untouched entry
  const inPlaceMutatedSession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-inplace',
    fileName: 'two-stories-with-orphan.idml',
  });
  const inPlaceOrphan = inPlaceMutatedSession.entries.get('Stories/Story_uc29.xml')!;
  inPlaceOrphan.buffer[0] = inPlaceOrphan.buffer[0]! ^ 0xff;
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: inPlaceMutatedSession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );

  // 3. Entry deletion from sourceSession.entries
  const deletedEntrySession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-delete',
    fileName: 'two-stories-with-orphan.idml',
  });
  (deletedEntrySession.entries as Map<string, unknown>).delete('Stories/Story_uc29.xml');
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: deletedEntrySession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );

  // 4. Structural index mutation (e.g., injecting a fake paragraph style ID)
  const mutatedIndexSession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-index',
    fileName: 'two-stories-with-orphan.idml',
  });
  (mutatedIndexSession.paragraphStyleIds as Set<string>).add('ParagraphStyle/Forged_Style');
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: mutatedIndexSession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );

  // 5. Forged plain-object session carrying matching sha256 (not produced by inspectIdmlArchiveSession)
  const forgedSession = {
    ...baselineSession,
    entries: new Map(baselineSession.entries),
  };
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: forgedSession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );
  await assert.rejects(
    composeMultiFrameIdmlFromOverflowLayoutWithSessions(source, layout, {
      expectedStoryId: targetStory.storyId,
      expectedSourceDocumentSha256: baselineSession.sha256,
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      sourceSession: forgedSession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );

  // 6. Session validated under looser ZipSecurityLimits than default composer limits
  const looseLimitSession = await inspectIdmlArchiveSession(source, {
    fileId: 'r92-loose',
    fileName: 'two-stories-with-orphan.idml',
    maxEntries: 5000,
  });
  await assert.rejects(
    composeMultiFrameIdmlPackageWithSessions({
      source,
      storyId: targetStory.storyId,
      paragraphs,
      frames,
      sourceSession: looseLimitSession,
    }),
    /ARCHIVE_SESSION_INTEGRITY_MISMATCH/
  );
});

test('composeOverflowSafeV1 executes exactly 2 IDML zipArchiveReaderHooks.readZipArchive calls via withIdmlArchiveSessionScope and preserves output SHA-256 and unchangedEntryCount', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const docxZip = new JSZip();
  docxZip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  docxZip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  docxZip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">İstanbul ve Iğdır Baskı Disiplini: ŞĞÜÖÇİ şğüöçı</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">Hazırlayan: Deniz Kaya</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">İstek kapsamlı IDML oturum önbelleği, aynı kaynak ve çıktı arşivlerinin gereksiz yere yeniden açılmasını önlerken deterministik bayt bütünlüğünü korur.</w:t></w:r></w:p>
    <w:sectPr/>
  </w:body>
</w:document>`
  );
  const sourceDocxBytes = await docxZip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-overflow-scope-1',
    sourceFileId: 'file-docx-scope-1',
    fileName: 'overflow-scope.docx',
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
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-overflow-scope-test',
    idmlSourceFileId: 'file-idml-scope-base',
    idmlSourceSha256: sha256(sourceIdmlBytes),
    planId: 'plan-overflow-scope-test',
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
        })),
        blocks: article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
    ],
    idempotencyKey: 'overflow-scope-regression-1',
  };
  const request: IssueCompositionRequest = {
    ...unsignedRequest,
    proposalDigest: await digestIssueCompositionProposal(unsignedRequest),
  };

  const sourceIdmlSha256 = sha256(sourceIdmlBytes);
  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  const loadedIdmlHashes: string[] = [];

  zipArchiveReaderHooks.readZipArchive = ((...args: Parameters<typeof originalReadZipArchive>) => {
    const [buffer, limits] = args;
    if (limits.archiveLabel === 'IDML') {
      loadedIdmlHashes.push(sha256(buffer));
    }
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

  try {
    const first = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes,
      article,
      sourceDocxBytes,
    });

    assert.equal(
      loadedIdmlHashes.length,
      2,
      `Expected exactly 2 IDML zipArchiveReaderHooks.readZipArchive calls (1 source + 1 output), got ${loadedIdmlHashes.length}`
    );
    assert.deepEqual(loadedIdmlHashes, [sourceIdmlSha256, first.outputSha256]);
    assert.equal(first.structuralValidationReport.status, 'passed');
    assert.equal(first.structuralValidationReport.nativeLayoutVerified, false);

    // Determinism & scope cleanup: a second call performs its own 2 IDML decompressions and produces identical bytes
    loadedIdmlHashes.length = 0;
    const second = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes,
      article,
      sourceDocxBytes,
    });
    assert.equal(loadedIdmlHashes.length, 2, `Expected 2 fresh IDML decompressions in second scope, got ${loadedIdmlHashes.length}`);
    assert.equal(second.buffer.equals(first.buffer), true);
    assert.equal(second.outputSha256, first.outputSha256);
    assert.equal(
      second.structuralValidationReport.unchangedEntryCount,
      first.structuralValidationReport.unchangedEntryCount
    );

    // Verify unchangedEntryCount matches standalone validateIssueCompositionOutput
    const standaloneQc = await validateIssueCompositionOutput(
      sourceIdmlBytes,
      first.buffer,
      [
        {
          storyId: 'u201',
          paragraphs: article.segments.map((segment) => ({
            text: segment.text,
            paragraphStyleId: styleForRole(segment.role),
          })),
        },
      ],
      { allowLayoutSpreadChanges: true }
    );
    assert.equal(first.structuralValidationReport.unchangedEntryCount, standaloneQc.unchangedEntryCount);
  } finally {
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
  }
});

test('withIdmlArchiveSessionScope isolates concurrent scopes, clears on resolve/reject, and keys by exact SHA-256 and ZipSecurityLimits', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  // Create a 1-byte distinct valid IDML (mutating a non-structural story XML comment)
  const mutatedZip = await JSZip.loadAsync(source);
  const storyPath = Object.keys(mutatedZip.files).find((name) => name.startsWith('Stories/') && name.endsWith('.xml'))!;
  const storyText = await mutatedZip.file(storyPath)!.async('string');
  mutatedZip.file(storyPath, `${storyText} `);
  const mutatedSource = await mutatedZip.generateAsync({ type: 'nodebuffer' });
  assert.notEqual(sha256(source), sha256(mutatedSource));

  const originalReadZipArchive = zipArchiveReaderHooks.readZipArchive;
  let archiveLoadCalls = 0;
  zipArchiveReaderHooks.readZipArchive = ((...args: Parameters<typeof originalReadZipArchive>) => {
    archiveLoadCalls++;
    return originalReadZipArchive(...args);
  }) as typeof originalReadZipArchive;

  try {
    // 1. Outside any scope, there is zero global caching
    archiveLoadCalls = 0;
    await inspectIdmlArchiveSession(source, { fileId: 'unscoped-1', fileName: 'a.idml' });
    await inspectIdmlArchiveSession(source, { fileId: 'unscoped-2', fileName: 'b.idml' });
    assert.equal(archiveLoadCalls, 2, 'Outside withIdmlArchiveSessionScope, each call must decompress independently');

    // 2. Inside a scope, repeated calls with matching SHA-256 & limits hit cache while preserving report metadata
    archiveLoadCalls = 0;
    await withIdmlArchiveSessionScope(async () => {
      const s1 = await inspectIdmlArchiveSession(source, { fileId: 'scoped-1', fileName: 'first.idml', isSampleData: false });
      const s2 = await inspectIdmlArchiveSession(source, { fileId: 'scoped-1', fileName: 'first.idml', isSampleData: false });
      const r3 = await inspectIdmlBuffer(source, { fileId: 'scoped-3', fileName: 'third.idml', isSampleData: true });
      assert.equal(archiveLoadCalls, 1, 'Expected single zipArchiveReaderHooks.readZipArchive within scope for identical buffer & limits');
      assert.notEqual(s1, s2, 'Cache hits must return isolated session projections');
      assert.notEqual(
        s1.entries.get('designmap.xml')?.buffer,
        s2.entries.get('designmap.xml')?.buffer,
        'Cache hits must not share mutable ZIP entry buffers with consumers'
      );
      assert.equal(
        s1.entries.get('designmap.xml')?.buffer.equals(s2.entries.get('designmap.xml')?.buffer ?? Buffer.alloc(0)),
        true,
        'Isolated cache projections must retain the validated ZIP entry bytes'
      );
      assert.equal(r3.fileId, 'scoped-3');
      assert.equal(r3.fileName, 'third.idml');
      assert.equal(r3.isSampleData, true);
      assert.equal(s1.report.fileId, 'scoped-1', 'Cached session report must not be mutated in place');
    });

    // 3. After scope resolves, cached sessions are discarded
    archiveLoadCalls = 0;
    await inspectIdmlArchiveSession(source, { fileId: 'post-resolve', fileName: 'post.idml' });
    assert.equal(archiveLoadCalls, 1, 'Session must be discarded once withIdmlArchiveSessionScope resolves');

    // 4. After scope rejects, cached sessions are discarded
    archiveLoadCalls = 0;
    await assert.rejects(
      withIdmlArchiveSessionScope(async () => {
        await inspectIdmlArchiveSession(source, { fileId: 'reject-1', fileName: 'reject.idml' });
        assert.equal(archiveLoadCalls, 1);
        throw new Error('SIMULATED_SCOPE_FAILURE');
      }),
      /SIMULATED_SCOPE_FAILURE/
    );
    await withIdmlArchiveSessionScope(async () => {
      await inspectIdmlArchiveSession(source, { fileId: 'after-reject', fileName: 'after-reject.idml' });
    });
    assert.equal(archiveLoadCalls, 2, 'Session must be discarded when withIdmlArchiveSessionScope rejects');

    // 5. Concurrent async scopes remain strictly isolated
    archiveLoadCalls = 0;
    await Promise.all([
      withIdmlArchiveSessionScope(async () => {
        await inspectIdmlArchiveSession(source, { fileId: 'conc-a-1', fileName: 'a.idml' });
        await new Promise((resolve) => setTimeout(resolve, 15));
        await inspectIdmlArchiveSession(source, { fileId: 'conc-a-2', fileName: 'a.idml' });
      }),
      withIdmlArchiveSessionScope(async () => {
        await inspectIdmlArchiveSession(source, { fileId: 'conc-b-1', fileName: 'b.idml' });
        await new Promise((resolve) => setTimeout(resolve, 15));
        await inspectIdmlArchiveSession(source, { fileId: 'conc-b-2', fileName: 'b.idml' });
      }),
    ]);
    assert.equal(archiveLoadCalls, 2, 'Two concurrent scopes must each perform 1 isolated archive read (2 total)');

    // 6. Distinct buffer bytes force fresh validation within the same scope
    archiveLoadCalls = 0;
    await withIdmlArchiveSessionScope(async () => {
      const s1 = await inspectIdmlArchiveSession(source, { fileId: 'orig', fileName: 'orig.idml' });
      const s2 = await inspectIdmlArchiveSession(mutatedSource, { fileId: 'mut', fileName: 'mut.idml' });
      assert.equal(archiveLoadCalls, 2, 'Any byte change must produce a new SHA-256 cache key');
      assert.notEqual(s1.sha256, s2.sha256);
    });

    // 7. Stricter ZipSecurityLimits never reuse a session validated under looser limits
    archiveLoadCalls = 0;
    await withIdmlArchiveSessionScope(async () => {
      await inspectIdmlArchiveSession(source, { fileId: 'loose', fileName: 'loose.idml' });
      assert.equal(archiveLoadCalls, 1);

      // Different valid limits must miss cache and re-validate
      await inspectIdmlArchiveSession(source, {
        fileId: 'different-valid',
        fileName: 'different.idml',
        maxEntries: 500,
      });
      assert.equal(archiveLoadCalls, 2, 'Different ZipSecurityLimits must not reuse a cached session');

      await inspectIdmlArchiveSession(source, {
        fileId: 'third-cache-key',
        fileName: 'third.idml',
        maxEntries: 499,
      });
      assert.equal(archiveLoadCalls, 3, 'A scope may validate a third archive key without caching it');
      await inspectIdmlArchiveSession(source, {
        fileId: 'third-cache-key-again',
        fileName: 'third-again.idml',
        maxEntries: 499,
      });
      assert.equal(archiveLoadCalls, 4, 'The two-session cache cap must not retain a third key');

      // Stricter limit that violates archive size/entry count must fail closed (never reuse looser cached session)
      await assert.rejects(
        inspectIdmlArchiveSession(source, {
          fileId: 'strict-entries',
          fileName: 'strict.idml',
          maxEntries: 1,
        }),
        /GIRIS_SINIRI_ASILDI/
      );
      await assert.rejects(
        inspectIdmlArchiveSession(source, {
          fileId: 'strict-uncompressed',
          fileName: 'strict.idml',
          maxUncompressedBytes: 64,
        }),
        /GIRIS_ACILMIS_BOYUT_ASILDI|TOPLAM_ACILMIS_BOYUT_ASILDI/
      );
    });
  } finally {
    zipArchiveReaderHooks.readZipArchive = originalReadZipArchive;
  }
});
