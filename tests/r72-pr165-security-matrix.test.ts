import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { BoundedLruByteCache } from '../packages/idml-core/src/index.ts';
import {
  buildDocxContentLedger,
  clearSharedValidatedDocxCache,
  getOrLoadValidatedDocx,
  getSharedValidatedDocxCacheStats,
  resolveDocxSecurityLimits,
  type ValidatedDocxArchiveSnapshot,
} from '../packages/docx-core/src/index.ts';

async function explicitOracleDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">A &amp; B &lt; C &quot;D&quot; &apos;E&apos; &#38; &#x1F4D6; &amp;lt; &#000000065;</w:t></w:r></w:p></w:body></w:document>'
  );
  zip.file(
    'word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

test('R72 #165 explicit editorial oracle matches cold and warm ledgers across caller identity', async () => {
  clearSharedValidatedDocxCache();
  const bytes = await explicitOracleDocx();
  const expected = `A & B < C "D" 'E' & 📖 &lt; A`;
  const cold = await buildDocxContentLedger(bytes, {
    articleId: 'article-cold',
    sourceFileId: 'source-cold',
    fileName: 'cold.docx',
  });
  const afterCold = getSharedValidatedDocxCacheStats();
  const warm = await buildDocxContentLedger(bytes, {
    articleId: 'article-warm',
    sourceFileId: 'source-warm',
    fileName: 'warm.docx',
  });
  assert.equal(cold.blocks.length, 1);
  assert.equal(cold.blocks[0]?.text, expected);
  assert.equal(warm.blocks[0]?.text, expected);
  assert.deepEqual(
    [cold.source.articleId, cold.source.fileId, cold.source.fileName],
    ['article-cold', 'source-cold', 'cold.docx']
  );
  assert.deepEqual(
    [warm.source.articleId, warm.source.fileId, warm.source.fileName],
    ['article-warm', 'source-warm', 'warm.docx']
  );
  assert.equal(getSharedValidatedDocxCacheStats().hits, afterCold.hits + 1);
});

test('R72 #165 warmed DOCX cache preserves malformed-input rejection and all stricter security limits', async () => {
  const bytes = await explicitOracleDocx();
  const base = resolveDocxSecurityLimits();
  const cache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({ maxBytes: 8 * 1024 * 1024, maxEntries: 16 });
  const initial = await getOrLoadValidatedDocx(bytes, base, { cache });
  assert.equal(cache.getStats().misses, 1);
  await assert.rejects(() => getOrLoadValidatedDocx(Buffer.from('not a valid DOCX ZIP archive'), base, { cache }));

  const withoutDocument = await JSZip.loadAsync(bytes);
  withoutDocument.remove('word/document.xml');
  const missingDocument = Buffer.from(await withoutDocument.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(() => getOrLoadValidatedDocx(missingDocument, base, { cache }), /word\/document\.xml is missing/i);

  const corruptCentralDirectory = Buffer.from(bytes);
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const centralOffset = corruptCentralDirectory.lastIndexOf(signature);
  assert.ok(centralOffset >= 0, 'fixture must contain a Central Directory signature');
  corruptCentralDirectory[centralOffset] = 0;
  await assert.rejects(() => getOrLoadValidatedDocx(corruptCentralDirectory, base, { cache }));

  const dtdZip = await JSZip.loadAsync(bytes);
  const dtdXml = await dtdZip.file('word/document.xml')!.async('string');
  dtdZip.file('word/document.xml', dtdXml.replace('<w:document', '<!DOCTYPE w:document [<!ENTITY x "expanded">]><w:document'));
  const dtdBytes = Buffer.from(await dtdZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  await assert.rejects(() => getOrLoadValidatedDocx(dtdBytes, base, { cache }), /GUVENLIK_IHLALI_XXE/);

  const expansionZip = await JSZip.loadAsync(bytes);
  const expansionXml = await expansionZip.file('word/document.xml')!.async('string');
  const references = Array.from(crypto.randomBytes(10_001), (byte) => `&#x${(0x4e00 + byte).toString(16)};`).join('');
  expansionZip.file('word/document.xml', expansionXml.replace('</w:t>', `${references}</w:t>`));
  const expansionBytes = Buffer.from(await expansionZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  await assert.rejects(() => getOrLoadValidatedDocx(expansionBytes, base, { cache }), /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/);

  const stricterCases = [
    ['maxCompressedBytes', { ...base, maxCompressedBytes: 1 }],
    ['maxUncompressedBytes', { ...base, maxUncompressedBytes: 1 }],
    ['maxSingleEntryUncompressedBytes', { ...base, maxSingleEntryUncompressedBytes: 1 }],
    ['maxEntries', { ...base, maxEntries: 1 }],
  ] as const;
  for (const [name, limits] of stricterCases) {
    await assert.rejects(
      () => getOrLoadValidatedDocx(bytes, limits, { cache }),
      `stricter ${name} must miss and validate the warmed archive`
    );
  }

  const ratioZip = await JSZip.loadAsync(bytes);
  const ratioXml = await ratioZip.file('word/document.xml')!.async('string');
  ratioZip.file('word/document.xml', ratioXml.replace('</w:t>', crypto.randomBytes(100_000).toString('base64')));
  const ratioBytes = Buffer.from(await ratioZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const ratioCache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({ maxBytes: 8 * 1024 * 1024, maxEntries: 16 });
  await getOrLoadValidatedDocx(ratioBytes, base, { cache: ratioCache });
  await assert.rejects(() => getOrLoadValidatedDocx(ratioBytes, { ...base, maxCompressionRatio: 0.01 }, { cache: ratioCache }));
  assert.equal(ratioCache.getStats().hits, 0, 'compression-ratio change must miss a warmed cache key');

  assert.equal(cache.getStats().size, 1, 'rejected requests must not replace the valid snapshot');
  assert.equal(cache.getStats().hits, 0, 'malformed and differently constrained inputs must not hit the valid cache key');
  assert.equal(initial.sha256.length, 64);
});

test('R72 #165 rejected strict and malformed requests do not poison later valid DOCX loads', async () => {
  const bytes = await explicitOracleDocx();
  const base = resolveDocxSecurityLimits();

  const strictFirstCache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({ maxBytes: 8 * 1024 * 1024, maxEntries: 16 });
  await assert.rejects(() => getOrLoadValidatedDocx(bytes, { ...base, maxEntries: 1 }, { cache: strictFirstCache }));
  assert.equal(strictFirstCache.getStats().size, 0);
  const afterStrictRejection = await getOrLoadValidatedDocx(bytes, base, { cache: strictFirstCache });
  assert.equal(afterStrictRejection.entries.has('word/document.xml'), true);
  assert.equal(strictFirstCache.getStats().misses, 2);

  const malformedFirstCache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({ maxBytes: 8 * 1024 * 1024, maxEntries: 16 });
  await assert.rejects(() => getOrLoadValidatedDocx(Buffer.from('not a valid DOCX ZIP archive'), base, { cache: malformedFirstCache }));
  assert.equal(malformedFirstCache.getStats().size, 0);
  const afterMalformedRejection = await getOrLoadValidatedDocx(bytes, base, { cache: malformedFirstCache });
  assert.equal(afterMalformedRejection.entries.has('word/document.xml'), true);
  assert.equal(malformedFirstCache.getStats().misses, 2);
});
