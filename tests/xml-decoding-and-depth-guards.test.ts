import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  decodeAndValidateXmlBuffer,
  decodeXmlBuffer,
  inspectIdmlArchiveSession,
} from '../packages/idml-core/src/index.ts';
import { composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
import {
  assertXmlNestingDepth,
  buildDocxContentLedger,
  compileDocxFidelity,
  createEmptyParagraphExtraction,
  DEFAULT_MAX_XML_NESTING_DEPTH,
  parseDocxBuffer,
  parseSafeDocxXml,
  walkParagraphChildren,
} from '../packages/docx-core/src/index.ts';
import {
  collectAcceptedText,
  collectAllText,
  type OrderedXmlNode,
} from '../packages/docx-core/src/ooxml-traversal.ts';
import {
  issueCompositionQcParser,
  validateIssueCompositionOutput,
} from '../src/server/issue-composition-qc.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

function encodeUtf16Le(text: string, withBom: boolean): Buffer {
  const payload = Buffer.from(text, 'utf16le');
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), payload]) : payload;
}

function encodeUtf16Be(text: string, withBom: boolean): Buffer {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.byteLength);
  for (let i = 0; i < le.byteLength; i += 2) {
    be[i] = le[i + 1]!;
    be[i + 1] = le[i]!;
  }
  return withBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), be]) : be;
}

