import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import {
  assertXmlTraversalDepth,
  assertXmlSafeNoEntities,
  createSafeXmlParser,
  DEFAULT_MAX_XML_DEPTH,
  MAX_SUPPORTED_XML_DEPTH,
  decodeAndValidateXmlBuffer,
  decodeAndValidateXmlDocument,
  detectAndDecodeXmlBuffer,
  getXmlSecurityGateMetrics,
  inspectIdmlArchiveSession,
  isValidatedXmlDocument,
  parseSafeXml,
  resetXmlSecurityGateMetrics,
  scanArchiveXmlDocuments,
  validateXmlSecurity,
  type ValidatedXmlDocument,
} from '../packages/idml-core/src/index.ts';
import { composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
  parseSafeDocxXml,
  walkParagraphChildren,
} from '../packages/docx-core/src/index.ts';
import {
  collectAcceptedText,
  collectAllText,
  IMAGE_RELATIONSHIP_TYPE,
  parseRelationships,
  type OrderedXmlNode,
} from '../packages/docx-core/src/ooxml-traversal.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function encodeUtf16Le(text: string, withBom: boolean): Buffer {
  const body = Buffer.from(text, 'utf16le');
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function encodeUtf16Be(text: string, withBom: boolean): Buffer {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.allocUnsafe(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1]!;
    be[i + 1] = le[i]!;
  }
  return withBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), be]) : be;
}

function buildDeepXml(depth: number, selfClosingLeaf = false): string {
  const open = '<a>'.repeat(depth - 1);
  const close = '</a>'.repeat(depth - 1);
  return selfClosingLeaf ? `${open}<leaf/>${close}` : `${open}<leaf>ok</leaf>${close}`;
}

function buildDeepOrderedNodes(depth: number, leafText = 'deep'): OrderedXmlNode[] {
  let current: OrderedXmlNode[] = [{ 'w:t': [{ '#text': leafText }] }];
  for (let i = 0; i < depth; i++) {
    current = [{ 'w:sdt': current }];
  }
  return current;
}

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-server') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

