import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  BoundedLruByteCache,
  clearSharedIdmlSnapshotCache,
  getOrInspectIdmlSnapshot,
  getSharedIdmlSnapshotCacheStats,
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
  loadAndValidateZipArchive,
  parseRawZipArchive,
  readRawZipEntryDecompressed,
  STREAMING_ZIP_COMPATIBILITY_LIMITS,
  writeDeterministicZip,
  type ZipSecurityLimits,
  type ZipWriteEntry,
} from '../packages/idml-core/src/index.ts';
import {
  buildDocxContentLedger,
  clearSharedValidatedDocxCache,
  getOrLoadValidatedDocx,
  getSharedValidatedDocxCacheStats,
  resolveDocxSecurityLimits,
} from '../packages/docx-core/src/index.ts';
import { buildDocxContentLedgerFromEntries } from '../packages/docx-core/src/content-ledger.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { ParsedArchiveCache } from '../src/server/parsed-archive-cache.ts';

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

const IDML_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'IDML',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500,
  maxCompressionRatio: 120,
};

test('security: zip bombs, path traversal, and XML/RELS entity injections are rejected before cache insertion', async () => {
  const cache = new ParsedArchiveCache({ idmlMaxBytes: 16 * 1024 * 1024, idmlMaxEntries: 16 });
  clearSharedIdmlSnapshotCache();
  clearSharedValidatedDocxCache();

  // 1. Zip bomb rejected before cache insertion
  const bombZip = new JSZip();
  bombZip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>');
  bombZip.file('Stories/Story_bomb.xml', 'A'.repeat(2 * 1024 * 1024));
  const zipBomb = await bombZip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  await assert.rejects(
    () => cache.getOrInspectIdml(zipBomb, { fileId: 'bomb', fileName: 'bomb.idml', maxCompressionRatio: 50 }),
    /ZIP_BOMBASI_TESPITI|TOPLAM_ACILMIS_BOYUT_ASILDI|GIRIS_ACILMIS_BOYUT_ASILDI/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 2. Zip-Slip path traversal rejected before cache insertion
  const slipZip = new JSZip();
  slipZip.file('aaa/evil.xml', '<evil/>');
  const slipRaw = Buffer.from(await slipZip.generateAsync({ type: 'nodebuffer' }));
  const targetBytes = Buffer.from('aaa/evil.xml', 'utf8');
  const slipBytes = Buffer.from('../xevil.xml', 'utf8');
  for (let idx = slipRaw.indexOf(targetBytes); idx !== -1; idx = slipRaw.indexOf(targetBytes, idx + 1)) {
    slipBytes.copy(slipRaw, idx);
  }
  await assert.rejects(
    () => cache.getOrInspectIdml(slipRaw, { fileId: 'slip', fileName: 'slip.idml' }),
    /GUVENSIZ_ARSIV_YOLU/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 3. XML DOCTYPE/ENTITY injection in IDML .rels rejected before cache insertion
  const validIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const xxeIdmlZip = await JSZip.loadAsync(validIdml);
  xxeIdmlZip.file('Resources/evil.rels', '<!DOCTYPE Relationships [<!ENTITY xxe "leak">]><Relationships/>');
  const xxeIdml = await xxeIdmlZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () => cache.getOrInspectIdml(xxeIdml, { fileId: 'xxe-idml', fileName: 'xxe.idml' }),
    /GUVENLIK_IHLALI_XXE/
  );
  assert.equal(cache.getStats().idml.size, 0);

  // 4. XML DOCTYPE/ENTITY injection in DOCX rejected before cache insertion
  const validDocx = await buildSyntheticDocxBuffer('simple-article');
  const xxeDocxZip = await JSZip.loadAsync(validDocx);
  xxeDocxZip.file('word/document.xml', '<?xml version="1.0"?><!DOCTYPE doc [<!ENTITY xxe "bad">]><w:document/>');
  const xxeDocx = await xxeDocxZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () => cache.getOrLoadDocxArchive(xxeDocx),
    /GUVENLIK_IHLALI_XXE/
  );
  assert.equal(cache.getStats().docxArchive.size, 0);

  // 5. Stricter security limits never reuse a looser-limit cache entry
  await cache.getOrInspectIdml(validIdml, { fileId: 'loose', fileName: 'valid.idml', maxEntries: 1500 });
  assert.equal(cache.getStats().idml.size, 1);
  await assert.rejects(
    () => cache.getOrInspectIdml(validIdml, { fileId: 'strict', fileName: 'valid.idml', maxEntries: 2 }),
    /GIRIS_SINIRI_ASILDI/
  );
});