async function buildCustomDocx(files: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  if (!('word/document.xml' in files)) {
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Merhaba İstanbul</w:t></w:r></w:p>
  </w:body>
</w:document>`
    );
  }
  for (const [entryPath, content] of Object.entries(files)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function cloneIdmlWithExtraEntries(
  extraEntries: Record<string, string | Buffer>,
  replaceEntries: Record<string, string | Buffer> = {}
): Promise<Buffer> {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const srcZip = await JSZip.loadAsync(base);
  const outZip = new JSZip();
  const names = Object.keys(srcZip.files).sort((a, b) =>
    a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b)
  );
  for (const name of names) {
    const file = srcZip.files[name];
    if (!file || file.dir) continue;
    const content = name in replaceEntries ? replaceEntries[name]! : await file.async('nodebuffer');
    outZip.file(name, content, {
      compression: name === 'mimetype' ? 'STORE' : 'DEFLATE',
      createFolders: false,
    });
  }
  for (const [name, content] of Object.entries(extraEntries)) {
    outZip.file(name, content, { compression: 'DEFLATE', createFolders: false });
  }
  return outZip.generateAsync({ type: 'nodebuffer' });
}

function buildDeeplyNestedXml(depth: number): string {
  return `${'<a attr="x>y">'.repeat(depth)}metin${'</a>'.repeat(depth)}`;
}

function buildDeeplyNestedOrderedAst(depth: number, leafTag = 'w:t', leafText = 'derin'): OrderedXmlNode[] {
  let current: OrderedXmlNode[] = [{ 'w:r': [{ [leafTag]: [{ '#text': leafText }] }] }];
  for (let i = 0; i < depth; i++) {
    current = [{ 'w:sdt': current }];
  }
  return current;
}

// ---------------------------------------------------------------------------
// 1. Shared XML Decoding & Validation Helper
// ---------------------------------------------------------------------------

test('decodeXmlBuffer decodes valid UTF-8, UTF-16LE, and UTF-16BE (with and without BOM) and rejects unsupported/invalid encodings', () => {
  const sample = '<?xml version="1.0" encoding="UTF-16"?><root>İstanbul Şehir Çağı</root>';
  const sampleLe = '<?xml version="1.0" encoding="UTF-16LE"?><root>İstanbul Şehir Çağı</root>';
  const sampleBe = '<?xml version="1.0" encoding="UTF-16BE"?><root>İstanbul Şehir Çağı</root>';
  const utf8Sample = '<?xml version="1.0" encoding="UTF-8"?><root>İstanbul Şehir Çağı</root>';

  assert.equal(decodeXmlBuffer(Buffer.from(utf8Sample, 'utf8'), 'a.xml'), utf8Sample);
  assert.equal(
    decodeXmlBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(utf8Sample, 'utf8')]), 'bom8.xml'),
    utf8Sample
  );
  assert.equal(decodeXmlBuffer(encodeUtf16Le(sample, true), 'le-bom.xml'), sample);
  assert.equal(decodeXmlBuffer(encodeUtf16Le(sampleLe, false), 'le-nobom.xml'), sampleLe);
  assert.equal(decodeXmlBuffer(encodeUtf16Be(sample, true), 'be-bom.xml'), sample);
  assert.equal(decodeXmlBuffer(encodeUtf16Be(sampleBe, false), 'be-nobom.xml'), sampleBe);

  // Leading whitespace before BOM-less UTF-16 XML header
  const wsSample = '\n  <root>ok</root>';
  assert.equal(decodeXmlBuffer(encodeUtf16Le(wsSample, false), 'le-ws.xml'), wsSample);
  assert.equal(decodeXmlBuffer(encodeUtf16Be(wsSample, false), 'be-ws.xml'), wsSample);

  // Reject UTF-32 BOMs and BOM-less UTF-32
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x3c, 0x00, 0x00, 0x00]), 'utf32le.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x3c]), 'utf32be.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0x3c, 0x00, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]), 'utf32le-nobom.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );

  // Reject invalid UTF-8 byte sequence, odd-length UTF-16, and NUL bytes in UTF-8
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0x3c, 0x61, 0x3e, 0xc3, 0x28, 0x3c, 0x2f, 0x61, 0x3e]), 'bad-utf8.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x61]), 'odd-utf16le.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );
  assert.throws(
    () => decodeXmlBuffer(Buffer.from([0xfe, 0xff, 0x00, 0x3c, 0x00]), 'odd-utf16be.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );
  assert.throws(
    () => decodeXmlBuffer(Buffer.from('<root>\0<!DOCTYPE foo></root>', 'latin1'), 'nul-smuggle.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );

  // Reject unsupported declared XML encoding
  assert.throws(
    () => decodeXmlBuffer(Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><root/>', 'utf8'), 'latin1.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/
  );

  // Reject UTF-16LE/BE DOCTYPE & ENTITY via decodeAndValidateXmlBuffer
  const xxePayload = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root/>';
  const xxeLeNoBom = xxePayload.replace('encoding="UTF-16"', 'encoding="UTF-16LE"');
  const xxeBeNoBom = xxePayload.replace('encoding="UTF-16"', 'encoding="UTF-16BE"');
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Le(xxePayload, true), 'evil-le.xml'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Le(xxeLeNoBom, false), 'evil-le-nobom.xml'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Be(xxePayload, true), 'evil-be.xml'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Be(xxeBeNoBom, false), 'evil-be-nobom.xml'), /GUVENLIK_IHLALI_XXE/);
});

// ---------------------------------------------------------------------------
// 2. UTF-16LE & UTF-16BE XXE Rejection Across IDML & DOCX Entrypoints
// ---------------------------------------------------------------------------

test('UTF-16LE and UTF-16BE XML entries with DOCTYPE/ENTITY fail closed in inspectIdmlArchiveSession and composeIdmlStories', async () => {
  const xxeXml = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE x [<!ENTITY e "boom">]><x/>';
  const xxeLeNoBom = xxeXml.replace('encoding="UTF-16"', 'encoding="UTF-16LE"');
  const xxeBeNoBom = xxeXml.replace('encoding="UTF-16"', 'encoding="UTF-16BE"');

  for (const [label, buf] of [
    ['utf16le-bom', encodeUtf16Le(xxeXml, true)],
    ['utf16le-nobom', encodeUtf16Le(xxeLeNoBom, false)],
    ['utf16be-bom', encodeUtf16Be(xxeXml, true)],
    ['utf16be-nobom', encodeUtf16Be(xxeBeNoBom, false)],
  ] as const) {
    const idml = await cloneIdmlWithExtraEntries({ [`XML/extra-${label}.xml`]: buf });
    await assert.rejects(
      () => inspectIdmlArchiveSession(idml, { fileId: `idml-${label}`, fileName: `${label}.idml` }),
      /GUVENLIK_IHLALI_XXE/,
      `inspectIdmlArchiveSession must reject ${label} DOCTYPE/ENTITY`
    );

    // Ensure composer refuses before verbatim copying untouched entries
    await assert.rejects(
      () =>
        composeIdmlStories({
          source: idml,
          replacements: [
            {
              storyId: 'u_story_body',
              paragraphs: [{ text: 'Test', paragraphStyleId: 'ParagraphStyle/$ID/NormalParagraphStyle' }],
            },
          ],
        }),
      /GUVENLIK_IHLALI_XXE/,
      `composeIdmlStories must reject ${label} untouched entry before verbatim copy`
    );
  }
});

test('valid UTF-16LE and UTF-16BE DOCX and IDML archives decode and parse cleanly', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-16"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>UTF-16 Türkçe Başlık</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  for (const [label, encoded] of [
    ['utf16le', encodeUtf16Le(docXml, true)],
    ['utf16be', encodeUtf16Be(docXml, true)],
  ] as const) {
    const docx = await buildCustomDocx({ 'word/document.xml': encoded });
    const parsed = await parseDocxBuffer(docx, {
      articleId: `art-${label}`,
      sourceFileId: `src-${label}`,
      fileName: `${label}.docx`,
    });
    assert.equal(parsed.segments[0]?.text, 'UTF-16 Türkçe Başlık');

    const ledger = await buildDocxContentLedger(docx, { articleId: `art-${label}`, fileName: `${label}.docx` });
    assert.equal(ledger.blocks[0]?.text, 'UTF-16 Türkçe Başlık');

    const compiled = await compileDocxFidelity(docx, { articleId: `art-${label}`, fileName: `${label}.docx` });
    assert.equal(compiled.ir.blocks[0]?.kind, 'paragraph');
  }

  // Valid UTF-16LE designmap.xml in IDML
  const baseIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const baseZip = await JSZip.loadAsync(baseIdml);
  const designmapText = (await baseZip.file('designmap.xml')!.async('string')).replace(
    /encoding=["']UTF-8["']/i,
    'encoding="UTF-16"'
  );
  const utf16Idml = await cloneIdmlWithExtraEntries({}, { 'designmap.xml': encodeUtf16Le(designmapText, true) });
  const session = await inspectIdmlArchiveSession(utf16Idml, {
    fileId: 'idml-utf16-valid',
    fileName: 'valid-utf16.idml',
  });
  assert.ok(session.storiesById.size > 0);
});

test('UTF-16LE and UTF-16BE XML entries with DOCTYPE/ENTITY fail closed across all three DOCX entrypoints', async () => {
  const xxeXml = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE doc [<!ENTITY x "1">]><doc/>';
  const xxeLeNoBom = xxeXml.replace('encoding="UTF-16"', 'encoding="UTF-16LE"');
  const xxeBeNoBom = xxeXml.replace('encoding="UTF-16"', 'encoding="UTF-16BE"');

  for (const [label, buf] of [
    ['utf16le-bom', encodeUtf16Le(xxeXml, true)],
    ['utf16le-nobom', encodeUtf16Le(xxeLeNoBom, false)],
    ['utf16be-bom', encodeUtf16Be(xxeXml, true)],
    ['utf16be-nobom', encodeUtf16Be(xxeBeNoBom, false)],
  ] as const) {
    const docx = await buildCustomDocx({ [`word/custom-${label}.xml`]: buf });

    await assert.rejects(
      () => parseDocxBuffer(docx, { articleId: 'a', sourceFileId: 's', fileName: `${label}.docx` }),
      /GUVENLIK_IHLALI_XXE/,
      `parseDocxBuffer must reject ${label}`
    );
    await assert.rejects(
      () => buildDocxContentLedger(docx, { articleId: 'a', fileName: `${label}.docx` }),
      /GUVENLIK_IHLALI_XXE/,
      `buildDocxContentLedger must reject ${label}`
    );
    await assert.rejects(
      () => compileDocxFidelity(docx, { articleId: 'a', fileName: `${label}.docx` }),
      /GUVENLIK_IHLALI_XXE/,
      `compileDocxFidelity must reject ${label}`
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Case-Insensitive .XML and .RELS Scanning Across All DOCX Entrypoints
// ---------------------------------------------------------------------------

test('uppercase .XML and .RELS entries with forbidden declarations fail closed across parseDocxBuffer, buildDocxContentLedger, and compileDocxFidelity', async () => {
  const xxePayload = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE root [<!ENTITY a "b">]><root/>';

  for (const entryPath of ['word/EVIL.XML', 'word/_rels/EXTRA.RELS', 'custom/MixedCase.XmL']) {
    const docx = await buildCustomDocx({ [entryPath]: xxePayload });

    await assert.rejects(
      () => parseDocxBuffer(docx, { articleId: 'a', sourceFileId: 's', fileName: 'case.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `parseDocxBuffer must reject ${entryPath}`
    );
    await assert.rejects(
      () => buildDocxContentLedger(docx, { articleId: 'a', fileName: 'case.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `buildDocxContentLedger must reject ${entryPath}`
    );
    await assert.rejects(
      () => compileDocxFidelity(docx, { articleId: 'a', fileName: 'case.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `compileDocxFidelity must reject ${entryPath}`
    );
  }
});

// ---------------------------------------------------------------------------
// 4. XML Nesting Depth Guards (Parser & Recursive Walkers)
// ---------------------------------------------------------------------------

test('parseSafeDocxXml and assertXmlNestingDepth enforce default 128-level and custom nesting limits without stack overflow', () => {
  // Depth == DEFAULT_MAX_XML_NESTING_DEPTH (128) is allowed
  const okXml = buildDeeplyNestedXml(DEFAULT_MAX_XML_NESTING_DEPTH);
  assert.doesNotThrow(() => assertXmlNestingDepth(okXml, 'ok.xml'));

  // Comments, CDATA, PIs, and quoted '>' inside attributes do not inflate depth
  const triviaXml = `<?xml version="1.0"?><!-- <a><b><c> --><root attr="1>2/>3"><![CDATA[<x><y><z>]]><child/></root>`;
  assert.doesNotThrow(() => assertXmlNestingDepth(triviaXml, 'trivia.xml', 2));

  // Depth == 129 fails closed with structured error (not RangeError)
  const tooDeepXml = buildDeeplyNestedXml(DEFAULT_MAX_XML_NESTING_DEPTH + 1);
  assert.throws(
    () => parseSafeDocxXml(tooDeepXml, 'deep.xml'),
    (err: unknown) => err instanceof Error && !(err instanceof RangeError) && err.message.includes('GUVENLIK_IHLALI_XML_DEPTH')
  );

  // Extreme nesting (5000 levels) fails closed cleanly before fast-xml-parser runs
  const extremeXml = buildDeeplyNestedXml(5000);
  assert.throws(
    () => parseSafeDocxXml(extremeXml, 'extreme.xml'),
    (err: unknown) => err instanceof Error && !(err instanceof RangeError) && err.message.includes('GUVENLIK_IHLALI_XML_DEPTH')
  );

  // Custom maxNestingDepth
  assert.throws(
    () => parseSafeDocxXml('<a><b><c/></b></a>', 'custom.xml', { maxNestingDepth: 2 }),
    /GUVENLIK_IHLALI_XML_DEPTH/
  );
});

test('walkParagraphChildren, collectAllText, and collectAcceptedText fail closed with GUVENLIK_IHLALI_XML_DEPTH instead of RangeError', () => {
  const deepAst = buildDeeplyNestedOrderedAst(DEFAULT_MAX_XML_NESTING_DEPTH + 5);

  const acc = createEmptyParagraphExtraction();
  assert.throws(
    () => walkParagraphChildren(deepAst, acc),
    (err: unknown) => err instanceof Error && !(err instanceof RangeError) && err.message.includes('GUVENLIK_IHLALI_XML_DEPTH')
  );

  assert.throws(
    () => collectAllText(deepAst),
    (err: unknown) => err instanceof Error && !(err instanceof RangeError) && err.message.includes('GUVENLIK_IHLALI_XML_DEPTH')
  );

  assert.throws(
    () => collectAcceptedText(deepAst),
    (err: unknown) => err instanceof Error && !(err instanceof RangeError) && err.message.includes('GUVENLIK_IHLALI_XML_DEPTH')
  );

  // Within limit succeeds cleanly
  const shallowAst = buildDeeplyNestedOrderedAst(8, 'w:t', 'normal metin');
  const okAcc = createEmptyParagraphExtraction();
  walkParagraphChildren(shallowAst, okAcc);
  assert.equal(okAcc.text, 'normal metin');
  assert.equal(collectAllText(shallowAst), 'normal metin');
  assert.equal(collectAcceptedText(shallowAst), 'normal metin');
});

test('DOCX entrypoints reject deeply nested word/document.xml with GUVENLIK_IHLALI_XML_DEPTH', async () => {
  const deepDocXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>${'<w:sdt>'.repeat(140)}<w:r><w:t>Derin</w:t></w:r>${'</w:sdt>'.repeat(140)}</w:p>
  </w:body>
</w:document>`;
  const docx = await buildCustomDocx({ 'word/document.xml': deepDocXml });

  await assert.rejects(
    () => parseDocxBuffer(docx, { articleId: 'a', sourceFileId: 's', fileName: 'deep.docx' }),
    /GUVENLIK_IHLALI_XML_DEPTH/
  );
  await assert.rejects(
    () => buildDocxContentLedger(docx, { articleId: 'a', fileName: 'deep.docx' }),
    /GUVENLIK_IHLALI_XML_DEPTH/
  );
  await assert.rejects(
    () => compileDocxFidelity(docx, { articleId: 'a', fileName: 'deep.docx' }),
    /GUVENLIK_IHLALI_XML_DEPTH/
  );
});