async function cloneZipWithExtraEntry(
  baseBuffer: Buffer,
  extraPath: string,
  extraContent: Buffer | string,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(baseBuffer);
  zip.file(extraPath, extraContent);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('Static guard: zero direct `new XMLParser` calls exist outside packages/idml-core/src/xml-security-gate.ts', () => {
  const allowedRelPath = 'packages/idml-core/src/xml-security-gate.ts';
  const scanRoots = [join(REPO_ROOT, 'packages'), join(REPO_ROOT, 'src')];
  const violations: string[] = [];

  for (const root of scanRoots) {
    for (const filePath of collectTsFiles(root)) {
      const rel = relative(REPO_ROOT, filePath).replace(/\\/g, '/');
      if (rel === allowedRelPath) continue;
      const content = readFileSync(filePath, 'utf8');
      if (/\bnew\s+XMLParser\b/.test(content)) {
        violations.push(rel);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Direct \`new XMLParser\` instantiation found outside unified security gate: ${violations.join(', ')}`,
  );
});

test('Unified XML security gate decodes valid UTF-8 and UTF-16LE/BE buffers and rejects unsupported encodings', () => {
  const genericUtf16Xml = '<?xml version="1.0" encoding="UTF-16"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>';
  const validXml = '<?xml version="1.0" encoding="UTF-8"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>';

  for (const [label, xml, buf, expectedEncoding] of [
    ['UTF-16LE BOM', genericUtf16Xml, encodeUtf16Le(genericUtf16Xml, true), 'utf-16le'],
    ['UTF-16LE no-BOM', '<?xml version="1.0" encoding="UTF-16LE"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>', encodeUtf16Le('<?xml version="1.0" encoding="UTF-16LE"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>', false), 'utf-16le'],
    ['UTF-16BE BOM', genericUtf16Xml, encodeUtf16Be(genericUtf16Xml, true), 'utf-16be'],
    ['UTF-16BE no-BOM', '<?xml version="1.0" encoding="UTF-16BE"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>', encodeUtf16Be('<?xml version="1.0" encoding="UTF-16BE"?><root><item>Merhaba ŞĞÜÖÇİ</item></root>', false), 'utf-16be'],
  ] as const) {
    const decoded = detectAndDecodeXmlBuffer(buf, `${label}.xml`);
    assert.equal(decoded.encoding, expectedEncoding, label);
    assert.equal(decoded.text, xml, label);
    const parsed = parseSafeXml<{ root: { item: string } }>(buf, `${label}.xml`);
    assert.equal(parsed.root.item, 'Merhaba ŞĞÜÖÇİ', label);
  }

  assert.throws(() => detectAndDecodeXmlBuffer(encodeUtf16Le(genericUtf16Xml, false), 'missing-bom-generic.xml'), /GUVENLIK_IHLALI_XML_ENCODING/);
  assert.throws(() => detectAndDecodeXmlBuffer(encodeUtf16Le('<?xml version="1.0" encoding="UTF-16BE"?><root/>', true), 'wrong-endian.xml'), /GUVENLIK_IHLALI_XML_ENCODING/);
  assert.throws(() => detectAndDecodeXmlBuffer(Buffer.from('<?xml version="1.0" encoding="latin1"?><root>ı</root>'), 'latin1-alias.xml'), /GUVENLIK_IHLALI_XML_ENCODING/);
  assert.throws(() => detectAndDecodeXmlBuffer(Buffer.from('<?xml version="1.0" encoding="US-ASCII"?><root>ı</root>'), 'ascii-nonascii.xml'), /GUVENLIK_IHLALI_XML_ENCODING/);
  const invalidSurrogate = Buffer.concat([
    encodeUtf16Le('<?xml version="1.0" encoding="UTF-16LE"?><root>', false),
    Buffer.from([0x00, 0xd8]),
    encodeUtf16Le('</root>', false),
  ]);
  assert.throws(() => detectAndDecodeXmlBuffer(invalidSurrogate, 'unpaired-surrogate.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);

  // Reject UTF-32BE BOM, UTF-32LE BOM, BOM-less UTF-32, EBCDIC, odd-length UTF-16, stray NUL, unsupported prolog
  assert.throws(
    () => detectAndDecodeXmlBuffer(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x3c]), 'u32be.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => detectAndDecodeXmlBuffer(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x3c, 0x00, 0x00, 0x00]), 'u32le.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => detectAndDecodeXmlBuffer(Buffer.from([0x00, 0x00, 0x00, 0x3c, 0x00, 0x00, 0x00, 0x3f]), 'u32be-nobom.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => detectAndDecodeXmlBuffer(Buffer.from([0x4c, 0x6f, 0xa7, 0x94, 0x40, 0x40]), 'ebcdic.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => detectAndDecodeXmlBuffer(Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x3e]), 'odd-utf16.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => assertXmlSafeNoEntities('<\0!DOCTYPE x><root/>', 'nul-evasion.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => validateXmlSecurity('<?xml version="1.0" encoding="UTF-7"?><root/>', 'utf7.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
});

test('UTF-16LE, UTF-16BE, and mixed-case .XML/.RELS DTD/ENTITY payloads fail closed across all IDML and DOCX entrypoints', async () => {
  const xxePayload =
    '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>';
  const xxeLeNoBom = xxePayload.replace('encoding="UTF-16"', 'encoding="UTF-16LE"');
  const xxeBeNoBom = xxePayload.replace('encoding="UTF-16"', 'encoding="UTF-16BE"');
  const attlistPayload = '<!ATTLIST root attr CDATA #IMPLIED><root/>';

  // Direct gate checks
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Le(xxePayload, true), 'evil.XML'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Le(xxeLeNoBom, false), 'evil.XML'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Be(xxePayload, true), 'evil.RELS'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => decodeAndValidateXmlBuffer(encodeUtf16Be(xxeBeNoBom, false), 'evil.RELS'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => validateXmlSecurity(attlistPayload, 'attlist.xml'), /GUVENLIK_IHLALI_XXE/);

  // IDML entrypoints: inspectIdmlArchiveSession & composeIdmlStories
  const baseIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const baseSession = await inspectIdmlArchiveSession(baseIdml, { fileId: 'base-idml', fileName: 'base.idml' });
  const activeStory = baseSession.report.stories.find((s) => s.isActive && s.editSafety === 'safe-editable');
  assert.ok(activeStory, 'Synthetic IDML fixture must have an active editable story');
  const firstParagraphStyle = [...baseSession.paragraphStyleIds][0]!;

  const idmlPayloads: Array<[string, Buffer]> = [
    ['Stories/EVIL_UTF16LE.XML', encodeUtf16Le(xxePayload, true)],
    ['META-INF/EVIL_UTF16BE.XML', encodeUtf16Be(xxePayload, true)],
    ['META-INF/EVIL.RELS', encodeUtf16Le(xxeLeNoBom, false)],
  ];
  for (const [entryPath, payload] of idmlPayloads) {
    const poisonedIdml = await cloneZipWithExtraEntry(baseIdml, entryPath, payload);
    await assert.rejects(
      () => inspectIdmlArchiveSession(poisonedIdml, { fileId: 'idml-xxe', fileName: 'poisoned.idml' }),
      /GUVENLIK_IHLALI_XXE/,
      `inspectIdmlArchiveSession must reject ${entryPath}`,
    );
    await assert.rejects(
      () =>
        composeIdmlStories({
          source: poisonedIdml,
          replacements: [
            {
              storyId: activeStory.storyId,
              paragraphs: [{ text: 'test', paragraphStyleId: firstParagraphStyle }],
            },
          ],
        }),
      /GUVENLIK_IHLALI_XXE/,
      `composeIdmlStories must reject ${entryPath}`,
    );
  }

  // DOCX entrypoints: parseDocxBuffer, buildDocxContentLedger, compileDocxFidelity
  const baseDocx = await buildSyntheticDocxBuffer('plain-article');
  const docxPayloads: Array<[string, Buffer]> = [
    ['word/EXTRA_UTF16LE.XML', encodeUtf16Le(xxePayload, true)],
    ['word/_rels/EXTRA_UTF16BE.RELS', encodeUtf16Be(xxePayload, true)],
    ['customXml/MIXED.Xml', Buffer.from('<!DOCTYPE x [<!ELEMENT x ANY>]><x/>', 'utf8')],
  ];
  for (const [entryPath, payload] of docxPayloads) {
    const poisonedDocx = await cloneZipWithExtraEntry(baseDocx, entryPath, payload);
    await assert.rejects(
      () =>
        parseDocxBuffer(poisonedDocx, {
          articleId: 'art-xxe',
          sourceFileId: 'file-xxe',
          fileName: 'poisoned.docx',
        }),
      /GUVENLIK_IHLALI_XXE/,
      `parseDocxBuffer must reject ${entryPath}`,
    );
    await assert.rejects(
      () => buildDocxContentLedger(poisonedDocx, { articleId: 'art-xxe', fileName: 'poisoned.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `buildDocxContentLedger must reject ${entryPath}`,
    );
    await assert.rejects(
      () => compileDocxFidelity(poisonedDocx, { articleId: 'art-xxe', fileName: 'poisoned.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `compileDocxFidelity must reject ${entryPath}`,
    );
  }

  // QC entrypoint: validateIssueCompositionOutput rejects poisoned IDML archives
  const poisonedQcIdml = await cloneZipWithExtraEntry(baseIdml, 'Stories/QC_EVIL.XML', encodeUtf16Be(xxePayload, true));
  await assert.rejects(
    () =>
      validateIssueCompositionOutput(baseIdml, poisonedQcIdml, [
        { storyId: 'u1', paragraphs: [{ text: 'test', paragraphStyleId: 'ParagraphStyle/$ID/NormalParagraphStyle' }] },
      ]),
    /GUVENLIK_IHLALI_XXE/,
  );
});

test('Streaming tag-depth pre-validation rejects deep nesting before parsing while allowing comments and CDATA with angle brackets', () => {
  // Exact boundary: depth 128 allowed, depth 129 rejected
  const atLimit = buildDeepXml(DEFAULT_MAX_XML_DEPTH);
  assert.doesNotThrow(() => validateXmlSecurity(atLimit, 'at-limit.xml'));

  const overLimit = buildDeepXml(DEFAULT_MAX_XML_DEPTH + 1);
  assert.throws(() => validateXmlSecurity(overLimit, 'over-limit.xml'), /GUVENLIK_IHLALI_XML_DEPTH/);
  assert.throws(() => parseSafeDocxXml(overLimit, 'over-limit.xml'), /GUVENLIK_IHLALI_XML_DEPTH/);

  // Self-closing leaf exceeding custom maxDepth is rejected
  const selfClosingOver = buildDeepXml(5, true);
  assert.throws(() => validateXmlSecurity(selfClosingOver, 'self-close.xml', { maxDepth: 4 }), /GUVENLIK_IHLALI_XML_DEPTH/);
  assert.doesNotThrow(() => validateXmlSecurity(selfClosingOver, 'self-close.xml', { maxDepth: 5 }));

  // Comments and CDATA with hundreds of angle brackets / fake tags / quoted '>' attributes pass cleanly
  const noisyBrackets = '<a>'.repeat(300);
  const xmlWithCommentsAndCdata = `<?xml version="1.0" encoding="UTF-8"?>
<root attr="1 > 2 /> 3">
  <!-- ${noisyBrackets} <!DOCTYPE ignored-in-comment> -->
  <content><![CDATA[${noisyBrackets} <!ENTITY ignored-in-cdata>]]></content>
</root>`;
  assert.doesNotThrow(() => validateXmlSecurity(xmlWithCommentsAndCdata, 'comments-cdata.xml', { maxDepth: 4 }));

  const parser = createSafeXmlParser({ cdataPropName: '__cdata', commentPropName: '__comment', preserveOrder: true });
  const ast = parser.parse<unknown[]>(xmlWithCommentsAndCdata, 'comments-cdata.xml', { maxDepth: 4 });
  assert.ok(Array.isArray(ast) && ast.length > 0);

  // Unclosed comment and unclosed CDATA fail closed
  assert.throws(() => validateXmlSecurity('<root><!-- unclosed', 'unclosed-comment.xml'), /GUVENLIK_IHLALI_XML_SYNTAX/);
  assert.throws(() => validateXmlSecurity('<root><![CDATA[unclosed', 'unclosed-cdata.xml'), /GUVENLIK_IHLALI_XML_SYNTAX/);
});

test('XML depth configuration rejects non-finite, fractional, non-positive, and over-ceiling limits', () => {
  const xml = buildDeepXml(MAX_SUPPORTED_XML_DEPTH + 1);
  for (const maxDepth of [Infinity, NaN, 0, -1, 1.5, MAX_SUPPORTED_XML_DEPTH + 1]) {
    assert.throws(
      () => validateXmlSecurity(xml, 'invalid-depth.xml', { maxDepth }),
      /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/,
      `maxDepth=${String(maxDepth)} must fail closed`,
    );
  }
  assert.throws(
    () => createSafeXmlParser({ maxDepth: Infinity }).parse(xml, 'invalid-default-depth.xml'),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/,
  );
  assert.throws(
    () => createSafeXmlParser().parse(xml, 'invalid-override-depth.xml', { maxDepth: NaN }),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/,
  );
  for (const depth of [NaN, Infinity, -Infinity, -1, 1.5]) {
    assert.throws(() => assertXmlTraversalDepth(depth, 128, 'invalid-walker-depth'), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  }
});

test('Recursive OOXML walkers (walkParagraphChildren, collectAllText, collectAcceptedText) enforce DEFAULT_MAX_XML_DEPTH', () => {
  const safeNodes = buildDeepOrderedNodes(10, 'Merhaba');
  assert.equal(collectAllText(safeNodes), 'Merhaba');
  assert.equal(collectAcceptedText(safeNodes), 'Merhaba');

  const deepNodes = buildDeepOrderedNodes(DEFAULT_MAX_XML_DEPTH + 2, 'overflow');
  assert.throws(() => collectAllText(deepNodes), /GUVENLIK_IHLALI_XML_DEPTH/);
  assert.throws(() => collectAcceptedText(deepNodes), /GUVENLIK_IHLALI_XML_DEPTH/);

  const acc = {
    text: '',
    styleVal: null,
    alignment: null,
    hasParagraphDefaultBold: false,
    hasParagraphDefaultItalic: false,
    hasBold: false,
    hasItalic: false,
    hasUnderline: false,
    totalTextRuns: 0,
    formattedTextRuns: 0,
    hasLinks: false,
    hasFootnoteRefs: false,
    hasEndnoteRefs: false,
    footnoteIds: [] as string[],
    endnoteIds: [] as string[],
    hasTrackedChanges: false,
    revisions: [],
    hasDrawingOrImage: false,
    embedRelIds: [] as string[],
    hasMath: false,
    hasUnsupportedConstruct: false,
    unsupportedFlags: new Set<string>(),
  };
  assert.throws(() => walkParagraphChildren(deepNodes, acc), /GUVENLIK_IHLALI_XML_DEPTH/);
  assert.throws(() => collectAllText([], 0, Infinity), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  assert.throws(() => collectAcceptedText([], 0, NaN), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  assert.throws(() => collectAllText([], NaN, 128), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  assert.throws(() => collectAcceptedText([], -Infinity, 128), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  assert.throws(() => walkParagraphChildren([], acc, undefined, 0, 0), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
  assert.throws(() => walkParagraphChildren([], acc, undefined, NaN, 128), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/);
});

test('Canonical .rels resolver handles mixed-case .RELS and UTF-16, and parseDocxBuffer preserves external, type, and ambiguous metadata', async () => {
  const relsXml = `<?xml version="1.0" encoding="UTF-16"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImgOk" Type="${IMAGE_RELATIONSHIP_TYPE}" Target="media/ok.png"/>
  <Relationship Id="rIdImgExt" Type="${IMAGE_RELATIONSHIP_TYPE}" Target="https://example.invalid/pic.png" TargetMode="External"/>
  <Relationship Id="rIdImgAmb" Type="${IMAGE_RELATIONSHIP_TYPE}" Target="media/first.png"/>
  <Relationship Id="rIdImgAmb" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/second.png"/>
</Relationships>`;

  const relsEntries = new Map<string, { buffer: Buffer }>([
    ['word/_rels/document.xml.RELS', { buffer: encodeUtf16Le(relsXml, true) }],
  ]);

  const parsedRels = parseRelationships(relsEntries, 'word/document.xml');
  assert.equal(parsedRels.get('rIdImgOk')?.target, 'media/ok.png');
  assert.equal(parsedRels.get('rIdImgOk')?.external, false);
  assert.equal(parsedRels.get('rIdImgOk')?.type, IMAGE_RELATIONSHIP_TYPE);
  assert.equal(parsedRels.get('rIdImgOk')?.ambiguous, undefined);

  assert.equal(parsedRels.get('rIdImgExt')?.external, true);
  assert.equal(parsedRels.get('rIdImgExt')?.target, 'https://example.invalid/pic.png');

  assert.equal(parsedRels.get('rIdImgAmb')?.ambiguous, true);
  assert.equal(
    parsedRels.get('rIdImgAmb')?.type,
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  );

  // End-to-end parseDocxBuffer with mixed-case UTF-16 .RELS file
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Görsel ilişkileri testi</w:t></w:r>
      <w:r><w:drawing><a:blip r:embed="rIdImgOk"/></w:drawing></w:r>
      <w:r><w:drawing><a:blip r:embed="rIdImgExt"/></w:drawing></w:r>
      <w:r><w:drawing><a:blip r:embed="rIdImgAmb"/></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>`,
  );
  zip.file('word/_rels/document.xml.RELS', encodeUtf16Le(relsXml, true));
  zip.file('word/media/ok.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const docxBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'art-rels-meta',
    sourceFileId: 'file-rels-meta',
    fileName: 'rels-meta.docx',
  });

  assert.equal(article.images.length, 3);
  const okImg = article.images.find((i) => i.targetPath === 'media/ok.png');
  const extImg = article.images.find((i) => i.targetPath === 'https://example.invalid/pic.png');
  const ambImg = article.images.find((i) => i.targetPath === 'media/second.png');

  assert.ok(okImg);
  assert.equal(okImg.external, false);
  assert.equal(okImg.relationshipType, IMAGE_RELATIONSHIP_TYPE);
  assert.equal(okImg.ambiguous, false);

  assert.ok(extImg);
  assert.equal(extImg.external, true);
  assert.equal(extImg.relationshipType, IMAGE_RELATIONSHIP_TYPE);
  assert.equal(extImg.ambiguous, false);

  assert.ok(ambImg);
  assert.equal(ambImg.external, false);
  assert.equal(ambImg.ambiguous, true);
  assert.equal(
    ambImg.relationshipType,
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  );

  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdImgExt') && w.includes('External')),
    'External image relationship must emit an explicit warning',
  );
  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('rIdImgAmb') && w.includes('belirsiz')),
    'Ambiguous image relationship must emit an explicit warning',
  );
});

test('validateIssueCompositionOutput decodes predefined XML entities in composed Story content without enabling DTD/HTML entities', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const paragraphWithEntities = `Ankara ve İzmir'deki "brüt" & <ışık> kırıcılar`;
  const paragraphStyleId = 'ParagraphStyle/Baslik_Ana';

  const composed = await composeIdmlStories({
    source: sourceIdml,
    replacements: [
      {
        storyId: 'u310',
        paragraphs: [
          {
            text: paragraphWithEntities,
            paragraphStyleId,
          },
        ],
      },
    ],
  });

  const qcReport = await validateIssueCompositionOutput(sourceIdml, composed.buffer, [
    {
      storyId: 'u310',
      paragraphs: [
        {
          text: paragraphWithEntities,
          paragraphStyleId,
        },
      ],
    },
  ]);

  assert.equal(qcReport.status, 'passed');
  assert.deepEqual(qcReport.verifiedStories, ['u310']);
});

test('ValidatedXmlDocument token integrity: frozen, unforgeable symbol brand, tighter maxDepth re-validation, and surrogate-pair/NUL checks', () => {
  // 1. Genuine ValidatedXmlDocument is frozen and branded
  const deepXml = buildDeepXml(32);
  const token = decodeAndValidateXmlDocument(Buffer.from(deepXml, 'utf8'), 'deep.xml', { maxDepth: 256 });
  assert.equal(isValidatedXmlDocument(token), true);
  assert.equal(token.entryPath, 'deep.xml');
  assert.equal(token.encoding, 'utf-8');
  assert.equal(token.validatedMaxDepth, 256);
  assert.equal(Object.isFrozen(token), true);

  // Mutating .text or .validatedMaxDepth throws TypeError in strict mode
  assert.throws(() => {
    (token as { text: string }).text = '<!DOCTYPE evil><root/>';
  }, TypeError);
  assert.throws(() => {
    (token as { validatedMaxDepth: number }).validatedMaxDepth = 1;
  }, TypeError);

  // 2. Tighter maxDepth override re-validates a genuine token and fails closed with GUVENLIK_IHLALI_XML_DEPTH
  const parser = createSafeXmlParser();
  assert.throws(
    () => parser.parse(token, 'deep.xml', { maxDepth: 16 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
  assert.throws(
    () => parseSafeDocxXml(token, 'deep.xml', { maxDepth: 16 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );

  // Parsing with >= validatedMaxDepth skips redundant decode/char/structure scans
  resetXmlSecurityGateMetrics();
  const parsedAllowed = parser.parse(token, 'deep.xml', { maxDepth: 256 });
  assert.ok(parsedAllowed);
  const afterTokenMetrics = getXmlSecurityGateMetrics();
  assert.equal(afterTokenMetrics.decodeCount, 0);
  assert.equal(afterTokenMetrics.charScanCount, 0);
  assert.equal(afterTokenMetrics.structureScanCount, 0);

  // 3. Forged plain object mimicking ValidatedXmlDocument without the private symbol brand fails closed
  const forgedXxe = {
    text: '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>',
    entryPath: 'forged.xml',
    encoding: 'utf-8',
    validatedMaxDepth: 1,
  } as unknown as ValidatedXmlDocument;
  assert.equal(isValidatedXmlDocument(forgedXxe), false);
  assert.throws(() => parser.parse(forgedXxe, 'forged.xml'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => parseSafeDocxXml(forgedXxe, 'forged.xml'), /GUVENLIK_IHLALI_XXE/);

  const forgedDeep = {
    text: buildDeepXml(20),
    entryPath: 'forged-deep.xml',
    encoding: 'utf-8',
    validatedMaxDepth: 1,
  } as unknown as ValidatedXmlDocument;
  assert.throws(() => parser.parse(forgedDeep, 'forged-deep.xml', { maxDepth: 16 }), /GUVENLIK_IHLALI_XML_DEPTH/);
  assert.throws(() => parseSafeDocxXml(forgedDeep, 'forged-deep.xml', { maxDepth: 16 }), /GUVENLIK_IHLALI_XML_DEPTH/);

  // Forged object with valid XML still triggers full validation (cannot skip scan)
  const forgedValid = {
    text: '<root><item>Merhaba İıŞşĞğÜüÖöÇç</item></root>',
    entryPath: 'forged-valid.xml',
    encoding: 'utf-8',
    validatedMaxDepth: 128,
  } as unknown as ValidatedXmlDocument;
  resetXmlSecurityGateMetrics();
  const forgedParsed = parser.parse<{ root: { item: string } }>(forgedValid, 'forged-valid.xml');
  assert.equal(forgedParsed.root.item, 'Merhaba İıŞşĞğÜüÖöÇç');
  const forgedMetrics = getXmlSecurityGateMetrics();
  assert.equal(forgedMetrics.charScanCount, 1);
  assert.equal(forgedMetrics.structureScanCount, 1);

  // Non-string forged input fails closed
  assert.throws(
    () => parser.parse({ text: 123 } as unknown as ValidatedXmlDocument, 'bad-input.xml'),
    /GUVENLIK_IHLALI_XML_INPUT/,
  );

  // 4. Zero-allocation charCodeAt surrogate-pair, illegal char, and NUL precedence checks
  const validSupplementary = '<root><emoji>😀</emoji><trText>İstanbul ışıkları ŞĞÜÖÇİ</trText></root>';
  const suppDoc = decodeAndValidateXmlDocument(Buffer.from(validSupplementary, 'utf8'), 'supp.xml');
  assert.equal(suppDoc.text, validSupplementary);

  // Unpaired high surrogate (at end and followed by ASCII), unpaired low surrogate, U+FFFE, U+FFFF
  assert.throws(() => validateXmlSecurity(`<root>\uD800</root>`, 'high-ascii.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);
  assert.throws(() => validateXmlSecurity(`<root>\uD800`, 'high-eof.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);
  assert.throws(() => validateXmlSecurity(`<root>\uDC00</root>`, 'low-unpaired.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);
  assert.throws(() => validateXmlSecurity(`<root>\uFFFE</root>`, 'fffe.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);
  assert.throws(() => validateXmlSecurity(`<root>\uFFFF</root>`, 'ffff.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);

  // NUL precedence over earlier illegal control character (0x01 before 0x00 must still throw XML_ENCODING)
  assert.throws(() => validateXmlSecurity('<root>\x01\x00</root>', 'nul-precedence.xml'), /GUVENLIK_IHLALI_XML_ENCODING/);

  // scanArchiveXmlDocuments returns branded ValidatedXmlDocument entries for .xml/.rels only
  const archiveDocs = scanArchiveXmlDocuments(
    new Map([
      ['word/document.xml', { buffer: Buffer.from('<root/>', 'utf8') }],
      ['word/_rels/document.xml.RELS', { buffer: Buffer.from('<Relationships/>', 'utf8') }],
      ['word/media/pic.png', { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
    ]),
  );
  assert.equal(archiveDocs.size, 2);
  assert.equal(isValidatedXmlDocument(archiveDocs.get('word/document.xml')), true);
  assert.equal(isValidatedXmlDocument(archiveDocs.get('word/_rels/document.xml.RELS')), true);
  assert.equal(archiveDocs.has('word/media/pic.png'), false);
});