test('mutation isolation: caller input Buffers, returned Maps/Sets, and cached entry Buffers cannot poison later cache reads', async () => {
  const cache = new ParsedArchiveCache({
    idmlMaxBytes: 16 * 1024 * 1024,
    idmlMaxEntries: 16,
    docxArchiveMaxBytes: 16 * 1024 * 1024,
    docxArchiveMaxEntries: 16,
    docxLedgerMaxBytes: 16 * 1024 * 1024,
    docxLedgerMaxEntries: 16,
  });

  // 1. IDML snapshot isolation against input mutation + runtime Map/Set/object mutation
  const originalIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const mutableIdmlInput = Buffer.from(originalIdml);
  const idmlSnap1 = await cache.getOrInspectIdml(mutableIdmlInput, {
    fileId: 'mut-idml',
    fileName: 'mut.idml',
  });
  const expectedStoryCount = idmlSnap1.storiesById.size;
  const expectedStyleCount = idmlSnap1.paragraphStyleIds.size;
  const expectedSha = idmlSnap1.sha256;

  // Overwrite caller's original Buffer completely
  mutableIdmlInput.fill(0);

  // Attempt runtime Map/Set mutations via casts (must fail because facades expose no mutators)
  assert.throws(() => {
    (idmlSnap1.storiesById as unknown as Map<string, unknown>).set('poison', {});
  }, TypeError);
  assert.throws(() => {
    (idmlSnap1.storiesById as unknown as Map<string, unknown>).clear();
  }, TypeError);
  assert.throws(() => {
    (idmlSnap1.paragraphStyleIds as unknown as Set<string>).add('ParagraphStyle/Poison');
  }, TypeError);
  assert.throws(() => {
    (idmlSnap1.rawEntryMeta as unknown as Map<string, unknown>).delete('designmap.xml');
  }, TypeError);
  assert.throws(() => {
    (idmlSnap1.report as { fileId: string }).fileId = 'poisoned';
  }, TypeError);

  // Re-reading from cache with clean bytes returns unpoisoned snapshot
  const idmlSnap2 = await cache.getOrInspectIdml(originalIdml, {
    fileId: 'mut-idml',
    fileName: 'mut.idml',
  });
  assert.equal(idmlSnap2.sha256, expectedSha);
  assert.equal(idmlSnap2.storiesById.size, expectedStoryCount);
  assert.equal(idmlSnap2.storiesById.has('poison'), false);
  assert.equal(idmlSnap2.paragraphStyleIds.size, expectedStyleCount);
  assert.equal(idmlSnap2.paragraphStyleIds.has('ParagraphStyle/Poison'), false);
  assert.equal(idmlSnap2.rawEntryMeta.has('designmap.xml'), true);

  // 2. DOCX archive & ledger isolation against input Buffer mutation + returned Buffer/Map mutation
  const originalDocx = await buildSyntheticDocxBuffer('complex-article');
  const mutableDocxInput = Buffer.from(originalDocx);
  const docxSnap1 = await cache.getOrLoadDocxArchive(mutableDocxInput);
  const docEntry1 = docxSnap1.entries.get('word/document.xml')!;
  const expectedDocXmlHash = sha256(docEntry1.buffer);

  // Overwrite caller's original input Buffer AND overwrite the returned entry Buffer
  mutableDocxInput.fill(0);
  docEntry1.buffer.fill(0xff);

  // Also mutate buffers obtained via iterators (values / entries / forEach)
  for (const entry of docxSnap1.entries.values()) {
    entry.buffer.fill(0xaa);
  }
  assert.throws(() => {
    (docxSnap1.entries as unknown as Map<string, unknown>).clear();
  }, TypeError);

  // Subsequent read from cache must still return exact unpoisoned bytes
  const docxSnap2 = await cache.getOrLoadDocxArchive(originalDocx);
  const docEntry2 = docxSnap2.entries.get('word/document.xml')!;
  assert.equal(sha256(docEntry2.buffer), expectedDocXmlHash);

  // Ledger must be frozen and immune to mutation
  const ledger1 = await cache.getOrBuildDocxLedger(originalDocx, {
    articleId: 'art-mut',
    sourceFileId: 'file-mut',
    fileName: 'complex.docx',
  });
  assert.throws(() => {
    (ledger1.blocks as unknown[]).push({ poisoned: true });
  }, TypeError);

  // 3. parseRawZipArchive copies compressedData so mutating caller Buffer does not corrupt parsed entries
  const mutableRawArchiveInput = Buffer.from(originalIdml);
  const parsedRaw = parseRawZipArchive(mutableRawArchiveInput, IDML_LIMITS);
  const designmapBefore = Buffer.from(parsedRaw.entries.get('designmap.xml')!.compressedData);
  mutableRawArchiveInput.fill(0);
  assert.equal(parsedRaw.entries.get('designmap.xml')!.compressedData.equals(designmapBefore), true);
  const decompressed = await readRawZipEntryDecompressed(parsedRaw.entries.get('designmap.xml')!, IDML_LIMITS);
  assert.ok(decompressed.toString('utf8').includes('<Document'));
});

test('decompression and parse-count reduction: cache hits perform 0 JSZip.loadAsync and 0 XML parses', async () => {
  const cache = new ParsedArchiveCache({
    idmlMaxBytes: 16 * 1024 * 1024,
    idmlMaxEntries: 16,
    docxArchiveMaxBytes: 16 * 1024 * 1024,
    docxArchiveMaxEntries: 16,
    docxLedgerMaxBytes: 16 * 1024 * 1024,
    docxLedgerMaxEntries: 16,
  });

  const idmlBytes = await buildSyntheticIdmlBuffer('three-active-stories');
  const docxBytes = await buildSyntheticDocxBuffer('complex-article');

  const originalLoadAsync = JSZip.loadAsync;
  const originalParse = XMLParser.prototype.parse;
  let loadAsyncCalls = 0;
  let xmlParseCalls = 0;

  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  XMLParser.prototype.parse = function (xmlData: string | Buffer, ...rest: unknown[]) {
    xmlParseCalls++;
    return (originalParse as (data: string | Buffer, ...args: unknown[]) => unknown).call(
      this,
      xmlData,
      ...rest
    );
  };

  try {
    // IDML cold miss -> 1 decompression
    await cache.getOrInspectIdml(idmlBytes, { fileId: 'idml-1', fileName: 'issue.idml' });
    assert.equal(loadAsyncCalls, 1);
    assert.ok(xmlParseCalls > 0);

    // IDML warm hit -> 0 decompressions, 0 XML parses
    loadAsyncCalls = 0;
    xmlParseCalls = 0;
    await cache.getOrInspectIdml(idmlBytes, { fileId: 'idml-1', fileName: 'issue.idml' });
    assert.equal(loadAsyncCalls, 0);
    assert.equal(xmlParseCalls, 0);

    // DOCX cold miss + ledger -> 1 decompression, 1 word/document.xml parse (plus optional rels/notes)
    const coldLedger = await cache.getOrBuildDocxLedger(docxBytes, {
      articleId: 'art-tr',
      sourceFileId: 'file-tr',
      fileName: 'turkish.docx',
    });
    assert.equal(loadAsyncCalls, 1);

    // DOCX warm hit -> 0 decompressions, 0 XML parses
    loadAsyncCalls = 0;
    xmlParseCalls = 0;
    const warmLedger = await cache.getOrBuildDocxLedger(docxBytes, {
      articleId: 'art-tr',
      sourceFileId: 'file-tr',
      fileName: 'turkish.docx',
    });
    assert.equal(loadAsyncCalls, 0);
    assert.equal(xmlParseCalls, 0);
    assert.deepEqual(warmLedger, coldLedger);
    assert.ok(warmLedger.blocks.length >= 2);
    assert.equal(warmLedger.blocks[0]!.sourceOrder, 0);
    assert.equal(warmLedger.blocks[1]!.sourceOrder, 1);
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
    XMLParser.prototype.parse = originalParse;
  }
});