// ---------------------------------------------------------------------------
// 5. XMLParser Entity Processing Disabled in geometryParser & issue-composition-qc
// ---------------------------------------------------------------------------

test('issueCompositionQcParser does not expand custom or HTML entities, while QC still validates predefined XML entities', async () => {
  const xmlWithEntities = '<Root attr="&nbsp;&custom;"><Content>A &nbsp; &copy; &custom; &amp; B</Content></Root>';

  const qcParsed = issueCompositionQcParser.parse<{ Root: { '@_attr': string; Content: string } }>(
    xmlWithEntities,
    'qc-entities.xml'
  );
  assert.equal(qcParsed.Root['@_attr'], '&nbsp;&custom;');
  assert.equal(qcParsed.Root.Content, 'A &nbsp; &copy; &custom; & B');

  // Verify end-to-end QC still passes when composed text contains predefined XML entities (&, <, >, ", ')
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceSession = await inspectIdmlArchiveSession(sourceIdml, { fileId: 'qc-src', fileName: 'src.idml' });
  const activeStory = [...sourceSession.storiesById.values()]
    .flat()
    .find((s) => s.isActive && s.storyContext === 'document-active' && s.editSafety === 'safe-editable');
  assert.ok(activeStory, 'Synthetic IDML must contain an active editable story');
  const paragraphStyleId = [...sourceSession.paragraphStyleIds][0]!;
  const characterStyleId = [...sourceSession.characterStyleIds][0]!;

  const specialProse = 'İstanbul & Ankara <2026> "Özel" \'Baskı\'';
  const composed = await composeIdmlStories({
    source: sourceIdml,
    replacements: [
      {
        storyId: activeStory.storyId,
        paragraphs: [{ text: specialProse, paragraphStyleId, characterStyleId }],
      },
    ],
  });

  const qcReport = await validateIssueCompositionOutput(sourceIdml, composed.buffer, [
    {
      storyId: activeStory.storyId,
      paragraphs: [{ text: specialProse, paragraphStyleId, characterStyleId }],
    },
  ]);
  assert.equal(qcReport.status, 'passed');
});

