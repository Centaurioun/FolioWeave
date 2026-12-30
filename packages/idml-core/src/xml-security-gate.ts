import { XMLParser, type EntityDecoderOptions, type X2jOptions } from 'fast-xml-parser';

/**
 * Shared maximum XML element nesting depth and recursive OOXML AST walker depth.
 */
export const DEFAULT_MAX_XML_DEPTH = 128;
export const MAX_SUPPORTED_XML_DEPTH = 512;

export type SupportedXmlEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

const VALIDATED_XML_BRAND: unique symbol = Symbol('folioweave.validatedXmlDocument');

export interface ValidatedXmlDocument {
  readonly [VALIDATED_XML_BRAND]: true;
  readonly text: string;
  readonly entryPath: string;
  readonly encoding: SupportedXmlEncoding;
  readonly validatedMaxDepth: number;
}

export type SafeXmlInput = string | Buffer | Uint8Array | ValidatedXmlDocument;

export interface XmlSecurityGateMetrics {
  readonly decodeCount: number;
  readonly charScanCount: number;
  readonly structureScanCount: number;
  readonly parserInstantiationCount: number;
}

const gateMetrics = {
  decodeCount: 0,
  charScanCount: 0,
  structureScanCount: 0,
  parserInstantiationCount: 0,
};

export function getXmlSecurityGateMetrics(): XmlSecurityGateMetrics {
  return { ...gateMetrics };
}

export function resetXmlSecurityGateMetrics(): void {
  gateMetrics.decodeCount = 0;
  gateMetrics.charScanCount = 0;
  gateMetrics.structureScanCount = 0;
  gateMetrics.parserInstantiationCount = 0;
}

export function isValidatedXmlDocument(value: unknown): value is ValidatedXmlDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[VALIDATED_XML_BRAND] === true
  );
}

export interface DecodedXmlBuffer {
  text: string;
  encoding: SupportedXmlEncoding;
}

export interface XmlSecurityValidationOptions {
  maxDepth?: number;
}

export function resolveXmlDepthLimit(maxDepth: unknown, entryPath: string): number {
  const resolved = maxDepth === undefined ? DEFAULT_MAX_XML_DEPTH : maxDepth;
  if (!Number.isSafeInteger(resolved) || (resolved as number) < 1 || (resolved as number) > MAX_SUPPORTED_XML_DEPTH) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG: "${entryPath}" maxDepth 1 ile ${MAX_SUPPORTED_XML_DEPTH} arasında güvenli bir tam sayı olmalıdır.`,
    );
  }
  return resolved as number;
}

export function assertXmlTraversalDepth(depth: unknown, maxDepth: unknown, entryPath: string): void {
  const limit = resolveXmlDepthLimit(maxDepth, entryPath);
  if (!Number.isSafeInteger(depth) || (depth as number) < 0) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG: "${entryPath}" traversal depth non-negative safe integer olmalıdır.`,
    );
  }
  if ((depth as number) > limit) {
    throw new Error(`GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" traversal depth ${depth} exceeds ${limit}.`);
  }
}

export interface SafeXmlEntityDecodingConfig {
  enabled: true;
  entityDecoder: EntityDecoderOptions;
  maxTotalExpansions: number;
  maxExpandedLength: number;
}

export interface SafeXmlParserConfig {
  ignoreAttributes?: boolean;
  attributeNamePrefix?: string;
  textNodeName?: string;
  preserveOrder?: boolean;
  trimValues?: boolean;
  parseTagValue?: boolean;
  cdataPropName?: string;
  commentPropName?: string;
  ignorePiTags?: boolean;
  maxDepth?: number;
  /**
   * Defaults to `false` (`processEntities: false`, `htmlEntities: false`).
   * Callers such as `docx-core` may opt into bounded predefined/numeric entity decoding only.
   */
  entityDecoding?: SafeXmlEntityDecodingConfig | false;
}

export interface SafeXmlParser {
  parse<T = unknown>(
    input: SafeXmlInput,
    entryPath: string,
    overrides?: XmlSecurityValidationOptions,
  ): T;
}

const FORBIDDEN_DTD_KEYWORDS = new Set(['DOCTYPE', 'ENTITY', 'ELEMENT', 'ATTLIST']);

const ALLOWED_UTF8_DECLARED_ENCODINGS = new Set([
  'utf-8',
  'utf8',
  'us-ascii',
  'ascii',
]);

