export type SupportedXmlEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

export interface DecodedXmlBuffer {
  text: string;
  encoding: SupportedXmlEncoding;
}

const UTF8_DECLARED_ENCODINGS = new Set(['utf-8', 'utf8', 'us-ascii', 'ascii']);
const UTF16_DECLARED_ENCODINGS = new Set([
  'utf-16',
  'utf16',
  'utf-16le',
  'utf16le',
  'utf-16be',
  'utf16be',
]);
const UTF16_LE_LABELS = new Set(['utf-16le', 'utf16le']);
const UTF16_BE_LABELS = new Set(['utf-16be', 'utf16be']);
const GENERIC_UTF16_LABELS = new Set(['utf-16', 'utf16']);
const ASCII_LABELS = new Set(['us-ascii', 'ascii']);

const XML_PROLOG_ENCODING_RE = /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["'][^>]*\?>/i;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function assertEvenByteLength(slice: Buffer, entryPath: string, label: 'UTF-16BE' | 'UTF-16LE'): void {
  if (slice.byteLength % 2 !== 0) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz (tek bayt uzunluklu) ${label} kodlaması içeriyor.`,
    );
  }
}

function decodeUtf16BeBytes(slice: Buffer, entryPath: string): string {
  assertEvenByteLength(slice, entryPath, 'UTF-16BE');
  const swapped = Buffer.allocUnsafe(slice.byteLength);
  for (let i = 0; i < slice.byteLength; i += 2) {
    swapped[i] = slice[i + 1]!;
    swapped[i + 1] = slice[i]!;
  }
  return swapped.toString('utf16le');
}

function decodeUtf16LeBytes(slice: Buffer, entryPath: string): string {
  assertEvenByteLength(slice, entryPath, 'UTF-16LE');
  return slice.toString('utf16le');
}

function decodeUtf8Strict(slice: Buffer, entryPath: string): string {
  try {
    return utf8FatalDecoder.decode(slice);
  } catch {
    throw new Error(`GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz UTF-8 bayt dizisi içeriyor.`);
  }
}

function isBasicBmpXml10Code(code: number): boolean {
  const isXmlWhitespace = code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
  const isLowerBmp = code > 0x20 && code <= 0xd7ff;
  const isUpperBmp = code >= 0xe000 && code <= 0xfffd;
  return isXmlWhitespace || isLowerBmp || isUpperBmp;
}

function isValidLowSurrogate(text: string, index: number): boolean {
  if (index + 1 >= text.length) return false;
  const next = text.charCodeAt(index + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function throwXmlNulByteError(entryPath: string): never {
  throw new Error(
    `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" içinde yasaklanmış NUL baytı (0x00) tespit edildi.`,
  );
}

export function validateXml10CharactersAndNul(
  text: string,
  entryPath: string,
  onScan: () => void,
): void {
  onScan();
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x00) throwXmlNulByteError(entryPath);
    if (isBasicBmpXml10Code(code)) continue;
    if (isHighSurrogate(code) && isValidLowSurrogate(text, i)) {
      i += 1;
      continue;
    }
    if (text.indexOf('\0', i + 1) !== -1) throwXmlNulByteError(entryPath);
    throw new Error(
      `GUVENLIK_IHLALI_XML_CHARACTER: "${entryPath}" XML 1.0 için geçersiz Unicode karakteri içeriyor (U+${code.toString(16).toUpperCase()}).`,
    );
  }
}

function isUtf16EndianMatching(declared: string, detected: 'utf-16le' | 'utf-16be'): boolean {
  const labels = detected === 'utf-16le' ? UTF16_LE_LABELS : UTF16_BE_LABELS;
  return labels.has(declared);
}