test('streaming ZIP passthrough: selective single-entry decompression, deterministic raw-passthrough output, and STORE/DEFLATE modes', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const parsed = parseRawZipArchive(sourceIdml, IDML_LIMITS);
  const targetStoryPath = parsed.entryOrder.find((p) => p.startsWith('Stories/') && p.endsWith('.xml'))!;
  assert.ok(targetStoryPath, 'Expected a Story XML entry in synthetic IDML');

  // Decompress only the single target entry (untouched entries are never inflated)
  const targetBytes = await readRawZipEntryDecompressed(parsed.entries.get(targetStoryPath)!, IDML_LIMITS);
  const rewrittenBytes = Buffer.from(
    targetBytes.toString('utf8').replace('</Content>', ' — Türkçe şğüöçıİ</Content>'),
    'utf8'
  );

  const buildPassthrough = (): Buffer => {
    const entries: ZipWriteEntry[] = [];
    for (const entryPath of parsed.entryOrder) {
      if (entryPath === targetStoryPath) {
        entries.push({
          kind: 'uncompressed',
          path: entryPath,
          data: rewrittenBytes,
          compression: 'DEFLATE',
          compressionLevel: 6,
        });
      } else {
        const raw = parsed.entries.get(entryPath)!;
        entries.push({
          kind: 'raw-passthrough',
          path: entryPath,
          compressionMethod: raw.compressionMethod as 0 | 8,
          crc32: raw.crc32,
          uncompressedSize: raw.uncompressedSize,
          compressedData: raw.compressedData,
        });
      }
    }
    return writeDeterministicZip(entries);
  };

  const out1 = buildPassthrough();
  const out2 = buildPassthrough();
  assert.equal(out1.equals(out2), true, 'Passthrough ZIP output must be byte-deterministic');

  // Verify untouched entries preserved exact compressed bytes & CRC32 and replaced entry matches rewrittenBytes
  const outParsed = parseRawZipArchive(out1, IDML_LIMITS);
  assert.equal(outParsed.entries.size, parsed.entries.size);
  for (const [entryPath, rawBefore] of parsed.entries.entries()) {
    const rawAfter = outParsed.entries.get(entryPath)!;
    if (entryPath === targetStoryPath) {
      const actual = await readRawZipEntryDecompressed(rawAfter, IDML_LIMITS);
      assert.equal(actual.equals(rewrittenBytes), true);
    } else {
      assert.equal(rawAfter.crc32, rawBefore.crc32);
      assert.equal(rawAfter.compressionMethod, rawBefore.compressionMethod);
      assert.equal(rawAfter.compressedData.equals(rawBefore.compressedData), true);
    }
  }

  // Verify STORE vs DEFLATE modes in writeDeterministicZip
  const bundled = writeDeterministicZip([
    { kind: 'uncompressed', path: 'sources/layout.idml', data: sourceIdml, compression: 'STORE' },
    { kind: 'uncompressed', path: 'manifest.json', data: Buffer.from('{"ok":true}', 'utf8'), compression: 'DEFLATE', compressionLevel: 6 },
  ]);
  const bundleParsed = parseRawZipArchive(bundled, IDML_LIMITS);
  assert.equal(bundleParsed.entries.get('sources/layout.idml')!.compressionMethod, 0);
  assert.equal(bundleParsed.entries.get('manifest.json')!.compressionMethod, 8);
});

function assertBoundedRejection(fn: () => unknown, pattern: RegExp, label: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof Error, `${label}: expected Error instance`);
    assert.equal(
      err instanceof RangeError,
      false,
      `${label}: must not throw uncaught RangeError (got: ${err.message})`
    );
    assert.match(err.message, pattern, `${label}: unexpected error message "${err.message}"`);
    return true;
  });
}

