import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  assertXmlBufferStrictUtf8,
  assertXmlBufferUtf8Safe,
  inspectIdmlArchiveSession,
} from '../packages/idml-core/src/index.ts';
import { geometryParser } from '../packages/idml-core/src/composer/multi-frame.ts';
import {
  assertXmlNestingDepth,
  buildDocxContentLedger,
  compileDocxFidelity,
  createEmptyParagraphExtraction,
  parseDocxBuffer,
  parseSafeDocxXml,
  SAFE_DOCX_XML_MAX_DEPTH,
  walkParagraphChildren,
} from '../packages/docx-core/src/index.ts';
import {
  collectAcceptedText,
  collectAllText,
  MAX_OOXML_TRAVERSAL_DEPTH,
  type OrderedXmlNode,
} from '../packages/docx-core/src/ooxml-traversal.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { issueCompositionQcXmlParser } from '../src/server/issue-composition-qc.ts';

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

function encodeUtf16BeWithBom(text: string): Buffer {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1]!;
    be[i + 1] = le[i]!;
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
}

function encodeNulInterleaved(text: string): Buffer {
  return Buffer.from(text, 'utf16le');
}

async function buildCustomDocx(extraEntries: Record<string, string | Buffer> = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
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
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Temiz UTF-8 paragraf &amp; metin.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  for (const [entryPath, content] of Object.entries(extraEntries)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildCustomIdmlWithEntry(entryPath: string, content: string | Buffer): Promise<Buffer> {
  const base = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const zip = await JSZip.loadAsync(base);
  zip.file(entryPath, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildDeepNestedXml(depth: number, selfClosingLeaf = false): string {
  const opens: string[] = [];
  const closes: string[] = [];
  for (let i = 0; i < depth; i++) {
    if (selfClosingLeaf && i === depth - 1) {
      opens.push(`<n${i}/>`);
    } else {
      opens.push(`<n${i}>`);
      closes.push(`</n${i}>`);
    }
  }
  closes.reverse();
  return `<?xml version="1.0" encoding="UTF-8"?>${opens.join('')}${selfClosingLeaf ? '' : 'ok'}${closes.join('')}`;
}

function buildDeepOrderedNodes(depth: number, tagName = 'w:sdt'): OrderedXmlNode[] {
  let current: OrderedXmlNode[] = [{ 'w:t': [{ '#text': 'leaf' }] }];
  for (let i = 0; i < depth; i++) {
    current = [{ [tagName]: current }];
  }
  return current;
}

test('assertXmlBufferStrictUtf8 rejects UTF-16LE, UTF-16BE, UTF-32LE/BE, NUL bytes, invalid UTF-8, and non-UTF-8 prolog', () => {
  const payload = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe "pwn">]><root/>';

  assert.throws(
    () => assertXmlBufferStrictUtf8(encodeUtf16LeWithBom(payload), 'Stories/Story_u1.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING.*UTF-16LE.*UTF-8/i
  );
  assert.throws(
    () => assertXmlBufferStrictUtf8(encodeUtf16BeWithBom(payload), 'Stories/Story_u1.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING.*UTF-16BE.*UTF-8/i
  );
  assert.throws(
    () =>
      assertXmlBufferStrictUtf8(
        Buffer.concat([Buffer.from([0x00, 0x00, 0xfe, 0xff]), Buffer.from('<r/>', 'utf8')]),
        'Stories/Story_u1.xml'
      ),
    /GUVENLIK_IHLALI_XML_ENCODING.*UTF-32BE.*UTF-8/i
  );
  assert.throws(
    () =>
      assertXmlBufferStrictUtf8(
        Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from('<r/>', 'utf8')]),
        'Stories/Story_u1.xml'
      ),
    /GUVENLIK_IHLALI_XML_ENCODING.*UTF-32LE.*UTF-8/i
  );
  assert.throws(
    () => assertXmlBufferStrictUtf8(encodeNulInterleaved(payload), 'Stories/Story_u1.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING.*NUL.*UTF-8/i
  );
  assert.throws(
    () => assertXmlBufferStrictUtf8(Buffer.from([0x3c, 0x72, 0xff, 0x3e]), 'Stories/Story_u1.xml'),
    /GUVENLIK_IHLALI_XML_ENCODING.*UTF-8/i
  );
  assert.throws(
    () =>
      assertXmlBufferStrictUtf8(
        Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><root/>', 'utf8'),
        'Stories/Story_u1.xml'
      ),
    /GUVENLIK_IHLALI_XML_ENCODING.*iso-8859-1.*UTF-8/i
  );

  // Clean UTF-8 with and without UTF-8 BOM passes
  const utf8WithBom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('<?xml version="1.0" encoding="UTF-8"?><root>Türkçe şğüöçıİ</root>', 'utf8'),
  ]);
  const decoded = assertXmlBufferUtf8Safe(utf8WithBom, 'Stories/Story_u1.xml');
  assert.ok(decoded.includes('Türkçe şğüöçıİ'));
});

test('inspectIdmlArchiveSession rejects UTF-16LE, UTF-16BE, and NUL-interleaved XML entries', async () => {
  const xxePayload = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe "pwn">]><Story/>';
  const payloads: Array<{ label: string; buf: Buffer }> = [
    { label: 'UTF-16LE', buf: encodeUtf16LeWithBom(xxePayload) },
    { label: 'UTF-16BE', buf: encodeUtf16BeWithBom(xxePayload) },
    { label: 'NUL-interleaved', buf: encodeNulInterleaved(xxePayload) },
  ];

  for (const { label, buf } of payloads) {
    const idml = await buildCustomIdmlWithEntry('Stories/Story_extra.xml', buf);
    await assert.rejects(
      () => inspectIdmlArchiveSession(idml, { fileId: `idml-${label}`, fileName: `${label}.idml` }),
      /GUVENLIK_IHLALI_XML_ENCODING/,
      `inspectIdmlArchiveSession must reject ${label} XML entry`
    );
  }
});

test('DOCX entrypoints reject UTF-16LE, UTF-16BE, and NUL-interleaved XML buffers', async () => {
  const xxePayload = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE foo [<!ENTITY xxe "pwn">]><root/>';
  const payloads: Array<{ label: string; buf: Buffer }> = [
    { label: 'UTF-16LE', buf: encodeUtf16LeWithBom(xxePayload) },
    { label: 'UTF-16BE', buf: encodeUtf16BeWithBom(xxePayload) },
    { label: 'NUL-interleaved', buf: encodeNulInterleaved(xxePayload) },
  ];

  for (const { label, buf } of payloads) {
    const docx = await buildCustomDocx({ 'word/customXml/item1.xml': buf });

    await assert.rejects(
      () =>
        parseDocxBuffer(docx, {
          articleId: 'art-1',
          sourceFileId: 'file-1',
          fileName: `${label}.docx`,
        }),
      /GUVENLIK_IHLALI_XML_ENCODING/,
      `parseDocxBuffer must reject ${label}`
    );

    await assert.rejects(
      () => buildDocxContentLedger(docx, { articleId: 'art-1', fileName: `${label}.docx` }),
      /GUVENLIK_IHLALI_XML_ENCODING/,
      `buildDocxContentLedger must reject ${label}`
    );

    await assert.rejects(
      () => compileDocxFidelity(docx, { articleId: 'art-1', fileName: `${label}.docx` }),
      /GUVENLIK_IHLALI_XML_ENCODING/,
      `compileDocxFidelity must reject ${label}`
    );
  }
});

test('Uppercase and mixed-case .XML and .RELS entries with DOCTYPE/ENTITY fail closed across all three DOCX entrypoints', async () => {
  const cases: Array<{ entryPath: string; xml: string }> = [
    {
      entryPath: 'word/CUSTOM.XML',
      xml: '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE foo [<!ENTITY xxe "pwn">]><root/>',
    },
    {
      entryPath: 'word/_rels/EXTRA.RELS',
      xml: '<?xml version="1.0" encoding="UTF-8"?><!ENTITY xxe SYSTEM "file:///etc/passwd"><Relationships/>',
    },
    {
      entryPath: 'word/MixedCase.Xml',
      xml: '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE x><root/>',
    },
    {
      entryPath: 'word/_rels/MixedCase.Rels',
      xml: '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE x><Relationships/>',
    },
  ];

  for (const { entryPath, xml } of cases) {
    const docx = await buildCustomDocx({ [entryPath]: xml });

    await assert.rejects(
      () =>
        parseDocxBuffer(docx, {
          articleId: 'art-case',
          sourceFileId: 'file-case',
          fileName: 'case.docx',
        }),
      /GUVENLIK_IHLALI_XXE/,
      `parseDocxBuffer must reject ${entryPath}`
    );

    await assert.rejects(
      () => buildDocxContentLedger(docx, { articleId: 'art-case', fileName: 'case.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `buildDocxContentLedger must reject ${entryPath}`
    );

    await assert.rejects(
      () => compileDocxFidelity(docx, { articleId: 'art-case', fileName: 'case.docx' }),
      /GUVENLIK_IHLALI_XXE/,
      `compileDocxFidelity must reject ${entryPath}`
    );
  }
});

test('parseSafeDocxXml rejects nesting deeper than 128 levels while accepting <= 128 and preserving entity decoding', () => {
  assert.equal(SAFE_DOCX_XML_MAX_DEPTH, 128);

  // Guard allows depth 128 directly and rejects depth 129 before invoking fast-xml-parser
  const atLimit = buildDeepNestedXml(128);
  assert.doesNotThrow(() => assertXmlNestingDepth(atLimit, 'word/document.xml'));

  // Standard nested XML well within parser limits parses cleanly
  assert.doesNotThrow(() => parseSafeDocxXml(buildDeepNestedXml(64), 'word/document.xml'));

  // Depth 129 fails closed with structured error before fast-xml-parser runs
  const overLimit = buildDeepNestedXml(129);
  assert.throws(
    () => parseSafeDocxXml(overLimit, 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/
  );

  // Self-closing leaf at depth 129 also fails closed
  const overLimitSelfClosing = buildDeepNestedXml(129, true);
  assert.throws(
    () => parseSafeDocxXml(overLimitSelfClosing, 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/
  );

  // Comments, CDATA, and '>' inside quoted attributes do not trigger false positives,
  // and predefined XML entities + numeric character references remain decoded.
  const complexSafeXml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- <a1><a2><a3> not real tags -->
<w:document data="1>2>3">
  <w:t>A &amp; B &lt; C &#x130; <![CDATA[<x><y><z>]]></w:t>
</w:document>`;
  const parsed = parseSafeDocxXml<OrderedXmlNode[]>(complexSafeXml, 'word/document.xml');
  const text = collectAllText(parsed);
  assert.ok(text.includes('A & B < C İ'), `Expected decoded entities, got: ${text}`);
});

test('walkParagraphChildren, collectAllText, and collectAcceptedText fail closed beyond 128 levels without stack overflow', () => {
  assert.equal(MAX_OOXML_TRAVERSAL_DEPTH, 128);

  // Depth 127 nested wrappers + leaf w:t (total recursion depth 128) succeeds
  const withinLimit = buildDeepOrderedNodes(127);
  assert.equal(collectAllText(withinLimit), 'leaf');
  assert.equal(collectAcceptedText(withinLimit), 'leaf');
  const okAcc = createEmptyParagraphExtraction();
  walkParagraphChildren(withinLimit, okAcc);
  assert.equal(okAcc.unsupportedFlags.has('structuredDocumentTag(w:sdt)'), true);

  // Depth 129 nested wrappers fails closed in all three walkers
  const overLimit = buildDeepOrderedNodes(129);
  assert.throws(() => collectAllText(overLimit), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/);
  assert.throws(() => collectAcceptedText(overLimit), /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/);
  assert.throws(
    () => walkParagraphChildren(overLimit, createEmptyParagraphExtraction()),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/
  );

  // Mutual recursion via nested <w:r> inside walkParagraphChildren also fails closed
  const overLimitRuns = buildDeepOrderedNodes(129, 'w:r');
  assert.throws(
    () => walkParagraphChildren(overLimitRuns, createEmptyParagraphExtraction()),
    /GUVENLIK_IHLALI_XML_DEPTH_LIMIT/
  );
});

test('geometryParser and issueCompositionQcXmlParser explicitly disable processEntities', () => {
  const isProcessEntitiesDisabled = (parserInstance: unknown): boolean => {
    const pe = (parserInstance as { options?: { processEntities?: boolean | { enabled?: boolean } } }).options
      ?.processEntities;
    return pe === false || (typeof pe === 'object' && pe !== null && pe.enabled === false);
  };

  assert.equal(isProcessEntitiesDisabled(geometryParser), true, 'geometryParser must set processEntities: false');
  assert.equal(
    isProcessEntitiesDisabled(issueCompositionQcXmlParser),
    true,
    'issue-composition-qc parser must set processEntities: false'
  );

  // Behavioral verification: neither parser expands XML entities
  const geoParsed = geometryParser.parse('<root>A &amp; B</root>') as { root: string };
  assert.equal(geoParsed.root, 'A &amp; B');

  const qcParsed = issueCompositionQcXmlParser.parse('<root>A &amp; B</root>') as { root: string };
  assert.equal(qcParsed.root, 'A &amp; B');
});
