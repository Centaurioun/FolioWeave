import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import JSZip from 'jszip';
import {
  createSafeXmlParser,
  decodeAndValidateXmlDocument,
  getXmlSecurityGateMetrics,
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
  isValidatedXmlDocument,
  resetXmlSecurityGateMetrics,
  scanArchiveXmlDocuments,
  validateXmlSecurity,
} from '../packages/idml-core/src/index.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

/**
 * Builds a synthetic 400-story IDML archive (~16.20 MiB UTF-8 of Turkish editorial XML)
 * with valid designmap.xml, Spreads/Spread_u1.xml, Resources/Styles.xml, and 400 Stories/*.xml entries.
 */
async function build400StorySyntheticIdml(): Promise<{
  buffer: Buffer;
  storyBuffers: Buffer[];
  totalStoryUtf8Bytes: number;
  xmlEntryCount: number;
}> {
  const storyCount = 400;
  // ~40.5 KiB UTF-8 per story -> 400 * ~40.5 KiB ≈ 16.20 MiB UTF-8
  const turkishSentence =
    'İstanbul ve Ankara arasındaki çağdaş mimari tartışmaları, ışık, gölge, şeffaflık, özgünlük ve şehir ölçeği üzerine kurulur. ';
  const paragraphBody = turkishSentence.repeat(48);
  const paragraphXml = `    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>${paragraphBody}</Content><Br/></CharacterStyleRange></ParagraphStyleRange>\n`;
  const repeatedParagraphs = paragraphXml.repeat(6);

  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });

  const storyRefs: string[] = [];
  const textFramesXml: string[] = [];
  const storyBuffers: Buffer[] = [];
  let totalStoryUtf8Bytes = 0;

  for (let idx = 0; idx < storyCount; idx += 1) {
    const storyId = `uStory${idx}`;
    const storyPath = `Stories/Story_${storyId}.xml`;
    storyRefs.push(`  <idPkg:Story src="${storyPath}"/>`);
    textFramesXml.push(
      `      <TextFrame Self="tf_${idx}" ParentStory="${storyId}" ItemTransform="1 0 0 1 0 0" GeometricBounds="0 0 100 100"/>`,
    );
    const storyXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${storyId}" StoryTitle="Öykü ${idx}">
    <StoryPreference OpticalMarginAlignment="false"/>
${repeatedParagraphs}  </Story>
</idPkg:Story>`;
    const storyBuf = Buffer.from(storyXml, 'utf8');
    storyBuffers.push(storyBuf);
    totalStoryUtf8Bytes += storyBuf.byteLength;
    zip.file(storyPath, storyBuf);
  }

  const designmapXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u1.xml"/>
${storyRefs.join('\n')}
</Document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="rpsg">
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="10"/>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="rcsg">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="[No character style]"/>
  </RootCharacterStyleGroup>
</idPkg:Styles>`;

  const spreadXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="uSpread1" ItemTransform="1 0 0 1 0 0">
    <Page Self="uPage1" Name="1" GeometricBounds="0 0 800 600" ItemTransform="1 0 0 1 0 0"/>
${textFramesXml.join('\n')}
  </Spread>
</idPkg:Spread>`;

  zip.file('designmap.xml', designmapXml);
  zip.file('Resources/Styles.xml', stylesXml);
  zip.file('Spreads/Spread_u1.xml', spreadXml);

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
  // designmap.xml + Resources/Styles.xml + Spreads/Spread_u1.xml + 400 Stories/*.xml
  const xmlEntryCount = 3 + storyCount;
  return { buffer, storyBuffers, totalStoryUtf8Bytes, xmlEntryCount };
}

/**
 * Builds a multi-part synthetic DOCX archive containing document.xml, footnotes.xml,
 * endnotes.xml, document.xml.rels, footnotes.xml.rels, header1.xml (unmodeled part),
 * and [Content_Types].xml.
 */
async function buildMultiPartSyntheticDocx(): Promise<{
  buffer: Buffer;
  xmlAndRelsEntryCount: number;
}> {
  const zip = new JSZip();

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
  );

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>İstanbul &amp; İzmir Mimarlık Dosyası</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Şehir belleği ve çağdaş tasarım üzerine uzun değerlendirme metni.</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
      <w:r><w:endnoteReference w:id="1"/></w:r>
    </w:p>
    <w:p>
      <w:hyperlink r:id="rIdLink1"><w:r><w:t>Kaynakça bağlantısı</w:t></w:r></w:hyperlink>
    </w:p>
  </w:body>
</w:document>`,
  );

  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/mimarlik" TargetMode="External"/>
