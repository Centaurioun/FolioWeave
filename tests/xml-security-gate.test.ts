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
  detectAndDecodeXmlBuffer,
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
  isXmlOrRelsPath,
  parseSafeXml,
  validateXmlSecurity,
} from '../packages/idml-core/src/index.ts';
import { xmlSecurityGateHooks } from '../packages/idml-core/src/xml-security-gate.ts';
import { analyzeStoryXml, composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
  parseSafeDocxXml,
  walkParagraphChildren,
} from '../packages/docx-core/src/index.ts';
import { SAFE_DOCX_XML_ENTITY_LIMITS } from '../packages/docx-core/src/safe-xml-parser.ts';
import {
  collectAcceptedText,
  collectAllText,
  extractRawNotes,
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

test('XML 1.0 charCodeAt character validation accepts valid BMP/Turkish/surrogate pairs and rejects illegal controls, noncharacters, and lone surrogates', () => {
  const validXml =
    '<root>ASCII\t\n\r Turkish: ŞĞÜÖÇİı Boundaries: \uD7FF\uE000\uFFFD Supplementary: \u{10000}\u{1F600}\u{1D49C}\u{10FFFF}</root>';
  assert.doesNotThrow(() => validateXmlSecurity(validXml, 'valid-chars.xml'));
  assert.equal(decodeAndValidateXmlBuffer(Buffer.from(validXml, 'utf8'), 'valid-chars.xml'), validXml);

  // Reject all illegal C0 control characters (0x01..0x08, 0x0B, 0x0C, 0x0E..0x1F)
  const illegalC0Codes = [
    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    0x0b, 0x0c,
    0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ];
  for (const code of illegalC0Codes) {
    const payload = `<root>${String.fromCharCode(code)}</root>`;
    assert.throws(
      () => validateXmlSecurity(payload, `c0-${code}.xml`),
      /GUVENLIK_IHLALI_XML_CHARACTER/,
      `C0 code 0x${code.toString(16)} must be rejected`,
    );
  }

  // Reject U+FFFE and U+FFFF
  for (const code of [0xfffe, 0xffff]) {
    assert.throws(
      () => validateXmlSecurity(`<root>${String.fromCharCode(code)}</root>`, `nonchar-${code}.xml`),
      /GUVENLIK_IHLALI_XML_CHARACTER/,
    );
  }

  // Reject lone high surrogates (mid-string, followed by non-low, and at EOF) and lone low surrogates
  assert.throws(
    () => validateXmlSecurity(`<root>\uD800x</root>`, 'lone-high-mid.xml'),
    /GUVENLIK_IHLALI_XML_CHARACTER/,
  );
  assert.throws(
    () => validateXmlSecurity(`<root>\uDBFF`, 'lone-high-eof.xml'),
    /GUVENLIK_IHLALI_XML_CHARACTER/,
  );
  assert.throws(
    () => validateXmlSecurity(`<root>\uDC00</root>`, 'lone-low.xml'),
    /GUVENLIK_IHLALI_XML_CHARACTER/,
  );

  // NUL byte precedence remains GUVENLIK_IHLALI_XML_ENCODING even when illegal XML 1.0 chars also exist
  assert.throws(
    () => validateXmlSecurity('<root>\x01\0\uD800</root>', 'nul-precedence.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<root>\x01\0</root>', 'utf8'), 'nul-buf-precedence.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
});

test('Direct callers of analyzeStoryXml, parseRelationships, extractRawNotes, and parseSafeDocxXml enforce full XML security without prevalidated maps', () => {
  const xxeStory =
    '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Story Self="u1"><ParagraphStyleRange><CharacterStyleRange><Content>&xxe;</Content></CharacterStyleRange></ParagraphStyleRange></Story>';
  assert.throws(() => analyzeStoryXml(xxeStory, 'Stories/Story_u1.xml'), /GUVENLIK_IHLALI_XXE/);
  assert.throws(() => analyzeStoryXml('<Story Self="u1">\x07</Story>', 'Stories/Story_u1.xml'), /GUVENLIK_IHLALI_XML_CHARACTER/);
  assert.throws(() => analyzeStoryXml(buildDeepXml(DEFAULT_MAX_XML_DEPTH + 2), 'Stories/Story_deep.xml'), /GUVENLIK_IHLALI_XML_DEPTH/);

  const xxeRels = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE r [<!ENTITY e "x">]><Relationships><Relationship Id="rId1" Target="media/a.png"/></Relationships>',
    'utf8',
  );
  const relEntries = new Map([['word/_rels/document.xml.rels', { buffer: xxeRels }]]);
  assert.throws(() => parseRelationships(relEntries, 'word/document.xml'), /GUVENLIK_IHLALI_XXE/);

  const xxeNotes = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE n [<!ENTITY e "x">]><w:footnotes><w:footnote w:id="1"><w:p><w:r><w:t>&e;</w:t></w:r></w:p></w:footnote></w:footnotes>',
    'utf8',
  );
  const noteEntries = new Map([['word/footnotes.xml', { buffer: xxeNotes }]]);
  assert.throws(() => extractRawNotes(noteEntries, 'word/footnotes.xml', 'footnote'), /GUVENLIK_IHLALI_XXE/);

  // parseSafeDocxXml fails closed on raw buffers and stricter maxDepth even if prevalidated: true is passed
  assert.throws(
    () => parseSafeDocxXml(xxeNotes, 'word/footnotes.xml', { prevalidated: true }),
    /GUVENLIK_IHLALI_XXE/,
  );
  assert.throws(
    () => parseSafeDocxXml(buildDeepXml(12), 'word/document.xml', { prevalidated: true, maxDepth: 8 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
  assert.throws(
    () => parseSafeDocxXml('<root/>', 'word/document.xml', { prevalidated: true, maxDepth: 0 }),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/,
  );
});

test('Cached parseSafeDocxXml instances allocate zero XMLParser instances per part and reset bounded entity counters on every parse', () => {
  let parserAllocations = 0;
  xmlSecurityGateHooks.observer = {
    onParserCreate: () => {
      parserAllocations += 1;
    },
  };
  try {
    // Repeat parses with 6,000 entities each (total 12,000 > 10,000 default limit across 2 calls)
    const underLimitXml = `<w:t>${'&amp;'.repeat(6_000)}</w:t>`;
    const first = parseSafeDocxXml<OrderedXmlNode[]>(underLimitXml, 'word/document.xml');
    const second = parseSafeDocxXml<OrderedXmlNode[]>(underLimitXml, 'word/document.xml', { prevalidated: true });
    const unordered = parseSafeDocxXml<{ 'w:t': string }>('<w:t>ŞĞÜÖÇİ &amp; &lt;ok&gt;</w:t>', 'word/document.xml', {
      preserveOrder: false,
    });
    assert.ok(Array.isArray(first));
    assert.ok(Array.isArray(second));
    assert.equal(unordered['w:t'], 'ŞĞÜÖÇİ & <ok>');
    assert.equal(parserAllocations, 0, 'Default parseSafeDocxXml calls must reuse cached module-scoped parsers');

    // Payload exceeding default maxTotalExpansions (10,000) must still be rejected
    const overExpansionsXml = `<w:t>${'&amp;'.repeat(SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions + 1)}</w:t>`;
    assert.throws(
      () => parseSafeDocxXml(overExpansionsXml, 'word/document.xml', { prevalidated: true }),
      /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/,
    );

    // Subsequent valid parse after an error must still succeed (counter reset before parse)
    const afterError = parseSafeDocxXml<OrderedXmlNode[]>('<w:t>&amp;</w:t>', 'word/document.xml', {
      prevalidated: true,
    });
    assert.ok(Array.isArray(afterError));
    assert.equal(parserAllocations, 0);

    // Custom maxExpandedLength limit is enforced
    assert.throws(
      () => parseSafeDocxXml('<w:t>&amp;&amp;&amp;</w:t>', 'word/document.xml', { maxExpandedLength: 2 }),
      /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/,
    );
  } finally {
    xmlSecurityGateHooks.observer = null;
  }
});

test('Single-pass invariant: inspectIdmlBuffer, parseDocxBuffer, buildDocxContentLedger, and compileDocxFidelity decode and validate each XML/.rels entry exactly once', async () => {
  const idmlBuffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const idmlZip = await JSZip.loadAsync(idmlBuffer);
  const expectedIdmlXmlEntries = Object.keys(idmlZip.files).filter(
    (name) => !idmlZip.files[name]!.dir && isXmlOrRelsPath(name),
  );

  const docxBuffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const docxWithExtras = await cloneZipWithExtraEntry(
    docxBuffer,
    'word/header1.xml',
    '<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Üstbilgi ŞĞÜÖÇİ</w:t></w:r></w:p></w:hdr>',
  );
  const docxZip = await JSZip.loadAsync(docxWithExtras);
  const expectedDocxXmlEntries = Object.keys(docxZip.files).filter(
    (name) => !docxZip.files[name]!.dir && isXmlOrRelsPath(name),
  );

  const measureSinglePass = async (fn: () => Promise<unknown>, expectedEntries: string[], label: string) => {
    const decodes = new Map<string, number>();
    const charScans = new Map<string, number>();
    const structureScans = new Map<string, number>();
    let parserCreations = 0;

    xmlSecurityGateHooks.observer = {
      onBufferDecode: (p) => decodes.set(p, (decodes.get(p) ?? 0) + 1),
      onCharScan: (p) => charScans.set(p, (charScans.get(p) ?? 0) + 1),
      onStructureScan: (p) => structureScans.set(p, (structureScans.get(p) ?? 0) + 1),
      onParserCreate: () => {
        parserCreations += 1;
      },
    };
    try {
      await fn();
    } finally {
      xmlSecurityGateHooks.observer = null;
    }

    assert.equal(parserCreations, 0, `${label}: expected 0 XMLParser allocations`);
    assert.equal(decodes.size, expectedEntries.length, `${label}: decode entry count mismatch`);

    const archiveCharScans = [...charScans.keys()].filter((p) => !p.includes('#'));
    const archiveStructureScans = [...structureScans.keys()].filter((p) => !p.includes('#'));
    assert.equal(archiveCharScans.length, expectedEntries.length, `${label}: archive charScan entry count mismatch`);
    assert.equal(archiveStructureScans.length, expectedEntries.length, `${label}: archive structureScan entry count mismatch`);

    for (const entryPath of expectedEntries) {
      assert.equal(decodes.get(entryPath), 1, `${label}: ${entryPath} decoded ${decodes.get(entryPath)} times`);
      assert.equal(charScans.get(entryPath), 1, `${label}: ${entryPath} char-scanned ${charScans.get(entryPath)} times`);
      assert.equal(structureScans.get(entryPath), 1, `${label}: ${entryPath} structure-scanned ${structureScans.get(entryPath)} times`);
    }
  };

  await measureSinglePass(
    () => inspectIdmlBuffer(idmlBuffer, { fileId: 'sp-idml', fileName: 'sp.idml' }),
    expectedIdmlXmlEntries,
    'inspectIdmlBuffer',
  );
  await measureSinglePass(
    () => parseDocxBuffer(docxWithExtras, { articleId: 'sp-art', sourceFileId: 'sp-docx', fileName: 'sp.docx' }),
    expectedDocxXmlEntries,
    'parseDocxBuffer',
  );
  await measureSinglePass(
    () => buildDocxContentLedger(docxWithExtras, { articleId: 'sp-art', sourceFileId: 'sp-docx', fileName: 'sp.docx' }),
    expectedDocxXmlEntries,
    'buildDocxContentLedger',
  );
  await measureSinglePass(
    () => compileDocxFidelity(docxWithExtras, { articleId: 'sp-art', sourceFileId: 'sp-docx', fileName: 'sp.docx' }),
    expectedDocxXmlEntries,
    'compileDocxFidelity',
  );
});

