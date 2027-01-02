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
  parseSafeXml,
  validateXmlSecurity,
} from '../packages/idml-core/src/index.ts';
import { analyzeStoryXml, composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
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

test('validateXml10Characters charCodeAt loop preserves exact XML 1.0 parity, surrogate handling, and NUL precedence', () => {
  // Valid ASCII, Turkish UTF-8, allowed whitespace, BMP boundaries, and valid surrogate pairs
  const validPayload =
    '<?xml version="1.0" encoding="UTF-8"?><root>\t\n\r ASCII ŞĞÜÖÇİ şğüöçı Iİıi \uD7FF\uE000\uFFFD 😀 𝄞 \uD800\uDC00 \uDBFF\uDFFF</root>';
  assert.doesNotThrow(() => validateXmlSecurity(validPayload, 'valid-chars.xml'));
  assert.equal(
    decodeAndValidateXmlBuffer(Buffer.from(validPayload, 'utf8'), 'valid-chars.xml'),
    validPayload,
  );

  // Rejected C0 controls, U+FFFE, U+FFFF, lone high surrogates, and lone low surrogates
  const rejectedCases: Array<[string, string, RegExp]> = [
    ['C0 0x01', '<root>\x01</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+1\)/],
    ['C0 0x08', '<root>\x08</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+8\)/],
    ['C0 0x0B', '<root>\x0b</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+B\)/],
    ['C0 0x0C', '<root>\x0c</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+C\)/],
    ['C0 0x1F', '<root>\x1f</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+1F\)/],
    ['U+FFFE', '<root>\uFFFE</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+FFFE\)/],
    ['U+FFFF', '<root>\uFFFF</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+FFFF\)/],
    ['lone high surrogate before tag', '<root>\uD800</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+D800\)/],
    ['lone high surrogate at EOF', '<root/>' + '\uDBFF', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+DBFF\)/],
    ['consecutive high surrogates', '<root>\uD800\uD801</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+D800\)/],
    ['lone low surrogate', '<root>\uDC00</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+DC00\)/],
    ['lone low surrogate 0xDFFF', '<root>\uDFFF</root>', /GUVENLIK_IHLALI_XML_CHARACTER.*U\+DFFF\)/],
  ];

  for (const [label, xml, pattern] of rejectedCases) {
    assert.throws(() => validateXmlSecurity(xml, `${label}.xml`), pattern, `validateXmlSecurity must reject ${label}`);
  }

  // NUL check precedence: NUL must throw GUVENLIK_IHLALI_XML_ENCODING before XML 1.0 character error
  assert.throws(
    () => validateXmlSecurity('<root>\x01\0\uFFFE</root>', 'nul-precedence.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<root>\x01\0</root>', 'utf8'), 'nul-buf-precedence.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
});

test('decodeAndValidateXmlBuffer enforces full encoding, prolog, DTD, syntax, and depth checks in a single pass', () => {
  // Invalid UTF-8 bytes
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from([0x3c, 0x72, 0x3e, 0xff, 0xfe, 0x3c, 0x2f, 0x72, 0x3e]), 'bad-utf8.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  // UTF-32 and EBCDIC
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x3c]), 'utf32.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from([0x4c, 0x6f, 0xa7, 0x94, 0x40, 0x40]), 'ebcdic.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  // Mismatched prolog encoding
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<?xml version="1.0" encoding="ISO-8859-9"?><root/>', 'utf8'), 'iso.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING/,
  );
  // DTD / ENTITY, unclosed comment, unclosed CDATA, and maxDepth overflow
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<!DOCTYPE x><root/>', 'utf8'), 'dtd.xml'),
    /GUVENLIK_IHLALI_XXE/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<root><!-- unclosed', 'utf8'), 'comment.xml'),
    /GUVENLIK_IHLALI_XML_SYNTAX/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from('<root><![CDATA[unclosed', 'utf8'), 'cdata.xml'),
    /GUVENLIK_IHLALI_XML_SYNTAX/,
  );
  assert.throws(
    () => decodeAndValidateXmlBuffer(Buffer.from(buildDeepXml(5), 'utf8'), 'deep.xml', { maxDepth: 4 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
  assert.doesNotThrow(() => decodeAndValidateXmlBuffer(Buffer.from(buildDeepXml(4), 'utf8'), 'ok-depth.xml', { maxDepth: 4 }));
});

test('parseSafeDocxXml memoizes parsers safely, resets entity counters between calls, and enforces limits', () => {
  const xmlWithFiveEntities = '<root><t>&amp;&lt;&gt;&quot;&apos; ŞĞÜÖÇİ</t></root>';
  const xmlWithSixEntities = '<root><t>&amp;&lt;&gt;&quot;&apos;&amp;</t></root>';

  // Back-to-back valid calls at exact custom limit must never accumulate counters across calls
  for (let i = 0; i < 5; i += 1) {
    const parsedOrdered = parseSafeDocxXml<Array<{ root: Array<{ t: Array<{ '#text': string }> }> }>>(
      xmlWithFiveEntities,
      `doc-${i}.xml`,
      { preserveOrder: true, maxTotalExpansions: 5, maxExpandedLength: 5 },
    );
    assert.equal(parsedOrdered[0]?.root?.[0]?.t?.[0]?.['#text'], `&<>"' ŞĞÜÖÇİ`);

    const parsedUnordered = parseSafeDocxXml<{ root: { t: string } }>(
      xmlWithFiveEntities,
      `doc-u-${i}.xml`,
      { preserveOrder: false, maxTotalExpansions: 5, maxExpandedLength: 5 },
    );
    assert.equal(parsedUnordered.root.t, `&<>"' ŞĞÜÖÇİ`);
  }

  // Oversized payload fails closed, and the cached parser still recovers cleanly on the next valid call
  assert.throws(
    () =>
      parseSafeDocxXml(xmlWithSixEntities, 'over-limit.xml', {
        preserveOrder: true,
        maxTotalExpansions: 5,
        maxExpandedLength: 5,
      }),
    /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/,
  );
  const recovered = parseSafeDocxXml<Array<{ root: Array<{ t: Array<{ '#text': string }> }> }>>(
    xmlWithFiveEntities,
    'recovered.xml',
    { preserveOrder: true, maxTotalExpansions: 5, maxExpandedLength: 5 },
  );
  assert.equal(recovered[0]?.root?.[0]?.t?.[0]?.['#text'], `&<>"' ŞĞÜÖÇİ`);

  // Default cached parsers respect per-call maxDepth overrides and fail closed on invalid maxDepth
  assert.throws(
    () => parseSafeDocxXml(buildDeepXml(5), 'deep-default-cache.xml', { maxDepth: 4 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
  assert.throws(
    () => parseSafeDocxXml('<root/>', 'bad-depth-default-cache.xml', { maxDepth: NaN }),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG/,
  );
  assert.doesNotThrow(() =>
    parseSafeDocxXml('<root><t>İstanbul &amp; İzmir</t></root>', 'default-ordered.xml', { preserveOrder: true }),
  );
  assert.doesNotThrow(() =>
    parseSafeDocxXml('<root><t>İstanbul &amp; İzmir</t></root>', 'default-unordered.xml', { preserveOrder: false }),
  );

  // Bounded cache handles > 16 distinct custom limit configurations without error
  for (let limit = 10; limit < 30; limit += 1) {
    const res = parseSafeDocxXml<{ root: { t: string } }>(
      '<root><t>a &amp; b</t></root>',
      `custom-${limit}.xml`,
      { preserveOrder: false, maxTotalExpansions: limit, maxExpandedLength: limit * 2 },
    );
    assert.equal(res.root.t, 'a & b');
  }
});

test('analyzeStoryXml still throws GUVENLIK_IHLALI_XXE and GUVENLIK_IHLALI_XML_DEPTH on direct malicious calls', () => {
  const xxeStory =
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><idPkg:Story><Story Self="u1"/></idPkg:Story>';
  assert.throws(() => analyzeStoryXml(xxeStory, 'Stories/Evil.xml'), /GUVENLIK_IHLALI_XXE/);

  const deepStory = buildDeepXml(DEFAULT_MAX_XML_DEPTH + 1);
  assert.throws(() => analyzeStoryXml(deepStory, 'Stories/Deep.xml'), /GUVENLIK_IHLALI_XML_DEPTH/);

  const validStory =
    '<?xml version="1.0" encoding="UTF-8"?><idPkg:Story><Story Self="u42"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>İstanbul &amp; İzmir</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>';
  const analyzed = analyzeStoryXml(validStory, 'Stories/Story_u42.xml');
  assert.ok(analyzed);
  assert.equal(analyzed.storyId, 'u42');
  assert.equal(analyzed.fullText, 'İstanbul & İzmir');
});

test('Streaming XML tokenizer fails closed on every malformed syntax evasion vector with deterministic offsets', () => {
  const syntaxErrorCases: Array<[string, string, number]> = [
    [
      'unterminated double quote hiding DOCTYPE',
      '<root a="unterminated><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x/>',
      22,
    ],
    [
      'unterminated single quote hiding deep nesting',
      `<root a='unterminated>${buildDeepXml(DEFAULT_MAX_XML_DEPTH + 10)}`,
      22,
    ],
    ['unterminated double quote at EOF', '<root a="unterminated>', 8],
    ['unterminated single quote at EOF', "<root a='unterminated>", 8],
    ['unclosed opening tag with attr', '<root attr="1"', 0],
    ['unclosed opening tag name', '<root', 0],
    ['malformed self-closing tag with space', '<root / >', 6],
    ['malformed self-closing tag with char', '<root /a>', 6],
    ['unquoted attribute value', '<root a=1/>', 8],
    ['valueless attribute', '<root a/>', 7],
    ['missing whitespace between attributes', '<root a="1"b="2"/>', 11],
    ['raw < inside double-quoted attribute', '<root a="x<y"/>', 10],
    ['raw < inside single-quoted attribute', "<root a='x<y'/>", 10],
    ['stray ]]> in text', '<root>hello]]>world</root>', 11],
    ['duplicate ]]> after CDATA', '<root><![CDATA[ok]]>]]></root>', 20],
    ['unclosed processing instruction', '<?xml version="1.0"', 0],
    ['malformed processing instruction target', '<? ?>', 0],
    ['unclosed comment', '<root><!-- open', 6],
    ['unclosed CDATA', '<root><![CDATA[open', 6],
    ['bare < in text', '<root>1 < 2</root>', 8],
    ['trailing < at EOF', '<root/><', 7],
    ['unclosed closing tag', '<root></root', 6],
    ['malformed closing tag with attr', '<root></root a="1">', 13],
    ['empty closing tag', '</>', 0],
    ['unmatched closing tag at root', '</root>', 0],
    ['unmatched trailing closing tag', '<root/></extra>', 7],
    ['mismatched closing tag', '<a><b></a></b>', 6],
    ['unclosed root element', '<root><child/>', 14],
  ];

  for (const [label, payload, expectedOffset] of syntaxErrorCases) {
    assert.throws(
      () => validateXmlSecurity(payload, `${label}.xml`),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /GUVENLIK_IHLALI_XML_SYNTAX/);
        assert.match(err.message, new RegExp(`offset ${expectedOffset}\\b`), `${label}: ${err.message}`);
        return true;
      },
      `validateXmlSecurity must reject ${label}`,
    );
  }

  // DOCX safe-xml-parser delegates directly to validateXmlSecurity and fails closed on evasion payloads
  assert.throws(
    () => parseSafeDocxXml('<w:document a="unterminated><!DOCTYPE x><w:body/>', 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_SYNTAX.*offset 28\b/,
  );
  assert.throws(
    () => parseSafeDocxXml('<w:document a="unterminated>', 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_SYNTAX.*offset 14\b/,
  );
  assert.throws(
    () => parseSafeDocxXml('<w:document><w:body></w:document>', 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_SYNTAX.*offset 20\b/,
  );
});

test('Streaming XML tokenizer BANG_DECL rejects DTD keywords with XXE and unknown <! declarations with XML_SYNTAX', () => {
  const xxeCases: Array<[string, string]> = [
    ['DOCTYPE', '<!DOCTYPE x><root/>'],
    ['lowercase doctype', '<!doctype x><root/>'],
    ['whitespace before DOCTYPE', '<!   DOCTYPE x><root/>'],
    ['ENTITY', '<!ENTITY x "y"><root/>'],
    ['ELEMENT', '<!ELEMENT x ANY><root/>'],
    ['ATTLIST', '<!ATTLIST x a CDATA #IMPLIED><root/>'],
  ];

  for (const [label, payload] of xxeCases) {
    assert.throws(
      () => validateXmlSecurity(payload, `${label}.xml`),
      /GUVENLIK_IHLALI_XXE.*offset 0\b/,
      `BANG_DECL must reject ${label} with GUVENLIK_IHLALI_XXE`,
    );
  }

  const forbiddenBangDeclCases: Array<[string, string, number]> = [
    ['NOTATION declaration', '<!NOTATION gif SYSTEM "image/gif"><root/>', 0],
    ['unknown declaration hiding nested DOCTYPE', '<!UNKNOWN <!DOCTYPE x>><root/>', 0],
    ['bare <! at EOF', '<root/><!', 7],
    ['whitespace before comment marker', '<! -- not a comment --><root/>', 0],
  ];

  for (const [label, payload, expectedOffset] of forbiddenBangDeclCases) {
    assert.throws(
      () => validateXmlSecurity(payload, `${label}.xml`),
      new RegExp(`GUVENLIK_IHLALI_XML_SYNTAX.*offset ${expectedOffset}\\b`),
      `BANG_DECL must reject ${label} with GUVENLIK_IHLALI_XML_SYNTAX`,
    );
  }
});

test('Streaming XML tokenizer enforces depth with interleaved closing tags and preserves Turkish/Unicode XML 1.0 constructs', () => {
  // Interleaved valid closing tags cannot bypass depth ceiling on a deeper sibling branch
  const interleavedXml = '<a><b><c/></b><b><c><d><e/></d></c></b></a>';
  assert.throws(
    () => validateXmlSecurity(interleavedXml, 'interleaved-over.xml', { maxDepth: 4 }),
    /GUVENLIK_IHLALI_XML_DEPTH/,
  );
  assert.doesNotThrow(() => validateXmlSecurity(interleavedXml, 'interleaved-ok.xml', { maxDepth: 5 }));

  // Unmatched closing tags before deep nesting fail closed immediately instead of resetting depth
  const fakeClosePrefix = '</a>'.repeat(20) + buildDeepXml(5);
  assert.throws(
    () => validateXmlSecurity(fakeClosePrefix, 'fake-close-prefix.xml', { maxDepth: 4 }),
    /GUVENLIK_IHLALI_XML_SYNTAX.*offset 0\b/,
  );

  // Valid UTF-8 Turkish/Unicode element & attribute names, PIs, comments, CDATA, and quoted '>' / '/>'
  const turkishXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<?aid style="50" type="document" ?>' +
    '<!-- Türkçe yorum: ŞĞÜÖÇİ -->' +
    '<Başlık_Ana nitelik_şğü="değer > 1 /> \'tek\'" diğer=\'çift "tırnak" > 0\'>' +
    '<İçerik xml:space="preserve"><![CDATA[a < b && c > d]]>İstanbul ŞĞÜÖÇİ</İçerik>' +
    '</Başlık_Ana>';
  assert.doesNotThrow(() => validateXmlSecurity(turkishXml, 'turkish-valid.xml', { maxDepth: 2 }));
  assert.throws(() => validateXmlSecurity(turkishXml, 'turkish-shallow.xml', { maxDepth: 1 }), /GUVENLIK_IHLALI_XML_DEPTH/);
});