</Relationships>`,
  );

  zip.file(
    'word/footnotes.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Dipnot 1: ŞĞÜÖÇİ doğrulaması.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
  );

  zip.file(
    'word/_rels/footnotes.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
  );

  zip.file(
    'word/endnotes.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="1"><w:p><w:r><w:t>Sonnot 1: İstatistiksel özet.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
  );

  zip.file(
    'word/header1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>Üstbilgi metni</w:t></w:r></w:p>
</w:hdr>`,
  );

  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  // [Content_Types].xml, word/document.xml, word/_rels/document.xml.rels,
  // word/footnotes.xml, word/_rels/footnotes.xml.rels, word/endnotes.xml, word/header1.xml
  return { buffer, xmlAndRelsEntryCount: 7 };
}

/**
 * Reference baseline reproducing the pre-optimization 2x UTF-8 buffer decode and
 * 4x allocating `for-of` XML 1.0 character scan eliminated by ValidatedXmlDocument.
 */
const baselineUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function legacyForOfXml10Scan(text: string): number {
  let count = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    const allowed =
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    if (!allowed) {
      throw new Error(`Invalid code point: ${codePoint}`);
    }
    count += 1;
  }
  return count;
}

function measureSinglePassMs(storyBuffers: readonly Buffer[]): number {
  resetXmlSecurityGateMetrics();
  const t0 = performance.now();
  for (let i = 0; i < storyBuffers.length; i += 1) {
    decodeAndValidateXmlDocument(storyBuffers[i]!, `Stories/Story_uStory${i}.xml`);
  }
  const elapsedMs = performance.now() - t0;
  const metrics = getXmlSecurityGateMetrics();
  assert.equal(metrics.decodeCount, storyBuffers.length);
  assert.equal(metrics.charScanCount, storyBuffers.length);
  assert.equal(metrics.structureScanCount, storyBuffers.length);
  return elapsedMs;
}