function assertUtf16DeclaredEncoding(
  declared: string,
  detected: 'utf-16le' | 'utf-16be',
  hasBom: boolean,
  rawDeclared: string,
  entryPath: string,
): void {
  const endianValid = GENERIC_UTF16_LABELS.has(declared) ? hasBom : isUtf16EndianMatching(declared, detected);
  if (!UTF16_DECLARED_ENCODINGS.has(declared) || !endianValid) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-16 XML kodlaması bildiriyor ("${rawDeclared}").`,
    );
  }
}

function isAsciiEncodingInvalidForText(declared: string, text: string): boolean {
  return ASCII_LABELS.has(declared) && NON_ASCII_RE.test(text);
}

function isAllowedNonUtf16Declaration(
  declared: string,
  detectedEncoding: SupportedXmlEncoding | null,
): boolean {
  if (detectedEncoding === 'utf-8') return UTF8_DECLARED_ENCODINGS.has(declared);
  return UTF8_DECLARED_ENCODINGS.has(declared) || UTF16_DECLARED_ENCODINGS.has(declared);
}

export function validateDeclaredXmlEncoding(params: {
  text: string;
  detectedEncoding: SupportedXmlEncoding | null;
  entryPath: string;
  hasBom: boolean;
}): void {
  const { text, detectedEncoding, entryPath, hasBom } = params;
  const match = XML_PROLOG_ENCODING_RE.exec(text);
  if (!match) return;
  const rawDeclared = match[1]!;
  const declared = rawDeclared.trim().toLowerCase();

  if (detectedEncoding === 'utf-16le' || detectedEncoding === 'utf-16be') {
    assertUtf16DeclaredEncoding(declared, detectedEncoding, hasBom, rawDeclared, entryPath);
    return;
  }

  if (!isAllowedNonUtf16Declaration(declared, detectedEncoding) || isAsciiEncodingInvalidForText(declared, text)) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen XML kodlaması bildiriyor ("${rawDeclared}").`,
    );
  }
}

function isUtf32Prefix(prefixBe: number): boolean {
  if (prefixBe === 0x0000feff || prefixBe === 0xfffe0000) return true;
  const isBeStride = (prefixBe & 0xffffff00) === 0 && (prefixBe & 0xff) !== 0;
  const isLeStride = (prefixBe & 0x00ffffff) === 0 && (prefixBe >>> 24) !== 0;
  return isBeStride || isLeStride;
}

function assertSupported4ByteEncodingPrefix(buf: Buffer, entryPath: string): void {
  if (buf.byteLength < 4) return;
  const prefixBe = buf.readUInt32BE(0);
  if (isUtf32Prefix(prefixBe)) {
    throw new Error(`GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-32 XML kodlaması içeriyor.`);
  }
  if (prefixBe === 0x4c6fa794) {
    throw new Error(`GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen EBCDIC XML kodlaması içeriyor.`);
  }
}

function matchBomEncoding(
  buf: Buffer,
  entryPath: string,
): { text: string; encoding: SupportedXmlEncoding; hasBom: boolean } | null {
  if (buf.byteLength >= 3 && buf.readUIntBE(0, 3) === 0xefbbbf) {
    return { text: decodeUtf8Strict(buf.subarray(3), entryPath), encoding: 'utf-8', hasBom: true };
  }
  if (buf.byteLength < 2) return null;
  const bom16 = buf.readUInt16BE(0);
  if (bom16 === 0xfeff) {
    return { text: decodeUtf16BeBytes(buf.subarray(2), entryPath), encoding: 'utf-16be', hasBom: true };
  }
  if (bom16 === 0xfffe) {
    return { text: decodeUtf16LeBytes(buf.subarray(2), entryPath), encoding: 'utf-16le', hasBom: true };
  }
  return null;
}

function hasSecondWordPattern(buf: Buffer, highZero: boolean): boolean {
  if (buf.byteLength === 2) return true;
  if (buf.byteLength < 4) return false;
  return highZero ? buf[2] === 0x00 && buf[3] !== 0x00 : buf[2] !== 0x00 && buf[3] === 0x00;
}

function detectBomlessUtf16Endian(buf: Buffer): 'utf-16be' | 'utf-16le' | null {
  if (buf.byteLength < 2) return null;
  const [b0, b1] = [buf[0]!, buf[1]!];
  if (b0 === 0x00 && b1 !== 0x00 && hasSecondWordPattern(buf, true)) return 'utf-16be';
  if (b0 !== 0x00 && b1 === 0x00 && hasSecondWordPattern(buf, false)) return 'utf-16le';
  return null;
}

export function decodeRawXmlBuffer(
  input: Buffer | Uint8Array,
  entryPath: string,
): { text: string; encoding: SupportedXmlEncoding; hasBom: boolean } {
  const buf = toBuffer(input);
  if (buf.byteLength === 0) return { text: '', encoding: 'utf-8', hasBom: false };

  assertSupported4ByteEncodingPrefix(buf, entryPath);

  const bomDecoded = matchBomEncoding(buf, entryPath);
  if (bomDecoded) return bomDecoded;

  const bomlessEndian = detectBomlessUtf16Endian(buf);
  if (bomlessEndian === 'utf-16be') {
    return { text: decodeUtf16BeBytes(buf, entryPath), encoding: 'utf-16be', hasBom: false };
  }
  if (bomlessEndian === 'utf-16le') {
    return { text: decodeUtf16LeBytes(buf, entryPath), encoding: 'utf-16le', hasBom: false };
  }
  return { text: decodeUtf8Strict(buf, entryPath), encoding: 'utf-8', hasBom: false };
}