const ALLOWED_UTF16_DECLARED_ENCODINGS = new Set([
  'utf-16',
  'utf16',
  'utf-16le',
  'utf16le',
  'utf-16be',
  'utf16be',
]);

const XML_PROLOG_ENCODING_RE = /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["'][^>]*\?>/i;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiWordChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f || // _
    code === 0x2d // -
  );
}

function isTagNameStartChar(code: number): boolean {
  return isAsciiLetter(code) || code === 0x5f || code === 0x3a || code >= 0x80;
}

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function decodeUtf16BeBytes(slice: Buffer, entryPath: string): string {
  if (slice.byteLength % 2 !== 0) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz (tek bayt uzunluklu) UTF-16BE kodlaması içeriyor.`,
    );
  }
  const swapped = Buffer.allocUnsafe(slice.byteLength);
  for (let i = 0; i < slice.byteLength; i += 2) {
    swapped[i] = slice[i + 1]!;
    swapped[i + 1] = slice[i]!;
  }
  return swapped.toString('utf16le');
}

function decodeUtf16LeBytes(slice: Buffer, entryPath: string): string {
  if (slice.byteLength % 2 !== 0) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz (tek bayt uzunluklu) UTF-16LE kodlaması içeriyor.`,
    );
  }
  return slice.toString('utf16le');
}

function isAsciiDeclaredEncoding(declared: string): boolean {
  return declared === 'us-ascii' || declared === 'ascii';
}

function decodeUtf8Strict(slice: Buffer, entryPath: string): string {
  try {
    return utf8FatalDecoder.decode(slice);
  } catch {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz UTF-8 bayt dizisi içeriyor.`,
    );
  }
}

function assertNoXmlNulBytes(text: string, entryPath: string): void {
  if (text.includes('\0')) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" içinde yasaklanmış NUL baytı (0x00) tespit edildi.`,
    );
  }
}

function validateDeclaredXmlEncoding(
  text: string,
  detectedEncoding: SupportedXmlEncoding,
  entryPath: string,
  hasBom: boolean,
): void {
  const match = XML_PROLOG_ENCODING_RE.exec(text);
  if (!match) return;
  const declared = match[1]!.trim().toLowerCase();
  if (detectedEncoding === 'utf-8') {
    if (
      !ALLOWED_UTF8_DECLARED_ENCODINGS.has(declared) ||
      (isAsciiDeclaredEncoding(declared) && /[^\x00-\x7f]/.test(text))
    ) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen XML kodlaması bildiriyor ("${match[1]}").`,
      );
    }
    return;
  }
  const genericUtf16 = declared === 'utf-16' || declared === 'utf16';
  const matchingEndian = detectedEncoding === 'utf-16le'
    ? declared === 'utf-16le' || declared === 'utf16le'
    : declared === 'utf-16be' || declared === 'utf16be';
  if (!ALLOWED_UTF16_DECLARED_ENCODINGS.has(declared) || (genericUtf16 && !hasBom) || (!genericUtf16 && !matchingEndian)) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-16 XML kodlaması bildiriyor ("${match[1]}").`,
    );
  }
}

function isValidXml10BmpCodeUnit(code: number): boolean {
  return (
    (code >= 0x20 && code <= 0xd7ff) ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0xe000 && code <= 0xfffd)
  );
}

function assertValidXml10SurrogatePair(
  text: string,
  index: number,
  code: number,
  entryPath: string,
): number {
  const low = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
  if (code >= 0xd800 && code <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
    return index + 1;
  }
  throw new Error(
    `GUVENLIK_IHLALI_XML_CHARACTER: "${entryPath}" XML 1.0 için geçersiz Unicode karakteri içeriyor (U+${code.toString(16).toUpperCase()}).`,
  );
}

function validateXml10Characters(text: string, entryPath: string): void {
  gateMetrics.charScanCount += 1;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (isValidXml10BmpCodeUnit(code)) continue;
    i = assertValidXml10SurrogatePair(text, i, code, entryPath);
  }
}