test('ZIP-format compatibility limits: plainly declared, standalone scope labeled, and unsupported formats rejected fail-closed', async () => {
  // Explicit limits contract: synthetic fixtures do NOT establish InDesign IDML or broad DOCX compatibility
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.indesignProducedIdmlVerified, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.broadDocxArchivesVerified, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.zip64Supported, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.encryptedEntriesSupported, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.singleDiskOnly, true);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.validationScope, 'synthetic-folioweave-fixtures-only');
  assert.deepEqual([...STREAMING_ZIP_COMPATIBILITY_LIMITS.supportedCompressionMethods], [0, 8]);

  // Explicit production scope contract: only optional metadata extraction is wired; writer/decompressor are standalone
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.productionUsage, 'optional-idml-raw-entry-metadata-only');
  assert.deepEqual(
    [...STREAMING_ZIP_COMPATIBILITY_LIMITS.standaloneUncalledExports],
    ['readRawZipEntryDecompressed', 'writeDeterministicZip']
  );
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.productionWriterPathEnabled, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.productionBackupPathEnabled, false);
  assert.equal(STREAMING_ZIP_COMPATIBILITY_LIMITS.requiresSeparateQualificationBeforeProductionWiring, true);

  const validZip = writeDeterministicZip([
    { kind: 'uncompressed', path: 'test.xml', data: Buffer.from('<root/>', 'utf8'), compression: 'STORE' },
  ]);
  const cdSigOffset = validZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const eocdOffset = validZip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(cdSigOffset > 0);
  assert.ok(eocdOffset > cdSigOffset);

  // Encrypted entry (GPBF bit 0 = 1) must be rejected fail-closed
  const encryptedZip = Buffer.from(validZip);
  encryptedZip.writeUInt16LE(0x0001, cdSigOffset + 8);
  assertBoundedRejection(
    () => parseRawZipArchive(encryptedZip, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*şifreli ZIP girdileri desteklenmiyor/,
    'encrypted entry'
  );

  // Unsupported compression method (e.g. Deflate64 = 9) must be rejected fail-closed
  const deflate64Zip = Buffer.from(validZip);
  deflate64Zip.writeUInt16LE(9, cdSigOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(deflate64Zip, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*desteklenmeyen sıkıştırma yöntemi/,
    'unsupported compression method'
  );

  // ZIP64 declarations (EOCD sentinels and entry-level sentinels) must be rejected fail-closed
  const zip64TotalEntries = Buffer.from(validZip);
  zip64TotalEntries.writeUInt16LE(0xffff, eocdOffset + 8);
  zip64TotalEntries.writeUInt16LE(0xffff, eocdOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(zip64TotalEntries, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*ZIP64/,
    'ZIP64 EOCD entry count sentinel'
  );

  const zip64CdSize = Buffer.from(validZip);
  zip64CdSize.writeUInt32LE(0xffffffff, eocdOffset + 12);
  assertBoundedRejection(
    () => parseRawZipArchive(zip64CdSize, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*ZIP64/,
    'ZIP64 EOCD central directory size sentinel'
  );

  const zip64CdOffset = Buffer.from(validZip);
  zip64CdOffset.writeUInt32LE(0xffffffff, eocdOffset + 16);
  assertBoundedRejection(
    () => parseRawZipArchive(zip64CdOffset, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*ZIP64/,
    'ZIP64 EOCD central directory offset sentinel'
  );

  const zip64EntryLocalOffset = Buffer.from(validZip);
  zip64EntryLocalOffset.writeUInt32LE(0xffffffff, cdSigOffset + 42);
  assertBoundedRejection(
    () => parseRawZipArchive(zip64EntryLocalOffset, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*ZIP64/,
    'ZIP64 entry localHeaderOffset sentinel'
  );

  const zip64EntryUncompressed = Buffer.from(validZip);
  zip64EntryUncompressed.writeUInt32LE(0xffffffff, cdSigOffset + 24);
  assertBoundedRejection(
    () => parseRawZipArchive(zip64EntryUncompressed, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*ZIP64/,
    'ZIP64 entry uncompressedSize sentinel'
  );

  // Multi-disk declarations (EOCD disk numbers and CD entry diskNumberStart) must be rejected fail-closed
  const multiDiskEocd = Buffer.from(validZip);
  multiDiskEocd.writeUInt16LE(1, eocdOffset + 4);
  assertBoundedRejection(
    () => parseRawZipArchive(multiDiskEocd, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Çok diskli ZIP arşivleri desteklenmiyor/,
    'multi-disk EOCD diskNumber'
  );

  const multiDiskCdStart = Buffer.from(validZip);
  multiDiskCdStart.writeUInt16LE(1, eocdOffset + 6);
  assertBoundedRejection(
    () => parseRawZipArchive(multiDiskCdStart, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Çok diskli ZIP arşivleri desteklenmiyor/,
    'multi-disk EOCD cdStartDisk'
  );

  const multiDiskEntry = Buffer.from(validZip);
  multiDiskEntry.writeUInt16LE(1, cdSigOffset + 34);
  assertBoundedRejection(
    () => parseRawZipArchive(multiDiskEntry, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*çok diskli ZIP girdisi desteklenmiyor/,
    'multi-disk CD entry diskNumberStart'
  );
});

test('parseRawZipArchive malformed-input boundary: truncated/missing EOCD, inconsistent CD/EOCD bounds, truncated CD records, invalid LFH/data ranges, and security bounds reject fail-closed without RangeError', async () => {
  const singleEntryZip = writeDeterministicZip([
    { kind: 'uncompressed', path: 'test.xml', data: Buffer.from('<root>hello</root>', 'utf8'), compression: 'STORE' },
  ]);
  const twoEntryZip = writeDeterministicZip([
    { kind: 'uncompressed', path: 'a.xml', data: Buffer.from('<a/>', 'utf8'), compression: 'STORE' },
    { kind: 'uncompressed', path: 'b.xml', data: Buffer.from('<b/>', 'utf8'), compression: 'STORE' },
  ]);

  const cdSigOffset = singleEntryZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const eocdOffset = singleEntryZip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const twoEocdOffset = twoEntryZip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(cdSigOffset > 0 && eocdOffset > cdSigOffset && twoEocdOffset > 0);

  // 1. Truncated / missing EOCD
  assertBoundedRejection(
    () => parseRawZipArchive(Buffer.alloc(0), IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*çok kısa/,
    'empty buffer'
  );
  assertBoundedRejection(
    () => parseRawZipArchive(singleEntryZip.subarray(0, 21), IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*çok kısa/,
    'archive shorter than 22 bytes'
  );
  assertBoundedRejection(
    () => parseRawZipArchive(Buffer.alloc(64, 0x41), IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*EOCD/,
    'missing EOCD signature'
  );
  assertBoundedRejection(
    () => parseRawZipArchive(singleEntryZip.subarray(0, singleEntryZip.byteLength - 5), IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*EOCD/,
    'truncated EOCD record'
  );
  const truncatedEocdComment = Buffer.from(singleEntryZip);
  truncatedEocdComment.writeUInt16LE(10, eocdOffset + 20);
  assertBoundedRejection(
    () => parseRawZipArchive(truncatedEocdComment, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*EOCD/,
    'EOCD comment length exceeding buffer'
  );

  // 2. Inconsistent EOCD entry counts or central-directory bounds
  const mismatchedDiskEntries = Buffer.from(singleEntryZip);
  mismatchedDiskEntries.writeUInt16LE(1, eocdOffset + 8);
  mismatchedDiskEntries.writeUInt16LE(2, eocdOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(mismatchedDiskEntries, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*EOCD girdi sayıları tutarsız/,
    'EOCD entriesOnDisk !== totalEntriesDeclared'
  );

  const zeroDeclaredEntries = Buffer.from(singleEntryZip);
  zeroDeclaredEntries.writeUInt16LE(0, eocdOffset + 8);
  zeroDeclaredEntries.writeUInt16LE(0, eocdOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(zeroDeclaredEntries, IDML_LIMITS),
    /BOS_IDML_ARSIVI:/,
    'EOCD zero declared entries'
  );

  const inflatedEntryCount = Buffer.from(singleEntryZip);
  inflatedEntryCount.writeUInt16LE(2, eocdOffset + 8);
  inflatedEntryCount.writeUInt16LE(2, eocdOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(inflatedEntryCount, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin bütünlüğü bozuk/,
    'EOCD declares more entries than CD contains'
  );

  const deflatedEntryCount = Buffer.from(twoEntryZip);
  deflatedEntryCount.writeUInt16LE(1, twoEocdOffset + 8);
  deflatedEntryCount.writeUInt16LE(1, twoEocdOffset + 10);
  assertBoundedRejection(
    () => parseRawZipArchive(deflatedEntryCount, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin bütünlüğü bozuk/,
    'EOCD declares fewer entries than CD contains'
  );

  const cdBoundsPastEof = Buffer.from(singleEntryZip);
  cdBoundsPastEof.writeUInt32LE(singleEntryZip.byteLength + 100, eocdOffset + 12);
  assertBoundedRejection(
    () => parseRawZipArchive(cdBoundsPastEof, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin sınırları/,
    'CD size exceeds buffer length'
  );

  const cdOverlapsEocd = Buffer.from(singleEntryZip);
  const actualCdSize = singleEntryZip.readUInt32LE(eocdOffset + 12);
  cdOverlapsEocd.writeUInt32LE(actualCdSize + 4, eocdOffset + 12);
  assertBoundedRejection(
    () => parseRawZipArchive(cdOverlapsEocd, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin sınırları/,
    'CD bounds overlap EOCD'
  );

  const cdOffsetPastEocd = Buffer.from(singleEntryZip);
  cdOffsetPastEocd.writeUInt32LE(eocdOffset + 4, eocdOffset + 16);
  cdOffsetPastEocd.writeUInt32LE(4, eocdOffset + 12);
  assertBoundedRejection(
    () => parseRawZipArchive(cdOffsetPastEocd, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin sınırları/,
    'CD offset past EOCD'
  );

  // 3. Truncated central-directory records and invalid CD signature
  const truncatedCdHeader = Buffer.from(singleEntryZip);
  truncatedCdHeader.writeUInt32LE(20, eocdOffset + 12);
  assertBoundedRejection(
    () => parseRawZipArchive(truncatedCdHeader, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin bütünlüğü bozuk/,
    'truncated CD fixed header (< 46 bytes)'
  );

  const truncatedCdFilename = Buffer.from(singleEntryZip);
  truncatedCdFilename.writeUInt32LE(48, eocdOffset + 12); // 46 + 2 < 46 + 8 ("test.xml")
  assertBoundedRejection(
    () => parseRawZipArchive(truncatedCdFilename, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Bozuk ZIP dosya adı alanı/,
    'truncated CD filename field'
  );

  const inflatedCdFilenameLen = Buffer.from(singleEntryZip);
  inflatedCdFilenameLen.writeUInt16LE(500, cdSigOffset + 28);
  assertBoundedRejection(
    () => parseRawZipArchive(inflatedCdFilenameLen, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Bozuk ZIP dosya adı alanı/,
    'CD fileNameLen exceeds cdEnd'
  );

  const inflatedCdExtraLen = Buffer.from(singleEntryZip);
  inflatedCdExtraLen.writeUInt16LE(500, cdSigOffset + 30);
  assertBoundedRejection(
    () => parseRawZipArchive(inflatedCdExtraLen, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Bozuk ZIP dosya adı alanı/,
    'CD extraLen exceeds cdEnd'
  );

  const badCdSignature = Buffer.from(singleEntryZip);
  badCdSignature.writeUInt32LE(0x02014b99, cdSigOffset);
  assertBoundedRejection(
    () => parseRawZipArchive(badCdSignature, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*Merkezi Dizin başlık imzası geçersiz/,
    'invalid CD signature'
  );

  // 4. Invalid / truncated local-header or compressed-data ranges
  const lfhOffsetPastEof = Buffer.from(singleEntryZip);
  lfhOffsetPastEof.writeUInt32LE(singleEntryZip.byteLength + 16, cdSigOffset + 42);
  assertBoundedRejection(
    () => parseRawZipArchive(lfhOffsetPastEof, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*yerel dosya başlığı arşiv sınırlarını aşıyor/,
    'localHeaderOffset past EOF'
  );

  const lfhTruncatedBeforeCd = Buffer.from(singleEntryZip);
  lfhTruncatedBeforeCd.writeUInt32LE(cdSigOffset - 10, cdSigOffset + 42);
  assertBoundedRejection(
    () => parseRawZipArchive(lfhTruncatedBeforeCd, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*yerel dosya başlığı arşiv sınırlarını aşıyor/,
    'truncated 30-byte local header overlapping CD'
  );

  const badLfhSignature = Buffer.from(singleEntryZip);
  badLfhSignature.writeUInt32LE(0x04034b99, 0);
  assertBoundedRejection(
    () => parseRawZipArchive(badLfhSignature, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*yerel dosya başlığı imzası geçersiz/,
    'invalid LFH signature'
  );

  const inflatedLfhExtraLen = Buffer.from(singleEntryZip);
  inflatedLfhExtraLen.writeUInt16LE(200, 28);
  assertBoundedRejection(
    () => parseRawZipArchive(inflatedLfhExtraLen, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*sıkıştırılmış veri aralığı arşiv sınırlarını aşıyor/,
    'LFH extra length pushes dataOffset past CD/EOF'
  );

  const compressedRangeOverlapsCd = Buffer.from(singleEntryZip);
  compressedRangeOverlapsCd.writeUInt32LE(40, cdSigOffset + 20);
  assertBoundedRejection(
    () => parseRawZipArchive(compressedRangeOverlapsCd, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*sıkıştırılmış veri aralığı arşiv sınırlarını aşıyor/,
    'compressed data range overlaps Central Directory'
  );

  const compressedRangePastEof = Buffer.from(singleEntryZip);
  compressedRangePastEof.writeUInt32LE(singleEntryZip.byteLength + 100, cdSigOffset + 20);
  assertBoundedRejection(
    () => parseRawZipArchive(compressedRangePastEof, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*sıkıştırılmış veri aralığı arşiv sınırlarını aşıyor/,
    'compressed data range exceeds buffer length'
  );

  // 5. Retained security bounds on parseRawZipArchive: path traversal, duplicate path, size, and ratio
  const traversalZip = writeDeterministicZip([
    { kind: 'uncompressed', path: '../evil.xml', data: Buffer.from('<x/>', 'utf8'), compression: 'STORE' },
  ]);
  assertBoundedRejection(
    () => parseRawZipArchive(traversalZip, IDML_LIMITS),
    /GUVENSIZ_ARSIV_YOLU:/,
    'path traversal (..)'
  );

  const absolutePathZip = writeDeterministicZip([
    { kind: 'uncompressed', path: '/etc/passwd', data: Buffer.from('x', 'utf8'), compression: 'STORE' },
  ]);
  assertBoundedRejection(
    () => parseRawZipArchive(absolutePathZip, IDML_LIMITS),
    /GUVENSIZ_ARSIV_YOLU:/,
    'absolute path traversal'
  );

  const duplicatePathZip = writeDeterministicZip([
    { kind: 'uncompressed', path: 'dup.xml', data: Buffer.from('<a/>', 'utf8'), compression: 'STORE' },
    { kind: 'uncompressed', path: 'dup.xml', data: Buffer.from('<b/>', 'utf8'), compression: 'STORE' },
  ]);
  assertBoundedRejection(
    () => parseRawZipArchive(duplicatePathZip, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI:.*yinelenen girdi yolu/,
    'duplicate Central Directory path'
  );

  assertBoundedRejection(
    () => parseRawZipArchive(singleEntryZip, { ...IDML_LIMITS, maxCompressedBytes: 10 }),
    /BOYUT_SINIRI_ASILDI:/,
    'maxCompressedBytes bound'
  );

  assertBoundedRejection(
    () => parseRawZipArchive(twoEntryZip, { ...IDML_LIMITS, maxEntries: 1 }),
    /GIRIS_SINIRI_ASILDI:/,
    'maxEntries bound'
  );

  assertBoundedRejection(
    () => parseRawZipArchive(singleEntryZip, { ...IDML_LIMITS, maxSingleEntryUncompressedBytes: 4 }),
    /GIRIS_ACILMIS_BOYUT_ASILDI:/,
    'maxSingleEntryUncompressedBytes bound'
  );

  assertBoundedRejection(
    () => parseRawZipArchive(twoEntryZip, { ...IDML_LIMITS, maxUncompressedBytes: 5 }),
    /TOPLAM_ACILMIS_BOYUT_ASILDI:/,
    'maxUncompressedBytes bound'
  );

  const ratioBombZip = writeDeterministicZip([
    {
      kind: 'uncompressed',
      path: 'bomb.xml',
      data: Buffer.from('A'.repeat(256 * 1024), 'utf8'),
      compression: 'DEFLATE',
      compressionLevel: 9,
    },
  ]);
  assertBoundedRejection(
    () => parseRawZipArchive(ratioBombZip, { ...IDML_LIMITS, maxCompressionRatio: 50 }),
    /ZIP_BOMBASI_TESPITI:/,
    'maxCompressionRatio bound'
  );
});

test('bounded LRU cache eviction: stays within configured maxBytes cap under distinct-archive churn', async () => {
  const lru = new BoundedLruByteCache<string>({ maxBytes: 1000, maxEntries: 10 });
  for (let i = 0; i < 20; i++) {
    assert.equal(lru.set(`k-${i}`, `v-${i}`, 250), true);
    const stats = lru.getStats();
    assert.ok(stats.totalBytes <= 1000, `Expected totalBytes <= 1000, got ${stats.totalBytes}`);
    assert.ok(stats.size <= 4, `Expected size <= 4, got ${stats.size}`);
  }
  assert.ok(lru.getStats().evictions >= 16);
  // Oversized single item is never inserted
  assert.equal(lru.set('oversized', 'huge', 1001), false);
  assert.equal(lru.has('oversized'), false);

  // Verify bounded DOCX cache honors byte cap without leaking
  const docxCache = new BoundedLruByteCache<Awaited<ReturnType<typeof getOrLoadValidatedDocx>>>({
    maxBytes: 128 * 1024,
    maxEntries: 2,
  });
  const docxA = await buildSyntheticDocxBuffer('simple-article');
  const docxB = await buildSyntheticDocxBuffer('complex-article');
  const limits = resolveDocxSecurityLimits();
  await getOrLoadValidatedDocx(docxA, limits, { cache: docxCache });
  await getOrLoadValidatedDocx(docxB, limits, { cache: docxCache });
  assert.ok(docxCache.getStats().totalBytes <= 128 * 1024);
  assert.ok(docxCache.getStats().size <= 2);
});

test('bounded LRU replacement updates retained accounting and rejects oversized replacement without evicting prior value', () => {
  const cache = new BoundedLruByteCache<{ revision: number }>({ maxBytes: 600, maxEntries: 2 });
  assert.equal(cache.set('a', { revision: 1 }, 200), true);
  assert.equal(cache.set('b', { revision: 1 }, 200), true);
  assert.equal(cache.set('a', { revision: 2 }, 300), true);
  assert.deepEqual(cache.get('a'), { revision: 2 });
  assert.equal(cache.getStats().totalBytes, 500);
  assert.equal(cache.getStats().size, 2);

  assert.equal(cache.set('a', { revision: 3 }, 601), false);
  assert.deepEqual(cache.get('a'), { revision: 2 });
  assert.equal(cache.getStats().totalBytes, 500);
  assert.equal(cache.getStats().size, 2);

  assert.equal(cache.set('c', { revision: 1 }, 200), true);
  assert.equal(cache.has('b'), false);
  assert.deepEqual(cache.get('a'), { revision: 2 });
  assert.equal(cache.getStats().totalBytes, 500);
  assert.equal(cache.getStats().size, 2);
  assert.equal(cache.getStats().evictions, 1);
});

test('identity rebinding regression: identical IDML bytes with different fileId/fileName/isSampleData hit content cache without stale identity', async () => {
  const idmlCache = new BoundedLruByteCache<Awaited<ReturnType<typeof getOrInspectIdmlSnapshot>>>({
    maxBytes: 16 * 1024 * 1024,
    maxEntries: 16,
  });
  const idmlBytes = await buildSyntheticIdmlBuffer('three-active-stories');

  const originalLoadAsync = JSZip.loadAsync;
  const originalParse = XMLParser.prototype.parse;
  let loadAsyncCalls = 0;
  let xmlParseCalls = 0;

  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  XMLParser.prototype.parse = function (xmlData: string | Buffer, ...rest: unknown[]) {
    xmlParseCalls++;
    return (originalParse as (data: string | Buffer, ...args: unknown[]) => unknown).call(
      this,
      xmlData,
      ...rest
    );
  };

  try {
    const first = await getOrInspectIdmlSnapshot(
      idmlBytes,
      { fileId: 'file-first', fileName: 'first.idml', isSampleData: false },
      idmlCache
    );
    assert.equal(loadAsyncCalls, 1);
    assert.ok(xmlParseCalls > 0);
    assert.equal(first.report.fileId, 'file-first');
    assert.equal(first.report.fileName, 'first.idml');
    assert.equal(first.report.isSampleData, false);
    assert.equal(idmlCache.getStats().size, 1);

    loadAsyncCalls = 0;
    xmlParseCalls = 0;
    const second = await getOrInspectIdmlSnapshot(
      idmlBytes,
      { fileId: 'file-second', fileName: 'second.idml', isSampleData: true },
      idmlCache
    );
    // Content-only cache key: single entry, cache hit, 0 decompressions, 0 XML parses
    assert.equal(loadAsyncCalls, 0);
    assert.equal(xmlParseCalls, 0);
    assert.equal(idmlCache.getStats().size, 1);
    assert.equal(idmlCache.getStats().hits, 1);

    // Caller identity rebound on second result without mutating first result
    assert.equal(first.report.fileId, 'file-first');
    assert.equal(first.report.fileName, 'first.idml');
    assert.equal(first.report.isSampleData, false);
    assert.equal(second.report.fileId, 'file-second');
    assert.equal(second.report.fileName, 'second.idml');
    assert.equal(second.report.isSampleData, true);
    assert.equal(second.sha256, first.sha256);
    assert.equal(second.report.documentFingerprint, first.report.documentFingerprint);
    assert.deepEqual(second.report.counts, first.report.counts);

    // Rebound report remains frozen and invalid identity still fails schema validation on cache hit
    assert.throws(() => {
      (second.report as { fileId: string }).fileId = 'mutated';
    }, TypeError);
    await assert.rejects(
      () => getOrInspectIdmlSnapshot(idmlBytes, { fileId: '', fileName: 'empty-id.idml' }, idmlCache),
      /fileId|too_small|>=1/i
    );
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
    XMLParser.prototype.parse = originalParse;
  }
});

test('production entrypoint warm path: inspectIdmlBuffer hits content cache with exact caller identity and semantic parity against inspectIdmlArchiveSession', async () => {
  clearSharedIdmlSnapshotCache();
  const idmlBytes = await buildSyntheticIdmlBuffer('three-active-stories');

  // Establish uncached reference directly from inspectIdmlArchiveSession (#146 baseline)
  const referenceSession = await inspectIdmlArchiveSession(idmlBytes, {
    fileId: 'prod-second',
    fileName: 'second-import.idml',
    isSampleData: true,
  });

  const originalLoadAsync = JSZip.loadAsync;
  const originalParse = XMLParser.prototype.parse;
  let loadAsyncCalls = 0;
  let xmlParseCalls = 0;

  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  XMLParser.prototype.parse = function (xmlData: string | Buffer, ...rest: unknown[]) {
    xmlParseCalls++;
    return (originalParse as (data: string | Buffer, ...args: unknown[]) => unknown).call(
      this,
      xmlData,
      ...rest
    );
  };

  try {
    const statsBefore = getSharedIdmlSnapshotCacheStats();

    // Cold call via production entrypoint inspectIdmlBuffer
    const coldReport = await inspectIdmlBuffer(idmlBytes, {
      fileId: 'prod-first',
      fileName: 'first-import.idml',
      isSampleData: false,
    });
    assert.equal(loadAsyncCalls, 1);
    assert.ok(xmlParseCalls > 0);
    assert.equal(coldReport.fileId, 'prod-first');
    assert.equal(coldReport.fileName, 'first-import.idml');
    assert.equal(coldReport.isSampleData, false);
    assert.equal(getSharedIdmlSnapshotCacheStats().misses, statsBefore.misses + 1);

    // Mutating returned report must not poison subsequent cache reads
    coldReport.fileId = 'caller-mutated';
    coldReport.stories.length = 0;

    // Warm call via production entrypoint with a different fileId/fileName/isSampleData
    loadAsyncCalls = 0;
    xmlParseCalls = 0;
    const warmReport = await inspectIdmlBuffer(idmlBytes, {
      fileId: 'prod-second',
      fileName: 'second-import.idml',
      isSampleData: true,
    });
    assert.equal(loadAsyncCalls, 0, 'Warm inspectIdmlBuffer call must perform 0 JSZip.loadAsync calls');
    assert.equal(xmlParseCalls, 0, 'Warm inspectIdmlBuffer call must perform 0 XML parses');
    assert.equal(getSharedIdmlSnapshotCacheStats().hits, statsBefore.hits + 1);

    // Semantic parity against uncached inspectIdmlArchiveSession (excluding wall-clock inspectedAt)
    const { inspectedAt: _warmTs, ...warmWithoutTs } = warmReport;
    const { inspectedAt: _refTs, ...refWithoutTs } = referenceSession.report;
    assert.deepEqual(warmWithoutTs, refWithoutTs);

    // Stricter ZipSecurityLimits must bypass cached entry and reject fail-closed
    await assert.rejects(
      () =>
        inspectIdmlBuffer(idmlBytes, {
          fileId: 'prod-strict',
          fileName: 'strict.idml',
          maxEntries: 2,
        }),
      /GIRIS_SINIRI_ASILDI/
    );
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
    XMLParser.prototype.parse = originalParse;
  }
});

test('production entrypoint warm path: buildDocxContentLedger hits validated DOCX cache with identity binding and parity against uncached baseline', async () => {
  clearSharedValidatedDocxCache();
  const docxBytes = await buildSyntheticDocxBuffer('complex-article');

  // Establish uncached baseline via loadAndValidateZipArchive + buildDocxContentLedgerFromEntries (#146/#152)
  const limits = resolveDocxSecurityLimits();
  const { entries: baselineEntries } = await loadAndValidateZipArchive(docxBytes, limits);
  const referenceLedger = buildDocxContentLedgerFromEntries(
    {
      entries: baselineEntries,
      sourceBytesSha256: sha256(docxBytes),
      byteLength: docxBytes.length,
    },
    {
      articleId: 'art-second',
      sourceFileId: 'file-second',
      fileName: 'second.docx',
    }
  );

  const originalLoadAsync = JSZip.loadAsync;
  const originalParse = XMLParser.prototype.parse;
  let loadAsyncCalls = 0;
  let documentXmlParseCalls = 0;

  (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = ((
    ...args: Parameters<typeof JSZip.loadAsync>
  ) => {
    loadAsyncCalls++;
    return originalLoadAsync.apply(JSZip, args);
  }) as typeof JSZip.loadAsync;

  XMLParser.prototype.parse = function (xmlData: string | Buffer, ...rest: unknown[]) {
    const text = typeof xmlData === 'string' ? xmlData : xmlData.toString('utf8');
    if (text.includes('<w:document') || text.includes('<w:body')) {
      documentXmlParseCalls++;
    }
    return (originalParse as (data: string | Buffer, ...args: unknown[]) => unknown).call(
      this,
      xmlData,
      ...rest
    );
  };

  try {
    const statsBefore = getSharedValidatedDocxCacheStats();

    // Cold call via production entrypoint buildDocxContentLedger
    const coldLedger = await buildDocxContentLedger(docxBytes, {
      articleId: 'art-first',
      sourceFileId: 'file-first',
      fileName: 'first.docx',
    });
    assert.equal(loadAsyncCalls, 1);
    assert.equal(documentXmlParseCalls, 1);
    assert.equal(coldLedger.source.articleId, 'art-first');
    assert.equal(coldLedger.source.fileId, 'file-first');
    assert.equal(coldLedger.source.fileName, 'first.docx');
    assert.equal(getSharedValidatedDocxCacheStats().misses, statsBefore.misses + 1);

    // Warm call via production entrypoint with different identity metadata
    loadAsyncCalls = 0;
    documentXmlParseCalls = 0;
    const warmLedger = await buildDocxContentLedger(docxBytes, {
      articleId: 'art-second',
      sourceFileId: 'file-second',
      fileName: 'second.docx',
    });
    assert.equal(loadAsyncCalls, 0, 'Warm buildDocxContentLedger call must perform 0 JSZip.loadAsync calls');
    assert.equal(
      documentXmlParseCalls,
      0,
      'Warm buildDocxContentLedger call must perform 0 word/document.xml parses'
    );
    assert.equal(getSharedValidatedDocxCacheStats().hits, statsBefore.hits + 1);
    assert.deepEqual(warmLedger, referenceLedger);

    // Stricter ZipSecurityLimits must bypass cached entry and reject fail-closed
    await assert.rejects(
      () =>
        buildDocxContentLedger(docxBytes, {
          articleId: 'art-strict',
          sourceFileId: 'file-strict',
          fileName: 'strict.docx',
          maxEntries: 2,
        }),
      /GIRIS_SINIRI_ASILDI/
    );
  } finally {
    (JSZip as unknown as { loadAsync: typeof JSZip.loadAsync }).loadAsync = originalLoadAsync;
    XMLParser.prototype.parse = originalParse;
  }
});

test('DOCX ledger cache key keeps identity tuple boundaries and omitted values distinct from empty strings', async () => {
  const bytes = await buildSyntheticDocxBuffer('complex-article');
  const cache = new ParsedArchiveCache();

  const delimiterIdentity = await cache.getOrBuildDocxLedger(bytes, {
    articleId: 'a\u0000b',
    sourceFileId: 'c',
    fileName: 'd.docx',
  });
  const differentIdentity = await cache.getOrBuildDocxLedger(bytes, {
    articleId: 'a',
    sourceFileId: 'b\u0000c',
    fileName: 'd.docx',
  });
  assert.deepEqual(
    [differentIdentity.source.articleId, differentIdentity.source.fileId, differentIdentity.source.fileName],
    ['a', 'b\u0000c', 'd.docx']
  );

  const omittedIdentity = await cache.getOrBuildDocxLedger(bytes, {
    sourceFileId: 'source',
    fileName: 'source.docx',
  });
  const emptyIdentity = await cache.getOrBuildDocxLedger(bytes, {
    articleId: '',
    sourceFileId: 'source',
    fileName: 'source.docx',
  });
  assert.equal(omittedIdentity.source.articleId, null);
  assert.equal(emptyIdentity.source.articleId, '');
});
