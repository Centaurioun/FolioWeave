import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSafeXmlParser,
  decodeAndValidateXmlDocument,
  getXmlSecurityGateMetrics,
  inspectIdmlArchiveSession,
  isValidatedXmlDocument,
  resetXmlSecurityGateMetrics,
  scanArchiveXmlDocuments,
  validateXmlSecurity,
} from '../packages/idml-core/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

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