function assertSupported4ByteEncodingPrefix(buf: Buffer, entryPath: string): void {
  if (buf.byteLength < 4) return;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  const b2 = buf[2]!;
  const b3 = buf[3]!;

  // UTF-32BE BOM (00 00 FE FF) or UTF-32LE BOM (FF FE 00 00)
  if (
    (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) ||
    (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00)
  ) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-32 XML kodlaması içeriyor.`,
    );
  }

  // BOM-less UTF-32BE (00 00 00 xx) or UTF-32LE (xx 00 00 00)
  if (
    (b0 === 0x00 && b1 === 0x00 && b2 === 0x00 && b3 !== 0x00) ||
    (b0 !== 0x00 && b1 === 0x00 && b2 === 0x00 && b3 === 0x00)
  ) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-32 XML kodlaması içeriyor.`,
    );
  }

  // EBCDIC "<?xm" (4C 6F A7 94)
  if (b0 === 0x4c && b1 === 0x6f && b2 === 0xa7 && b3 === 0x94) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen EBCDIC XML kodlaması içeriyor.`,
    );
  }
}

/**
 * Detects UTF-8, UTF-16LE, and UTF-16BE BOMs or NUL-byte patterns, decodes to
 * a JS UTF-16 string, and rejects unsupported encodings (UTF-32, EBCDIC,
 * invalid UTF-8 sequences, stray NUL bytes, or unsupported XML prolog encodings).
 */
export function detectAndDecodeXmlBuffer(
  input: Buffer | Uint8Array,
  entryPath: string,
): DecodedXmlBuffer {
  gateMetrics.decodeCount += 1;
  const buf = toBuffer(input);
  const len = buf.byteLength;

  if (len === 0) {
    return { text: '', encoding: 'utf-8' };
  }

  // 1. Check 4-byte unsupported signatures BEFORE 2-byte BOMs (UTF-32LE starts with FF FE 00 00)
  assertSupported4ByteEncodingPrefix(buf, entryPath);

  let encoding: SupportedXmlEncoding = 'utf-8';
  let text: string;
  let hasBom = false;

  // 2. Check UTF-8, UTF-16BE, and UTF-16LE BOMs
  if (len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    hasBom = true;
    encoding = 'utf-8';
    text = decodeUtf8Strict(buf.subarray(3), entryPath);
  } else if (len >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    hasBom = true;
    encoding = 'utf-16be';
    text = decodeUtf16BeBytes(buf.subarray(2), entryPath);
  } else if (len >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    hasBom = true;
    encoding = 'utf-16le';
    text = decodeUtf16LeBytes(buf.subarray(2), entryPath);
  } else if (
    len >= 2 &&
    buf[0] === 0x00 &&
    buf[1] !== 0x00 &&
    (len === 2 || (len >= 4 && buf[2] === 0x00 && buf[3] !== 0x00))
  ) {
    // BOM-less UTF-16BE NUL pattern
    encoding = 'utf-16be';
    text = decodeUtf16BeBytes(buf, entryPath);
  } else if (
    len >= 2 &&
    buf[0] !== 0x00 &&
    buf[1] === 0x00 &&
    (len === 2 || (len >= 4 && buf[2] !== 0x00 && buf[3] === 0x00))
  ) {
    // BOM-less UTF-16LE NUL pattern
    encoding = 'utf-16le';
    text = decodeUtf16LeBytes(buf, entryPath);
  } else {
    encoding = 'utf-8';
    text = decodeUtf8Strict(buf, entryPath);
  }

  assertNoXmlNulBytes(text, entryPath);
  validateXml10Characters(text, entryPath);
  validateDeclaredXmlEncoding(text, encoding, entryPath, hasBom);

  return { text, encoding };
}

function scanBangConstruct(xmlText: string, lt: number, entryPath: string): number {
  const len = xmlText.length;
  if (xmlText.startsWith('<!--', lt)) {
    const end = xmlText.indexOf('-->', lt + 4);
    if (end === -1) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış XML yorumu tespit edildi.`,
      );
    }
    return end + 3;
  }

  if (xmlText.startsWith('<![CDATA[', lt)) {
    const end = xmlText.indexOf(']]>', lt + 9);
    if (end === -1) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış CDATA bölümü tespit edildi.`,
      );
    }
    return end + 3;
  }

  // Check for forbidden DTD / entity declarations: <!DOCTYPE, <!ENTITY, <!ELEMENT, <!ATTLIST
  let kwStart = lt + 2;
  while (kwStart < len && isAsciiWhitespace(xmlText.charCodeAt(kwStart))) {
    kwStart += 1;
  }
  let kwEnd = kwStart;
  while (kwEnd < len && isAsciiLetter(xmlText.charCodeAt(kwEnd))) {
    kwEnd += 1;
  }
  if (kwEnd > kwStart) {
    const keyword = xmlText.slice(kwStart, kwEnd).toUpperCase();
    const boundaryOk = kwEnd >= len || !isAsciiWordChar(xmlText.charCodeAt(kwEnd));
    if (boundaryOk && FORBIDDEN_DTD_KEYWORDS.has(keyword)) {
      throw new Error(
        `GUVENLIK_IHLALI_XXE: "${entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi.`,
      );
    }
  }

  const declEnd = xmlText.indexOf('>', lt + 2);
  return declEnd === -1 ? -1 : declEnd + 1;
}