function measureLegacyBaselineMs(storyBuffers: readonly Buffer[]): number {
  const t0 = performance.now();
  let sink = 0;
  for (let decodePass = 0; decodePass < 2; decodePass += 1) {
    for (let i = 0; i < storyBuffers.length; i += 1) {
      const decoded = baselineUtf8Decoder.decode(storyBuffers[i]!);
      sink += legacyForOfXml10Scan(decoded);
      sink += legacyForOfXml10Scan(decoded);
    }
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(sink > 0);
  return elapsedMs;
}

function medianMs(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

test('Single-pass scan-count regression: inspectIdmlBuffer performs exactly 1 decode, 1 char scan, 1 depth scan per XML entry with 0 parser allocations on 400-story synthetic IDML', async () => {
  const { buffer, xmlEntryCount, totalStoryUtf8Bytes } = await build400StorySyntheticIdml();
  assert.ok(
    totalStoryUtf8Bytes >= 15 * 1024 * 1024,
    `Expected ~16 MiB UTF-8 story payload, got ${(totalStoryUtf8Bytes / (1024 * 1024)).toFixed(2)} MiB`,
  );

  resetXmlSecurityGateMetrics();
  const report = await inspectIdmlBuffer(buffer, {
    fileId: 'perf-idml-400',
    fileName: 'synthetic-400-stories.idml',
  });
  const metrics = getXmlSecurityGateMetrics();

  assert.equal(report.stories.length, 400);
  assert.equal(metrics.decodeCount, xmlEntryCount, 'Each XML entry must be decoded exactly once');
  assert.equal(metrics.charScanCount, xmlEntryCount, 'Each XML entry must undergo exactly 1 charCodeAt XML 1.0 scan');
  assert.equal(metrics.structureScanCount, xmlEntryCount, 'Each XML entry must undergo exactly 1 DTD/depth scan');
  assert.equal(metrics.parserInstantiationCount, 0, 'Module-scoped SafeXmlParser must be reused with 0 new allocations');
});

test('Single-pass scan-count regression: parseDocxBuffer, buildDocxContentLedger, and compileDocxFidelity perform exactly 1 decode, 1 char scan, 1 depth scan per .xml/.rels entry with 0 parser allocations', async () => {
  const { buffer, xmlAndRelsEntryCount } = await buildMultiPartSyntheticDocx();

  // 1. parseDocxBuffer
  resetXmlSecurityGateMetrics();
  const article = await parseDocxBuffer(buffer, {
    articleId: 'perf-docx',
    sourceFileId: 'perf-docx-file',
    fileName: 'multi-part.docx',
  });
  const parseMetrics = getXmlSecurityGateMetrics();
  assert.ok(article.segments.length >= 3);
  assert.equal(parseMetrics.decodeCount, xmlAndRelsEntryCount, 'parseDocxBuffer: 1 decode per .xml/.rels entry');
  assert.equal(parseMetrics.charScanCount, xmlAndRelsEntryCount, 'parseDocxBuffer: 1 char scan per .xml/.rels entry');
  assert.equal(parseMetrics.structureScanCount, xmlAndRelsEntryCount, 'parseDocxBuffer: 1 depth scan per .xml/.rels entry');
  assert.equal(parseMetrics.parserInstantiationCount, 0, 'parseDocxBuffer: 0 new SafeXmlParser allocations');

  // 2. buildDocxContentLedger
  resetXmlSecurityGateMetrics();
  const ledger = await buildDocxContentLedger(buffer, {
    articleId: 'perf-docx',
    fileName: 'multi-part.docx',
  });
  const ledgerMetrics = getXmlSecurityGateMetrics();
  assert.ok(ledger.blocks.length >= 4);
  assert.equal(ledger.notes.length, 2);
  assert.equal(ledgerMetrics.decodeCount, xmlAndRelsEntryCount, 'buildDocxContentLedger: 1 decode per .xml/.rels entry');
  assert.equal(ledgerMetrics.charScanCount, xmlAndRelsEntryCount, 'buildDocxContentLedger: 1 char scan per .xml/.rels entry');
  assert.equal(ledgerMetrics.structureScanCount, xmlAndRelsEntryCount, 'buildDocxContentLedger: 1 depth scan per .xml/.rels entry');
  assert.equal(ledgerMetrics.parserInstantiationCount, 0, 'buildDocxContentLedger: 0 new SafeXmlParser allocations');

  // 3. compileDocxFidelity
  resetXmlSecurityGateMetrics();
  const compiled = await compileDocxFidelity(buffer, {
    articleId: 'perf-docx',
    fileName: 'multi-part.docx',
  });
  const compileMetrics = getXmlSecurityGateMetrics();
  assert.ok(compiled.ir.blocks.length >= 4);
  assert.equal(compileMetrics.decodeCount, xmlAndRelsEntryCount, 'compileDocxFidelity: 1 decode per .xml/.rels entry');
  assert.equal(compileMetrics.charScanCount, xmlAndRelsEntryCount, 'compileDocxFidelity: 1 char scan per .xml/.rels entry');
  assert.equal(compileMetrics.structureScanCount, xmlAndRelsEntryCount, 'compileDocxFidelity: 1 depth scan per .xml/.rels entry');
  assert.equal(compileMetrics.parserInstantiationCount, 0, 'compileDocxFidelity: 0 new SafeXmlParser allocations');
});

test('Throughput benchmark: single-pass charCodeAt decodeAndValidateXmlDocument achieves >= 5x speedup over 2x decode + 4x allocating for-of baseline on 400 synthetic Story XML entries (~16.20 MiB UTF-8)', async () => {
  const { storyBuffers, totalStoryUtf8Bytes } = await build400StorySyntheticIdml();

  // Warm-up both paths to stabilize V8 JIT
  for (let i = 0; i < 10; i += 1) {
    decodeAndValidateXmlDocument(storyBuffers[i]!, `Stories/Story_warmup_${i}.xml`);
    legacyForOfXml10Scan(baselineUtf8Decoder.decode(storyBuffers[i]!));
  }

  // Interleave 3 trials so shared-runner CPU jitter or GC pauses affect both paths symmetrically
  const fastSamples: number[] = [];
  const baselineSamples: number[] = [];
  for (let trial = 0; trial < 3; trial += 1) {
    fastSamples.push(measureSinglePassMs(storyBuffers));
    baselineSamples.push(measureLegacyBaselineMs(storyBuffers));
  }

  const fastMs = medianMs(fastSamples);
  const baselineMs = medianMs(baselineSamples);
  const speedup = baselineMs / fastMs;
  assert.ok(
    speedup >= 5,
    `Expected >= 5x speedup over 2x decode + 4x for-of baseline on ${(totalStoryUtf8Bytes / (1024 * 1024)).toFixed(2)} MiB UTF-8 payload, got ${speedup.toFixed(2)}x (median single-pass: ${fastMs.toFixed(2)} ms vs median baseline: ${baselineMs.toFixed(2)} ms)`,
  );
});

test('XML security gate performs 1 decode, 1 char scan, 1 structure scan per entry and reuses memoized XMLParser instances', async () => {
  const idmlBuffer = await buildSyntheticIdmlBuffer('three-active-stories');

  resetXmlSecurityGateMetrics();
  const session = await inspectIdmlArchiveSession(idmlBuffer, {
    fileId: 'perf-gate-idml',
    fileName: 'perf-gate.idml',
    isSampleData: true,
  });
  const firstMetrics = getXmlSecurityGateMetrics();
  const xmlEntryCount = [...session.entries.keys()].filter((p) => {
    const lower = p.toLowerCase();
    return lower.endsWith('.xml') || lower.endsWith('.rels');
  }).length;

  assert.ok(xmlEntryCount >= 5);
  assert.equal(firstMetrics.decodeCount, xmlEntryCount);
  assert.equal(firstMetrics.charScanCount, xmlEntryCount);
  assert.equal(firstMetrics.structureScanCount, xmlEntryCount);
  assert.ok(firstMetrics.parserInstantiationCount <= 2);

  // Second parse in the same process must reuse cached XMLParser instances (0 new instantiations)
  resetXmlSecurityGateMetrics();
  await inspectIdmlArchiveSession(idmlBuffer, {
    fileId: 'perf-gate-idml-2',
    fileName: 'perf-gate-2.idml',
    isSampleData: true,
  });
  const secondMetrics = getXmlSecurityGateMetrics();
  assert.equal(secondMetrics.parserInstantiationCount, 0);
  assert.equal(secondMetrics.decodeCount, xmlEntryCount);
  assert.equal(secondMetrics.charScanCount, xmlEntryCount);
  assert.equal(secondMetrics.structureScanCount, xmlEntryCount);
});

test('Symbol-branded ValidatedXmlDocument prevents spoofing and re-validates if caller narrows maxDepth', () => {
  const deepXml = '<a><b><c><d>Türkçe ŞĞÜÖÇİ 🎉</d></c></b></a>';
  const doc = decodeAndValidateXmlDocument(Buffer.from(deepXml, 'utf8'), 'sample.xml', { maxDepth: 16 });
  assert.equal(isValidatedXmlDocument(doc), true);

  // Spoofed plain object with matching properties lacks the unforgeable Symbol brand
  const spoofed = {
    text: '<!DOCTYPE evil><root/>',
    entryPath: 'sample.xml',
    encoding: 'utf-8',
    validatedMaxDepth: 16,
  };
  assert.equal(isValidatedXmlDocument(spoofed), false);

  const parser = createSafeXmlParser({ maxDepth: 16 });
  assert.throws(
    () => parser.parse(spoofed as unknown as string, 'spoof.xml'),
    /GUVENLIK_IHLALI_XXE/,
  );

  // Validated at maxDepth: 16, parsed cleanly at 16 without extra scans
  resetXmlSecurityGateMetrics();
  const ok = parser.parse<{ a: { b: { c: { d: string } } } }>(doc, 'sample.xml');
  assert.equal(ok.a.b.c.d, 'Türkçe ŞĞÜÖÇİ 🎉');
  const metrics = getXmlSecurityGateMetrics();
  assert.equal(metrics.charScanCount, 0);
  assert.equal(metrics.structureScanCount, 0);

  // Narrowing maxDepth to 3 triggers depth re-check and fails closed
  assert.throws(
    () => parser.parse(doc, 'sample.xml', { maxDepth: 3 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
});

test('scanArchiveXmlDocuments validates Turkish Unicode + surrogate pairs and rejects lone surrogates or C0 controls', () => {
  const validEntries = new Map<string, { buffer: Buffer }>([
    ['Stories/Story_tr.xml', { buffer: Buffer.from('<Story>İstanbul Şğüöçı 🚀</Story>', 'utf8') }],
    ['Images/photo.png', { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
  ]);
  const docs = scanArchiveXmlDocuments(validEntries);
  assert.equal(docs.size, 1);
  assert.equal(isValidatedXmlDocument(docs.get('Stories/Story_tr.xml')), true);

  assert.throws(
    () => validateXmlSecurity('<Story>\u0007bell</Story>', 'c0.xml'),
    /GUVENLIK_IHLALI_XML_CHARACTER/,
  );
  assert.throws(
    () => validateXmlSecurity('<Story>\ud800</Story>', 'lone-surrogate.xml'),
    /GUVENLIK_IHLALI_XML_CHARACTER/,
  );
});