// ---------------------------------------------------------------------------
// 6. parseDocxBuffer Preserves .rels Security Metadata (external, ambiguous, type)
// ---------------------------------------------------------------------------

test('parseDocxBuffer preserves .rels external, ambiguous, and type metadata and safely ignores unsafe image targets', async () => {
  const docx = await buildCustomDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:t>Görseller:</w:t>
        <w:drawing><a:blip r:embed="rIdValid"/></w:drawing>
        <w:drawing><a:blip r:embed="rIdExternal"/></w:drawing>
        <w:drawing><a:blip r:embed="rIdAmbiguous"/></w:drawing>
        <w:drawing><a:blip r:embed="rIdWrongType"/></w:drawing>
        <w:drawing><a:blip r:embed="rIdTraversal"/></w:drawing>
      </w:r>
    </w:p>
  </w:body>
</w:document>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdValid" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/valid.png"/>
  <Relationship Id="rIdExternal" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://evil.example/pixel.png" TargetMode="External"/>
  <Relationship Id="rIdAmbiguous" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/first.png"/>
  <Relationship Id="rIdAmbiguous" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/second.png"/>
  <Relationship Id="rIdWrongType" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/not-image.png"/>
  <Relationship Id="rIdTraversal" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../../etc/passwd"/>
</Relationships>`,
  });

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-rels-sec',
    sourceFileId: 'file-rels-sec',
    fileName: 'rels-security.docx',
  });

  const validImg = article.images.find((img) => img.targetPath === 'media/valid.png');
  assert.ok(validImg, 'Valid internal image relationship should be recorded');
  assert.equal(validImg.external, false);
  assert.equal(validImg.ambiguous, false);

  const externalImg = article.images.find((img) => img.targetPath === 'https://evil.example/pixel.png');
  assert.ok(externalImg, 'External image relationship should be recorded with external=true');
  assert.equal(externalImg.external, true);

  const ambiguousImg = article.images.find((img) => img.targetPath === 'media/second.png');
  assert.ok(ambiguousImg, 'Ambiguous image relationship should be recorded with ambiguous=true');
  assert.equal(ambiguousImg.ambiguous, true);

  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdExternal') && w.includes('External')),
    'External image relationship must emit warning'
  );
  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdAmbiguous') && w.includes('belirsiz')),
    'Ambiguous image relationship must emit warning'
  );
  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdWrongType')),
    'Non-image relationship type must emit review warning'
  );
  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdTraversal')),
    'Traversal image target must emit warning'
  );
});