function scanOpeningOrSelfClosingTag(
  xmlText: string,
  lt: number,
  nextCode: number,
): { nextIndex: number; isSelfClosing: boolean } | null {
  const len = xmlText.length;
  let j = lt + 2;
  let quote = 0;
  let lastNonWsOutsideQuote = nextCode;

  while (j < len) {
    const ch = xmlText.charCodeAt(j);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
      quote = ch;
      lastNonWsOutsideQuote = ch;
    } else if (ch === 0x3e /* > */) {
      break;
    } else if (!isAsciiWhitespace(ch)) {
      lastNonWsOutsideQuote = ch;
    }
    j += 1;
  }

  if (j >= len) return null;
  return {
    nextIndex: j + 1,
    isSelfClosing: lastNonWsOutsideQuote === 0x2f /* / */,
  };
}

interface XmlStructureScanState {
  index: number;
  depth: number;
}

function scanBangConstructAndAdvance(
  xmlText: string,
  lt: number,
  state: XmlStructureScanState,
  entryPath: string,
): boolean {
  const nextIndex = scanBangConstruct(xmlText, lt, entryPath);
  if (nextIndex === -1) return false;
  state.index = nextIndex;
  return true;
}

function scanProcessingInstructionEnd(xmlText: string, lt: number, entryPath: string): number {
  const end = xmlText.indexOf('?>', lt + 2);
  if (end === -1) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış XML işleme yönergesi tespit edildi.`,
    );
  }
  return end + 2;
}

function scanClosingTagEnd(xmlText: string, lt: number, state: XmlStructureScanState): boolean {
  const end = xmlText.indexOf('>', lt + 2);
  if (end === -1) return false;
  if (state.depth > 0) state.depth -= 1;
  state.index = end + 1;
  return true;
}

function scanOpeningTagAndEnforceDepth(
  xmlText: string,
  lt: number,
  nextCode: number,
  state: XmlStructureScanState,
  maxDepth: number,
  entryPath: string,
): boolean {
  const tagScan = scanOpeningOrSelfClosingTag(xmlText, lt, nextCode);
  if (!tagScan) return false;

  const effectiveDepth = state.depth + 1;
  if (effectiveDepth > maxDepth) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${maxDepth}).`,
    );
  }

  state.depth = tagScan.isSelfClosing ? state.depth : effectiveDepth;
  state.index = tagScan.nextIndex;
  return true;
}

function advanceXmlStructureToken(
  xmlText: string,
  lt: number,
  state: XmlStructureScanState,
  maxDepth: number,
  entryPath: string,
): boolean {
  const nextCode = xmlText.charCodeAt(lt + 1);
  if (nextCode === 0x21 /* ! */) {
    return scanBangConstructAndAdvance(xmlText, lt, state, entryPath);
  }
  if (nextCode === 0x3f /* ? */) {
    state.index = scanProcessingInstructionEnd(xmlText, lt, entryPath);
    return true;
  }
  if (nextCode === 0x2f /* / */) {
    return scanClosingTagEnd(xmlText, lt, state);
  }
  if (isTagNameStartChar(nextCode)) {
    return scanOpeningTagAndEnforceDepth(xmlText, lt, nextCode, state, maxDepth, entryPath);
  }
  state.index = lt + 1;
  return true;
}

function validateXmlStructureAndDepth(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): number {
  const maxDepth = resolveXmlDepthLimit(options.maxDepth, entryPath);
  gateMetrics.structureScanCount += 1;
  const len = xmlText.length;
  const state: XmlStructureScanState = { index: 0, depth: 0 };

  while (state.index < len) {
    const lt = xmlText.indexOf('<', state.index);
    if (lt === -1 || lt + 1 >= len) break;
    if (!advanceXmlStructureToken(xmlText, lt, state, maxDepth, entryPath)) break;
  }

  return maxDepth;
}

