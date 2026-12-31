import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  inspectIdmlBuffer,
  inspectRawZipCentralDirectory,
  isUnsafeArchivePath,
  loadAndValidateZipArchive,
  openValidatedZipArchive,
  readValidatedZipArchive,
  type ZipSecurityLimits,
} from '../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';

const IDML_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'IDML',
  maxCompressedBytes: 10 * 1024 * 1024,
  maxUncompressedBytes: 20 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 10 * 1024 * 1024,
  maxEntries: 500,
  maxCompressionRatio: 120,
};

const DOCX_LIMITS: ZipSecurityLimits = {
  ...IDML_LIMITS,
  archiveLabel: 'DOCX',
};

interface SyntheticZipEntrySpec {
  name: string | Buffer;
  data: Buffer;
  method?: number; // 0 = STORE, 8 = DEFLATE, or custom unsupported method
  flags?: number;
  lfhName?: string | Buffer;
  lfhMethod?: number;
  lfhFlags?: number;
  lfhCrc32?: number;
  lfhCompressedSize?: number;
  lfhUncompressedSize?: number;
  cdCrc32?: number;
  cdCompressedSize?: number;
  cdUncompressedSize?: number;
  rawCompressedData?: Buffer;
  appendDataDescriptor?: boolean | 'unsigned';
}

/**
 * Deterministic low-level ZIP builder for crafting exact valid and adversarial ZIP structures.
 */
function buildRawZip(
  specs: SyntheticZipEntrySpec[],
  options?: {
    eocdComment?: Buffer;
    appendTrailingBytes?: Buffer;
    overrideCdOffset?: number;
    overrideCdSize?: number;
  }
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const spec of specs) {
    const cdNameBytes = Buffer.isBuffer(spec.name) ? spec.name : Buffer.from(spec.name, 'utf8');
    const lfhNameBytes = spec.lfhName !== undefined
      ? (Buffer.isBuffer(spec.lfhName) ? spec.lfhName : Buffer.from(spec.lfhName, 'utf8'))
      : cdNameBytes;
    const method = spec.method ?? 8;
    const flags = spec.flags ?? 0;
    const lfhFlags = spec.lfhFlags ?? flags;
    const lfhMethod = spec.lfhMethod ?? method;

    const compressedData = spec.rawCompressedData
      ?? (method === 0 ? spec.data : zlib.deflateRawSync(spec.data));
    const actualCrc = zlib.crc32(spec.data) >>> 0;

    const cdCrc32 = spec.cdCrc32 ?? actualCrc;
    const cdCompressedSize = spec.cdCompressedSize ?? compressedData.byteLength;
    const cdUncompressedSize = spec.cdUncompressedSize ?? spec.data.byteLength;

    const hasDataDescriptor = (flags & 0x0008) !== 0;
    const lfhCrc32 = spec.lfhCrc32 ?? (hasDataDescriptor ? 0 : cdCrc32);
    const lfhCompressedSize = spec.lfhCompressedSize ?? (hasDataDescriptor ? 0 : cdCompressedSize);
    const lfhUncompressedSize = spec.lfhUncompressedSize ?? (hasDataDescriptor ? 0 : cdUncompressedSize);

    const lfh = Buffer.alloc(30 + lfhNameBytes.byteLength);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(lfhFlags, 6);
    lfh.writeUInt16LE(lfhMethod, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(lfhCrc32 >>> 0, 14);
    lfh.writeUInt32LE(lfhCompressedSize >>> 0, 18);
    lfh.writeUInt32LE(lfhUncompressedSize >>> 0, 22);
    lfh.writeUInt16LE(lfhNameBytes.byteLength, 26);
    lfh.writeUInt16LE(0, 28); // extra len
    lfhNameBytes.copy(lfh, 30);

    const localHeaderOffset = offset;
    localParts.push(lfh, compressedData);
    offset += lfh.byteLength + compressedData.byteLength;

    if (spec.appendDataDescriptor) {
      const hasSignature = spec.appendDataDescriptor !== 'unsigned';
      const dd = Buffer.alloc(hasSignature ? 16 : 12);
      const valuesOffset = hasSignature ? 4 : 0;
      if (hasSignature) dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(cdCrc32 >>> 0, valuesOffset);
      dd.writeUInt32LE(cdCompressedSize >>> 0, valuesOffset + 4);
      dd.writeUInt32LE(cdUncompressedSize >>> 0, valuesOffset + 8);
      localParts.push(dd);
      offset += dd.byteLength;
    }

    const cd = Buffer.alloc(46 + cdNameBytes.byteLength);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12); // mod time
    cd.writeUInt16LE(0, 14); // mod date
    cd.writeUInt32LE(cdCrc32 >>> 0, 16);
    cd.writeUInt32LE(cdCompressedSize >>> 0, 20);
    cd.writeUInt32LE(cdUncompressedSize >>> 0, 24);
    cd.writeUInt16LE(cdNameBytes.byteLength, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(localHeaderOffset >>> 0, 42);
    cdNameBytes.copy(cd, 46);
    cdParts.push(cd);
  }

  const cdBuffer = Buffer.concat(cdParts);
  const cdOffset = options?.overrideCdOffset ?? offset;
  const cdSize = options?.overrideCdSize ?? cdBuffer.byteLength;
  const comment = options?.eocdComment ?? Buffer.alloc(0);

  const eocd = Buffer.alloc(22 + comment.byteLength);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(comment.byteLength, 20);
  comment.copy(eocd, 22);

  const parts = [...localParts, cdBuffer, eocd];
  if (options?.appendTrailingBytes) {
    parts.push(options.appendTrailingBytes);
  }
  return Buffer.concat(parts);
}

function collectProductionSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      collectProductionSourceFiles(full, acc);
    } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

test('zero production files under packages/ or src/ call JSZip.loadAsync', () => {
  const repoRoot = path.resolve(process.cwd());
  const prodFiles = [
    ...collectProductionSourceFiles(path.join(repoRoot, 'packages')),
    ...collectProductionSourceFiles(path.join(repoRoot, 'src')),
  ];

  const offenders: string[] = [];
  for (const file of prodFiles) {
    const content = fs.readFileSync(file, 'utf8');
    if (/\bJSZip\.loadAsync\b/.test(content)) {
      offenders.push(path.relative(repoRoot, file));
    }
  }

  assert.deepEqual(offenders, [], `Found forbidden JSZip.loadAsync in production files: ${offenders.join(', ')}`);
});

test('strict ZIP reader handles standard IDML/DOCX conventions: bit 3 data descriptors, UTF-8 bit 11 Turkish names, and zero-byte directory entries', async () => {
  const archive = buildRawZip([
    {
      name: 'Stories/',
      data: Buffer.alloc(0),
      method: 0,
    },
    {
      name: 'mimetype',
      data: Buffer.from('application/vnd.adobe.indesign-idml-package', 'utf8'),
      method: 0,
    },
    {
      name: 'Stories/ŞĞÜÖÇİ_şğüöçı.xml',
      data: Buffer.from('<Story Self="u1">Türkçe içerik: Iğdır ve İstanbul</Story>', 'utf8'),
      method: 8,
      flags: 0x0808, // bit 3 (data descriptor) + bit 11 (UTF-8)
      appendDataDescriptor: true,
    },
  ]);

  const loaded = await loadAndValidateZipArchive(archive, IDML_LIMITS);
  assert.equal(loaded.entries.has('Stories/'), false, 'zero-byte directory entries must not be exposed as file entries');
  assert.equal(
    loaded.entries.get('mimetype')?.buffer.toString('utf8'),
    'application/vnd.adobe.indesign-idml-package'
  );
  assert.equal(
    loaded.entries.get('Stories/ŞĞÜÖÇİ_şğüöçı.xml')?.buffer.toString('utf8'),
    '<Story Self="u1">Türkçe içerik: Iğdır ve İstanbul</Story>'
  );

  // Also verify standard synthetic IDML and DOCX fixtures still load cleanly
  const validIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const validDocx = await buildSyntheticDocxBuffer('complex-article');
  const idmlLoaded = await loadAndValidateZipArchive(validIdml, IDML_LIMITS);
  const docxLoaded = await loadAndValidateZipArchive(validDocx, DOCX_LIMITS);
  assert.ok(idmlLoaded.entries.has('designmap.xml'));
  assert.ok(docxLoaded.entries.has('word/document.xml'));

  // Exercise the production document parser entrypoints as well as the shared archive loader.
  const parsedIdml = await inspectIdmlBuffer(validIdml, {
    fileId: 'strict-zip-valid-idml',
    fileName: 'strict-zip-valid.idml',
    isSampleData: true,
  });
  assert.ok(parsedIdml.sha256);
  const parsedDocx = await parseDocxBuffer(validDocx, {
    articleId: 'strict-zip-valid-docx',
    sourceFileId: 'strict-zip-valid-docx-source',
    fileName: 'strict-zip-valid.docx',
    isSampleData: true,
  });
  assert.ok(parsedDocx.segments.length > 0);

  // Invalid UTF-8 byte sequence when bit 11 is set must be rejected
  const invalidUtf8Archive = buildRawZip([
    {
      name: Buffer.from([0x53, 0x74, 0x6f, 0x72, 0x79, 0x2f, 0xff, 0xfe]),
      data: Buffer.from('<Story/>', 'utf8'),
      method: 0,
      flags: 0x0800,
    },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(invalidUtf8Archive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
});

test('strict ZIP reader accepts valid unsigned data descriptors', async () => {
  const payload = Buffer.from('<Story Self="unsigned-dd">ok</Story>', 'utf8');
  const archive = buildRawZip([
    {
      name: 'Stories/Story_unsigned.xml',
      data: payload,
      method: 8,
      flags: 0x0008,
      appendDataDescriptor: 'unsigned',
    },
  ]);
  const loaded = await loadAndValidateZipArchive(archive, IDML_LIMITS);
  assert.equal(loaded.entries.get('Stories/Story_unsigned.xml')?.buffer.toString('utf8'), payload.toString('utf8'));
});

test('strict ZIP reader distinguishes aligned EOCD candidates from comment signatures and rejects cdOffset + cdSize > eocdOffset', async () => {
  // 1. Trailing bytes after EOCD (eocdOffset + 22 + commentLen !== buffer.byteLength)
  const trailingArchive = buildRawZip(
    [{ name: 'designmap.xml', data: Buffer.from('<Document/>', 'utf8'), method: 0 }],
    { appendTrailingBytes: Buffer.from('TRAILING_BYTES', 'utf8') }
  );
  assert.throws(() => inspectRawZipCentralDirectory(trailingArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  await assert.rejects(() => loadAndValidateZipArchive(trailingArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 2. Aligned fake EOCD embedded inside the real EOCD comment
  const fakeAlignedEocd = Buffer.alloc(22);
  fakeAlignedEocd.writeUInt32LE(0x06054b50, 0);
  fakeAlignedEocd.writeUInt16LE(0, 20); // commentLen = 0 so fakeOffset + 22 === buffer.byteLength
  const decoyAlignedArchive = buildRawZip(
    [{ name: 'designmap.xml', data: Buffer.from('<Document/>', 'utf8'), method: 0 }],
    { eocdComment: fakeAlignedEocd }
  );
  assert.throws(() => inspectRawZipCentralDirectory(decoyAlignedArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  await assert.rejects(() => loadAndValidateZipArchive(decoyAlignedArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 3. An unaligned EOCD signature is ordinary comment data, not another EOCD candidate.
  const decoyUnalignedComment = Buffer.concat([
    Buffer.from('prefix-', 'utf8'),
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    Buffer.from('-suffix', 'utf8'),
  ]);
  const decoyUnalignedArchive = buildRawZip(
    [{ name: 'designmap.xml', data: Buffer.from('<Document/>', 'utf8'), method: 0 }],
    { eocdComment: decoyUnalignedComment }
  );
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(decoyUnalignedArchive, IDML_LIMITS));
  await assert.doesNotReject(() => loadAndValidateZipArchive(decoyUnalignedArchive, IDML_LIMITS));

  // 4. cdOffset + cdSize > eocdOffset (overlapping Central Directory and EOCD)
  const baseArchive = buildRawZip([
    { name: 'designmap.xml', data: Buffer.from('<Document/>', 'utf8'), method: 0 },
  ]);
  const eocdOffset = baseArchive.byteLength - 22;
  const cdSize = baseArchive.readUInt32LE(eocdOffset + 12);
  const overlappingCdArchive = Buffer.from(baseArchive);
  overlappingCdArchive.writeUInt32LE(cdSize + 4, eocdOffset + 12);
  assert.throws(() => inspectRawZipCentralDirectory(overlappingCdArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  await assert.rejects(() => loadAndValidateZipArchive(overlappingCdArchive, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
});

test('strict ZIP reader rejects overlapping local record ranges', async () => {
  const nestedName = Buffer.from('nested.bin', 'utf8');
  const nestedData = Buffer.from('nested payload', 'utf8');
  const nestedHeader = Buffer.alloc(30 + nestedName.byteLength);
  nestedHeader.writeUInt32LE(0x04034b50, 0);
  nestedHeader.writeUInt16LE(20, 4);
  nestedHeader.writeUInt16LE(0, 6);
  nestedHeader.writeUInt16LE(0, 8);
  nestedHeader.writeUInt32LE(zlib.crc32(nestedData) >>> 0, 14);
  nestedHeader.writeUInt32LE(nestedData.byteLength, 18);
  nestedHeader.writeUInt32LE(nestedData.byteLength, 22);
  nestedHeader.writeUInt16LE(nestedName.byteLength, 26);
  nestedHeader.writeUInt16LE(0, 28);
  nestedName.copy(nestedHeader, 30);

  const firstData = Buffer.concat([Buffer.alloc(5, 0x41), nestedHeader, nestedData, Buffer.alloc(5, 0x42)]);
  const archive = buildRawZip([
    { name: 'first.bin', data: firstData, method: 0 },
    { name: nestedName, data: nestedData, method: 0 },
  ]);
  let eocdOffset = -1;
  for (let i = archive.byteLength - 22; i >= 0; i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  assert.notEqual(eocdOffset, -1);
  const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16);
  const firstNameLength = archive.readUInt16LE(centralDirectoryOffset + 28);
  const firstExtraLength = archive.readUInt16LE(centralDirectoryOffset + 30);
  const secondEntryOffset = centralDirectoryOffset + 46 + firstNameLength + firstExtraLength;
  const nestedLocalHeaderOffset = 30 + Buffer.byteLength('first.bin', 'utf8') + 5;
  archive.writeUInt32LE(nestedLocalHeaderOffset, secondEntryOffset + 42);

  await assert.rejects(loadAndValidateZipArchive(archive, IDML_LIMITS), /overlap|çakış|Çakış/i);
});

test('strict ZIP reader rejects LFH mismatches (filename, method, sizes, CRC-32, signature, encryption)', async () => {
  const payload = Buffer.from('<Story Self="u1">ok</Story>', 'utf8');

  // 1. LFH filename mismatch
  const lfhNameMismatch = buildRawZip([
    { name: 'Stories/Story_1.xml', lfhName: 'Stories/Story_2.xml', data: payload, method: 8 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhNameMismatch, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 2. LFH compression method mismatch
  const lfhMethodMismatch = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 8, lfhMethod: 0 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhMethodMismatch, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 3. LFH CRC-32 mismatch when bit 3 is unset
  const lfhCrcMismatch = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 8, lfhCrc32: 0x12345678 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhCrcMismatch, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 4. LFH uncompressed size mismatch when bit 3 is unset
  const lfhSizeMismatch = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 8, lfhUncompressedSize: payload.byteLength + 1 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhSizeMismatch, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 5. Invalid LFH signature
  const badLfhSig = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 0 },
  ]);
  badLfhSig.writeUInt32LE(0xdeadbeef, 0);
  await assert.rejects(() => loadAndValidateZipArchive(badLfhSig, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 6. LFH encrypted flag set while CD flag is clear
  const lfhEncrypted = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 0, lfhFlags: 0x0001 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhEncrypted, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 7. Data-descriptor bit must agree between LFH and central directory.
  const lfhDescriptorFlagMismatch = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 8, flags: 0x0008, lfhFlags: 0, appendDataDescriptor: true },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(lfhDescriptorFlagMismatch, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 8. Unsupported general-purpose flags are rejected even when LFH and CD agree.
  const unsupportedGeneralFlag = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 0, flags: 0x0020 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(unsupportedGeneralFlag, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // Deflate option bits are only meaningful for DEFLATE, not STORE.
  const deflateOptionOnStore = buildRawZip([
    { name: 'Stories/Story_1.xml', data: payload, method: 0, flags: 0x0002 },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(deflateOptionOnStore, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
});

test('strict ZIP reader rejects corrupted CRC-32 payloads, mismatched uncompressed size, encrypted entries, and unsupported compression methods', async () => {
  const payload = Buffer.from('<Story Self="u1">integrity check</Story>', 'utf8');

  // 1. Corrupted STORE payload (wrong CRC-32)
  const badStoreCrc = buildRawZip([
    {
      name: 'mimetype',
      data: payload,
      method: 0,
      cdCrc32: (zlib.crc32(payload) ^ 0xffffffff) >>> 0,
    },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(badStoreCrc, IDML_LIMITS), /BOZUK_IDML_ARSIVI.*CRC-32/);

  // 2. Corrupted DEFLATE payload (wrong CRC-32)
  const badDeflateCrc = buildRawZip([
    {
      name: 'Stories/Story_1.xml',
      data: payload,
      method: 8,
      cdCrc32: (zlib.crc32(payload) ^ 0x000000ff) >>> 0,
    },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(badDeflateCrc, IDML_LIMITS), /BOZUK_IDML_ARSIVI.*CRC-32/);

  // 3. Actual inflated size disagrees with Central Directory uncompressedSize
  const wrongUncompressedSize = buildRawZip([
    {
      name: 'Stories/Story_1.xml',
      data: payload,
      method: 8,
      cdUncompressedSize: payload.byteLength + 5,
    },
  ]);
  await assert.rejects(() => loadAndValidateZipArchive(wrongUncompressedSize, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);

  // 4. Encrypted entry in Central Directory (bit 0 and bit 6)
  for (const encFlag of [0x0001, 0x0040]) {
    const encryptedZip = buildRawZip([
      { name: 'Stories/Story_1.xml', data: payload, method: 0, flags: encFlag },
    ]);
    assert.throws(() => inspectRawZipCentralDirectory(encryptedZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
    await assert.rejects(() => loadAndValidateZipArchive(encryptedZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  }

  // 5. Unsupported compression methods (e.g., Deflate64 = 9, LZMA = 14)
  for (const unsupportedMethod of [9, 14]) {
    const unsupportedZip = buildRawZip([
      {
        name: 'Stories/Story_1.xml',
        data: payload,
        method: unsupportedMethod,
        rawCompressedData: payload,
      },
    ]);
    assert.throws(() => inspectRawZipCentralDirectory(unsupportedZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
    await assert.rejects(() => loadAndValidateZipArchive(unsupportedZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  }
});

test('strict ZIP reader rejects empty path segments, trailing-slash file entries, and case-colliding duplicates', async () => {
  // Direct unit check on isUnsafeArchivePath
  assert.equal(isUnsafeArchivePath('Stories//Story_u1.xml'), true);
  assert.equal(isUnsafeArchivePath('Stories/Story_u1.xml/'), true);
  assert.equal(isUnsafeArchivePath('Stories/', { allowDirectoryTrailingSlash: true }), false);
  assert.equal(isUnsafeArchivePath('Stories//', { allowDirectoryTrailingSlash: true }), true);
  assert.equal(isUnsafeArchivePath('Stories/Story_u1.xml'), false);

  // 1. Empty path segment (Stories//Story_u1.xml)
  const emptySegmentZip = buildRawZip([
    { name: 'Stories//Story_u1.xml', data: Buffer.from('<Story/>', 'utf8'), method: 0 },
  ]);
  assert.throws(() => inspectRawZipCentralDirectory(emptySegmentZip, IDML_LIMITS), /GUVENSIZ_ARSIV_YOLU/);
  await assert.rejects(() => loadAndValidateZipArchive(emptySegmentZip, IDML_LIMITS), /GUVENSIZ_ARSIV_YOLU/);

  // 2. Trailing-slash file entry (non-zero payload)
  const trailingSlashFileZip = buildRawZip([
    { name: 'Stories/Story_u1.xml/', data: Buffer.from('<Story/>', 'utf8'), method: 8 },
  ]);
  assert.throws(() => inspectRawZipCentralDirectory(trailingSlashFileZip, IDML_LIMITS), /GUVENSIZ_ARSIV_YOLU/);
  await assert.rejects(() => loadAndValidateZipArchive(trailingSlashFileZip, IDML_LIMITS), /GUVENSIZ_ARSIV_YOLU/);

  // 3. Case-colliding duplicates (macOS collision risk)
  const caseCollisionZip = buildRawZip([
    { name: 'Stories/Story_1.xml', data: Buffer.from('<Story Self="1"/>', 'utf8'), method: 0 },
    { name: 'stories/story_1.xml', data: Buffer.from('<Story Self="2"/>', 'utf8'), method: 0 },
  ]);
  assert.throws(() => inspectRawZipCentralDirectory(caseCollisionZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
  await assert.rejects(() => loadAndValidateZipArchive(caseCollisionZip, DOCX_LIMITS), /BOZUK_DOCX_ARSIVI/);

  // 4. File vs directory name collision
  const fileDirCollisionZip = buildRawZip([
    { name: 'Stories/', data: Buffer.alloc(0), method: 0 },
    { name: 'stories', data: Buffer.from('collision', 'utf8'), method: 0 },
  ]);
  assert.throws(() => inspectRawZipCentralDirectory(fileDirCollisionZip, IDML_LIMITS), /BOZUK_IDML_ARSIVI/);
});

test('streaming DEFLATE aborts before exceeding maxSingleEntryUncompressedBytes, maxCompressionRatio, or maxUncompressedBytes even with spoofed CD headers', async () => {
  // Create a 300 KB highly compressible payload, but lie in CD/LFH that uncompressedSize = 100 bytes
  const bombPayload = Buffer.alloc(300_000, 0x41);
  const compressedBomb = zlib.deflateRawSync(bombPayload);
  assert.ok(compressedBomb.byteLength < 2000, 'fixture payload must compress with high ratio');

  const spoofedBombZip = buildRawZip([
    {
      name: 'Stories/Story_bomb.xml',
      data: bombPayload,
      method: 8,
      rawCompressedData: compressedBomb,
      cdUncompressedSize: 100, // spoofed to bypass pre-decompression CD check
    },
  ]);

  // 1. Streaming single-entry byte cap
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(spoofedBombZip, {
        ...IDML_LIMITS,
        maxSingleEntryUncompressedBytes: 64 * 1024,
        maxCompressionRatio: 10_000,
      }),
    /GIRIS_ACILMIS_BOYUT_ASILDI/
  );

  // 2. Streaming live compression-ratio cap
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(spoofedBombZip, {
        ...IDML_LIMITS,
        maxSingleEntryUncompressedBytes: 10 * 1024 * 1024,
        maxCompressionRatio: 50,
      }),
    /ZIP_BOMBASI_TESPITI/
  );

  // 3. Streaming total uncompressed byte cap across entries
  const firstEntryData = Buffer.alloc(50_000, 0x42);
  const twoEntrySpoofedZip = buildRawZip([
    { name: 'designmap.xml', data: firstEntryData, method: 0 },
    {
      name: 'Stories/Story_bomb.xml',
      data: bombPayload,
      method: 8,
      rawCompressedData: compressedBomb,
      cdUncompressedSize: 100,
    },
  ]);
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(twoEntrySpoofedZip, {
        ...IDML_LIMITS,
        maxSingleEntryUncompressedBytes: 10 * 1024 * 1024,
        maxUncompressedBytes: 100_000,
        maxCompressionRatio: 10_000,
      }),
    /TOPLAM_ACILMIS_BOYUT_ASILDI/
  );
});

test('filtered reads return complete directoryEntries while extracting only matching entries and still failing closed on non-matching archive attacks', async () => {
  const docPayload = Buffer.from('<w:document><w:body/></w:document>', 'utf8');
  const commentsPayload = Buffer.from('<w:comments><w:comment w:id="1"/></w:comments>', 'utf8');
  const mediaPayload = Buffer.alloc(16 * 1024, 0x7f);

  const validDocx = buildRawZip([
    { name: 'word/', data: Buffer.alloc(0), method: 0 },
    { name: 'word/document.xml', data: docPayload, method: 8 },
    { name: 'word/comments.xml', data: commentsPayload, method: 8 },
    { name: 'word/media/image1.jpg', data: mediaPayload, method: 0 },
  ]);

  const filtered = await loadAndValidateZipArchive(validDocx, DOCX_LIMITS, {
    entryFilter: (entry) => entry.path === 'word/comments.xml' || entry.path === 'word/',
    copyStoreEntries: false,
  });

  assert.equal(filtered.entries.size, 1, 'only matching non-directory entry should be extracted');
  assert.equal(filtered.entries.has('word/comments.xml'), true);
  assert.equal(filtered.entries.has('word/document.xml'), false);
  assert.equal(filtered.entries.has('word/media/image1.jpg'), false);
  assert.equal(filtered.entries.has('word/'), false, 'directory entries must never be exposed in entries map');
  assert.equal(filtered.entries.get('word/comments.xml')?.buffer.toString('utf8'), commentsPayload.toString('utf8'));
  assert.deepEqual(
    filtered.directoryEntries.map((e) => e.path),
    ['word/', 'word/document.xml', 'word/comments.xml', 'word/media/image1.jpg'],
    'directoryEntries must expose all validated Central Directory entries'
  );

  // 1. Zip-slip in a non-matching entry must still be rejected
  const zipSlipArchive = buildRawZip([
    { name: 'word/comments.xml', data: commentsPayload, method: 8 },
    { name: '../escape.txt', data: Buffer.from('evil', 'utf8'), method: 0 },
  ]);
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(zipSlipArchive, DOCX_LIMITS, {
        entryFilter: (entry) => entry.path === 'word/comments.xml',
      }),
    /GUVENSIZ_ARSIV_YOLU/
  );

  // 2. Duplicate / case-colliding non-matching entries must still be rejected
  const caseCollisionArchive = buildRawZip([
    { name: 'word/comments.xml', data: commentsPayload, method: 8 },
    { name: 'word/media/Pic.jpg', data: Buffer.from('a', 'utf8'), method: 0 },
    { name: 'word/media/pic.jpg', data: Buffer.from('b', 'utf8'), method: 0 },
  ]);
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(caseCollisionArchive, DOCX_LIMITS, {
        entryFilter: (entry) => entry.path === 'word/comments.xml',
      }),
    /BOZUK_DOCX_ARSIVI/
  );

  // 3. Corrupt LFH metadata on a non-matching entry must still be rejected
  const corruptNonMatchingLfh = buildRawZip([
    { name: 'word/comments.xml', data: commentsPayload, method: 8 },
    { name: 'word/media/image1.jpg', lfhName: 'word/media/other.jpg', data: mediaPayload, method: 0 },
  ]);
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(corruptNonMatchingLfh, DOCX_LIMITS, {
        entryFilter: (entry) => entry.path === 'word/comments.xml',
      }),
    /BOZUK_DOCX_ARSIVI/
  );

  // 4. Overlapping local headers involving non-matching entries must still be rejected
  const nestedName = Buffer.from('word/media/nested.bin', 'utf8');
  const nestedData = Buffer.from('nested payload', 'utf8');
  const nestedHeader = Buffer.alloc(30 + nestedName.byteLength);
  nestedHeader.writeUInt32LE(0x04034b50, 0);
  nestedHeader.writeUInt16LE(20, 4);
  nestedHeader.writeUInt16LE(0, 6);
  nestedHeader.writeUInt16LE(0, 8);
  nestedHeader.writeUInt32LE(zlib.crc32(nestedData) >>> 0, 14);
  nestedHeader.writeUInt32LE(nestedData.byteLength, 18);
  nestedHeader.writeUInt32LE(nestedData.byteLength, 22);
  nestedHeader.writeUInt16LE(nestedName.byteLength, 26);
  nestedHeader.writeUInt16LE(0, 28);
  nestedName.copy(nestedHeader, 30);

  const firstData = Buffer.concat([Buffer.alloc(5, 0x41), nestedHeader, nestedData, Buffer.alloc(5, 0x42)]);
  const overlappingFilteredArchive = buildRawZip([
    { name: 'word/media/first.bin', data: firstData, method: 0 },
    { name: nestedName, data: nestedData, method: 0 },
    { name: 'word/comments.xml', data: commentsPayload, method: 8 },
  ]);
  let eocdOffset = -1;
  for (let i = overlappingFilteredArchive.byteLength - 22; i >= 0; i -= 1) {
    if (overlappingFilteredArchive.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  assert.notEqual(eocdOffset, -1);
  const cdOffset = overlappingFilteredArchive.readUInt32LE(eocdOffset + 16);
  const firstNameLen = overlappingFilteredArchive.readUInt16LE(cdOffset + 28);
  const firstExtraLen = overlappingFilteredArchive.readUInt16LE(cdOffset + 30);
  const secondCdOffset = cdOffset + 46 + firstNameLen + firstExtraLen;
  const nestedLfhOffset = 30 + Buffer.byteLength('word/media/first.bin', 'utf8') + 5;
  overlappingFilteredArchive.writeUInt32LE(nestedLfhOffset, secondCdOffset + 42);

  await assert.rejects(
    () =>
      loadAndValidateZipArchive(overlappingFilteredArchive, DOCX_LIMITS, {
        entryFilter: (entry) => entry.path === 'word/comments.xml',
      }),
    /BOZUK_DOCX_ARSIVI/
  );
});

test('zero-copy STORE mode shares backing ArrayBuffer while default mode copies, and both enforce CRC-32', async () => {
  // Exceed Buffer.poolSize (8 KiB) so Buffer.from allocates a dedicated ArrayBuffer rather than sharing the slab pool
  const storePayload = Buffer.alloc(16 * 1024, 0x5a);
  const validStoreZip = buildRawZip([
    { name: 'word/media/photo.bin', data: storePayload, method: 0 },
  ]);

  // Default mode (copyStoreEntries omitted -> true) allocates an independent copy
  const defaultLoaded = await loadAndValidateZipArchive(validStoreZip, DOCX_LIMITS);
  const defaultBuf = defaultLoaded.entries.get('word/media/photo.bin')!.buffer;
  assert.deepEqual(defaultBuf, storePayload);
  assert.notEqual(
    defaultBuf.buffer,
    validStoreZip.buffer,
    'default STORE mode must copy payload into a separate ArrayBuffer'
  );

  // Zero-copy mode (copyStoreEntries: false) shares the input archive backing ArrayBuffer
  const zeroCopyLoaded = await loadAndValidateZipArchive(validStoreZip, DOCX_LIMITS, {
    copyStoreEntries: false,
  });
  const zeroCopyBuf = zeroCopyLoaded.entries.get('word/media/photo.bin')!.buffer;
  assert.deepEqual(zeroCopyBuf, storePayload);
  assert.equal(
    zeroCopyBuf.buffer,
    validStoreZip.buffer,
    'zero-copy STORE mode must return a subarray sharing the input ArrayBuffer'
  );
  assert.ok(
    zeroCopyBuf.byteOffset >= validStoreZip.byteOffset &&
      zeroCopyBuf.byteOffset + zeroCopyBuf.byteLength <= validStoreZip.byteOffset + validStoreZip.byteLength,
    'zero-copy STORE slice must point directly inside the input archive byte range'
  );

  // CRC-32 mismatch in zero-copy STORE mode must still throw BOZUK_DOCX_ARSIVI / BOZUK_IDML_ARSIVI
  const badStoreCrcZip = buildRawZip([
    {
      name: 'word/media/photo.bin',
      data: storePayload,
      method: 0,
      cdCrc32: (zlib.crc32(storePayload) ^ 0xdeadbeef) >>> 0,
    },
  ]);
  await assert.rejects(
    () => loadAndValidateZipArchive(badStoreCrcZip, DOCX_LIMITS, { copyStoreEntries: false }),
    /BOZUK_DOCX_ARSIVI.*CRC-32/
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(badStoreCrcZip, IDML_LIMITS, { copyStoreEntries: false }),
    /BOZUK_IDML_ARSIVI.*CRC-32/
  );

  // CRC-32 mismatch in bounded sync DEFLATE mode must throw BOZUK_DOCX_ARSIVI / BOZUK_IDML_ARSIVI
  const deflatePayload = Buffer.from('<w:document>sync deflate crc test</w:document>', 'utf8');
  const badDeflateCrcZip = buildRawZip([
    {
      name: 'word/document.xml',
      data: deflatePayload,
      method: 8,
      cdCrc32: (zlib.crc32(deflatePayload) ^ 0x00ff00ff) >>> 0,
    },
  ]);
  await assert.rejects(
    () => loadAndValidateZipArchive(badDeflateCrcZip, DOCX_LIMITS, { copyStoreEntries: false }),
    /BOZUK_DOCX_ARSIVI.*CRC-32/
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(badDeflateCrcZip, IDML_LIMITS),
    /BOZUK_IDML_ARSIVI.*CRC-32/
  );
});

test('bounded sync DEFLATE handles zero remaining budget and >1 MiB streaming fallback enforces integrity', async () => {
  // 1. Exact total budget consumed by entry 1, followed by a 0-byte DEFLATE entry (must succeed)
  //    and a spoofed non-empty DEFLATE entry claiming 0 bytes (must fail with TOPLAM_ACILMIS_BOYUT_ASILDI).
  const exactFirst = Buffer.alloc(1024, 0x55);
  const zeroBudgetValidZip = buildRawZip([
    { name: 'first.bin', data: exactFirst, method: 0 },
    { name: 'empty.xml', data: Buffer.alloc(0), method: 8 },
  ]);
  const loadedZeroBudget = await loadAndValidateZipArchive(zeroBudgetValidZip, {
    ...IDML_LIMITS,
    maxUncompressedBytes: 1024,
  });
  assert.equal(loadedZeroBudget.entries.get('empty.xml')?.uncompressedBytes, 0);

  const spoofedOverZeroBudget = buildRawZip([
    { name: 'first.bin', data: exactFirst, method: 0 },
    {
      name: 'spoofed.xml',
      data: Buffer.from('X', 'utf8'),
      method: 8,
      cdUncompressedSize: 0,
    },
  ]);
  await assert.rejects(
    () =>
      loadAndValidateZipArchive(spoofedOverZeroBudget, {
        ...IDML_LIMITS,
        maxUncompressedBytes: 1024,
      }),
    /TOPLAM_ACILMIS_BOYUT_ASILDI/
  );

  // 2. Large (> 1 MiB) DEFLATE entry exercises the streaming inflateRawBounded fallback
  const largePayload = Buffer.alloc(1024 * 1024 + 4096);
  let state = 0x12345678;
  for (let i = 0; i < largePayload.byteLength; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    largePayload[i] = state & 0xff;
  }
  const largeValidZip = buildRawZip([
    { name: 'Stories/Story_large.xml', data: largePayload, method: 8 },
  ]);
  const largeLoaded = await loadAndValidateZipArchive(largeValidZip, IDML_LIMITS);
  assert.equal(largeLoaded.entries.get('Stories/Story_large.xml')?.uncompressedBytes, largePayload.byteLength);
  assert.deepEqual(largeLoaded.entries.get('Stories/Story_large.xml')?.buffer, largePayload);
});

test('openValidatedZipArchive supports lazy memoized reads, concurrent deduplication, zero-copy store reads, and strict close() lifecycle', async () => {
  const xmlPayload = Buffer.from('<Story Self="lazy1">Türkçe tembel okuma</Story>', 'utf8');
  const assetPayload = Buffer.alloc(128, 0x7a);
  const archive = buildRawZip([
    { name: 'designmap.xml', data: Buffer.from('<Document/>', 'utf8'), method: 0 },
    { name: 'Stories/Story_lazy1.xml', data: xmlPayload, method: 8 },
    { name: 'Assets/binary.bin', data: assetPayload, method: 8 },
  ]);

  const handle = openValidatedZipArchive(archive, IDML_LIMITS);
  assert.equal(handle.isClosed(), false);
  assert.deepEqual(handle.listEntries(), ['designmap.xml', 'Stories/Story_lazy1.xml', 'Assets/binary.bin']);
  assert.equal(handle.has('Stories/Story_lazy1.xml'), true);
  assert.equal(handle.has('Stories/missing.xml'), false);

  const [textA, textB] = await Promise.all([
    handle.readText('Stories/Story_lazy1.xml'),
    handle.readText('Stories/Story_lazy1.xml'),
  ]);
  assert.equal(textA, xmlPayload.toString('utf8'));
  assert.equal(textB, xmlPayload.toString('utf8'));
  assert.equal(await handle.readEntry('Stories/missing.xml'), undefined);

  handle.close();
  assert.equal(handle.isClosed(), true);
  assert.deepEqual(handle.listEntries(), []);
  await assert.rejects(() => handle.readEntry('designmap.xml'), /ARSIV_KAPALI/);
  await assert.rejects(() => handle.readText('Stories/Story_lazy1.xml'), /ARSIV_KAPALI/);

  // Selective entryFilter skips unrequested binary assets
  const selective = await readValidatedZipArchive(archive, IDML_LIMITS, {
    entryFilter: (entry) => entry.path.endsWith('.xml'),
    copyStoreEntries: false,
  });
  assert.equal(selective.entries.has('designmap.xml'), true);
  assert.equal(selective.entries.has('Stories/Story_lazy1.xml'), true);
  assert.equal(selective.entries.has('Assets/binary.bin'), false);
});

test('sync DEFLATE fast-path enforces effectiveCap === 0 when total uncompressed limit is already reached', async () => {
  const firstPayload = Buffer.alloc(100, 0x41);
  const secondPayload = Buffer.from('A', 'utf8');
  const archive = buildRawZip([
    { name: 'designmap.xml', data: firstPayload, method: 0 },
    { name: 'Stories/Story_1.xml', data: secondPayload, method: 8 },
  ]);

  await assert.rejects(
    () =>
      loadAndValidateZipArchive(archive, {
        ...IDML_LIMITS,
        maxUncompressedBytes: 100,
      }),
    /TOPLAM_ACILMIS_BOYUT_ASILDI/,
  );
});