/**
 * Single-pass streaming XML pre-validator:
 * - Rejects NUL bytes (prevents UTF-16-as-UTF-8 evasion on string callers).
 * - Rejects unsupported XML prolog encodings.
 * - Ignores comments (`<!-- ... -->`), CDATA sections (`<![CDATA[ ... ]]>`),
 *   and processing instructions (`<? ... ?>`).
 * - Rejects `DOCTYPE`, `ENTITY`, `ELEMENT`, and `ATTLIST` declarations.
 * - Enforces maximum element nesting depth (default 128) before AST allocation.
 */
export function validateXmlSecurity(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): void {
  assertNoXmlNulBytes(xmlText, entryPath);
  validateXml10Characters(xmlText, entryPath);

  const prologMatch = XML_PROLOG_ENCODING_RE.exec(xmlText);
  if (prologMatch) {
    const declared = prologMatch[1]!.trim().toLowerCase();
    if (
      (!ALLOWED_UTF8_DECLARED_ENCODINGS.has(declared) && !ALLOWED_UTF16_DECLARED_ENCODINGS.has(declared)) ||
      (isAsciiDeclaredEncoding(declared) && /[^\x00-\x7f]/.test(xmlText))
    ) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen XML kodlaması bildiriyor ("${prologMatch[1]}").`,
      );
    }
  }

  validateXmlStructureAndDepth(xmlText, entryPath, options);
}

/**
 * Decodes a raw XML buffer (UTF-8 / UTF-16LE / UTF-16BE) once, runs the
 * single-pass security pre-validator, and returns a frozen, symbol-branded
 * `ValidatedXmlDocument` token.
 */
export function decodeAndValidateXmlDocument(
  input: Buffer | Uint8Array,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): ValidatedXmlDocument {
  const { text, encoding } = detectAndDecodeXmlBuffer(input, entryPath);
  const validatedMaxDepth = validateXmlStructureAndDepth(text, entryPath, options);
  return Object.freeze({
    [VALIDATED_XML_BRAND]: true as const,
    text,
    entryPath,
    encoding,
    validatedMaxDepth,
  });
}

/**
 * Decodes a raw XML buffer (UTF-8 / UTF-16LE / UTF-16BE) and runs the
 * single-pass security pre-validator.
 */
export function decodeAndValidateXmlBuffer(
  input: Buffer | Uint8Array,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): string {
  return decodeAndValidateXmlDocument(input, entryPath, options).text;
}

/**
 * Backward-compatible entrypoint that enforces DTD/ENTITY blocking, NUL/encoding
 * rejection, and maximum XML nesting depth via the unified security gate.
 */
export function assertXmlSafeNoEntities(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): void {
  validateXmlSecurity(xmlText, entryPath, options);
}

/**
 * Case-insensitive check for `.xml` and `.rels` archive paths.
 */
export function isXmlOrRelsPath(entryPath: string): boolean {
  const lower = entryPath.toLowerCase();
  return lower.endsWith('.xml') || lower.endsWith('.rels');
}

/**
 * Archive-wide scanner that matches every `.xml` and `.rels` entry
 * case-insensitively, decodes UTF-8/UTF-16LE/UTF-16BE buffers once, and runs
 * DTD/ENTITY and tag-depth pre-validation before any parser runs.
 * Returns a map of archive entry path -> frozen, symbol-branded `ValidatedXmlDocument`.
 */
export function scanArchiveXmlDocuments(
  entries: ReadonlyMap<string, { buffer: Buffer }>,
  options: XmlSecurityValidationOptions = {},
): Map<string, ValidatedXmlDocument> {
  const validated = new Map<string, ValidatedXmlDocument>();
  for (const [name, entry] of entries.entries()) {
    if (!isXmlOrRelsPath(name)) continue;
    validated.set(name, decodeAndValidateXmlDocument(entry.buffer, name, options));
  }
  return validated;
}

/**
 * Compatibility wrapper around `scanArchiveXmlDocuments` that projects `.text`.
 */
export function scanArchiveXmlEntries(
  entries: ReadonlyMap<string, { buffer: Buffer }>,
  options: XmlSecurityValidationOptions = {},
): Map<string, string> {
  const validated = scanArchiveXmlDocuments(entries, options);
  const decoded = new Map<string, string>();
  for (const [name, doc] of validated.entries()) {
    decoded.set(name, doc.text);
  }
  return decoded;
}

/**
 * Unified factory for `fast-xml-parser` instances.
 * All XML parsing across `idml-core`, `docx-core`, and `src/server/` must go
 * through this gate so encoding normalization, DTD blocking, nesting depth
 * caps, and safe entity defaults (`processEntities: false`, `htmlEntities: false`)
 * are enforced consistently.
 */
export function createSafeXmlParser(config: SafeXmlParserConfig = {}): SafeXmlParser {
  const defaultMaxDepth = Object.prototype.hasOwnProperty.call(config, 'maxDepth') ? config.maxDepth : undefined;
  const entityDecoding = config.entityDecoding ?? false;

  const parserOptions: X2jOptions = {
    ignoreAttributes: config.ignoreAttributes ?? false,
    attributeNamePrefix: config.attributeNamePrefix ?? '@_',
    htmlEntities: false,
    ...(config.textNodeName !== undefined ? { textNodeName: config.textNodeName } : {}),
    ...(config.preserveOrder !== undefined ? { preserveOrder: config.preserveOrder } : {}),
    ...(config.trimValues !== undefined ? { trimValues: config.trimValues } : {}),
    ...(config.parseTagValue !== undefined ? { parseTagValue: config.parseTagValue } : {}),
    ...(config.cdataPropName !== undefined ? { cdataPropName: config.cdataPropName } : {}),
    ...(config.commentPropName !== undefined ? { commentPropName: config.commentPropName } : {}),
    ...(config.ignorePiTags !== undefined ? { ignorePiTags: config.ignorePiTags } : {}),
    ...(entityDecoding
      ? {
          processEntities: {
            enabled: true,
            maxTotalExpansions: entityDecoding.maxTotalExpansions,
            maxExpandedLength: entityDecoding.maxExpandedLength,
          },
          entityDecoder: entityDecoding.entityDecoder,
        }
      : {
          processEntities: false,
        }),
  };

  gateMetrics.parserInstantiationCount += 1;
  const parser = new XMLParser(parserOptions);

  return {
    parse<T = unknown>(
      input: SafeXmlInput,
      entryPath: string,
      overrides?: XmlSecurityValidationOptions,
    ): T {
      const requestedMaxDepth = overrides && Object.prototype.hasOwnProperty.call(overrides, 'maxDepth')
        ? overrides.maxDepth
        : defaultMaxDepth;
      const effectiveMaxDepth = resolveXmlDepthLimit(requestedMaxDepth, entryPath);
      let xmlText: string;
      if (isValidatedXmlDocument(input)) {
        xmlText = input.text;
        if (input.validatedMaxDepth > effectiveMaxDepth) {
          validateXmlStructureAndDepth(xmlText, entryPath, { maxDepth: effectiveMaxDepth });
        }
      } else if (typeof input === 'string') {
        validateXmlSecurity(input, entryPath, { maxDepth: effectiveMaxDepth });
        xmlText = input;
      } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
        xmlText = decodeAndValidateXmlDocument(input, entryPath, { maxDepth: effectiveMaxDepth }).text;
      } else if (
        typeof input === 'object' &&
        input !== null &&
        typeof (input as { text?: unknown }).text === 'string'
      ) {
        // Unbranded object mimicking ValidatedXmlDocument: treat as untrusted and run full validation.
        const untrustedText = (input as { text: string }).text;
        validateXmlSecurity(untrustedText, entryPath, { maxDepth: effectiveMaxDepth });
        xmlText = untrustedText;
      } else {
        throw new Error(
          `GUVENLIK_IHLALI_XML_INPUT: "${entryPath}" geçersiz XML girdi türü aldı.`,
        );
      }

      if (entityDecoding && typeof entityDecoding.entityDecoder.reset === 'function') {
        entityDecoding.entityDecoder.reset();
      }

      return parser.parse(xmlText) as T;
    },
  };
}

/**
 * One-shot helper that validates and parses XML via the unified security gate.
 */
export function parseSafeXml<T = unknown>(
  input: SafeXmlInput,
  entryPath: string,
  config: SafeXmlParserConfig = {},
): T {
  return createSafeXmlParser(config).parse<T>(input, entryPath);
}
