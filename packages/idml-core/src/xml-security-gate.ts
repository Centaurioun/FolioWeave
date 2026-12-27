import { XMLParser, type EntityDecoderOptions, type X2jOptions } from 'fast-xml-parser';

/**
 * Shared maximum XML element nesting depth and recursive OOXML AST walker depth.
 */
export const DEFAULT_MAX_XML_DEPTH = 128;

export type SupportedXmlEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

export interface DecodedXmlBuffer {
  text: string;
  encoding: SupportedXmlEncoding;
}

export interface XmlSecurityValidationOptions {
  maxDepth?: number;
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
    input: string | Buffer | Uint8Array,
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
  'iso-8859-1',
  'latin1',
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

function validateDeclaredXmlEncoding(
  text: string,
  detectedEncoding: SupportedXmlEncoding,
  entryPath: string,
): void {
  const match = XML_PROLOG_ENCODING_RE.exec(text);
  if (!match) return;
  const declared = match[1]!.trim().toLowerCase();
  if (detectedEncoding === 'utf-8') {
    if (!ALLOWED_UTF8_DECLARED_ENCODINGS.has(declared)) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen XML kodlaması bildiriyor ("${match[1]}").`,
      );
    }
    return;
  }
  if (!ALLOWED_UTF16_DECLARED_ENCODINGS.has(declared)) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen UTF-16 XML kodlaması bildiriyor ("${match[1]}").`,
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
  const buf = toBuffer(input);
  const len = buf.byteLength;

  if (len === 0) {
    return { text: '', encoding: 'utf-8' };
  }

  // 1. Check 4-byte unsupported signatures BEFORE 2-byte BOMs (UTF-32LE starts with FF FE 00 00)
  if (len >= 4) {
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

  let encoding: SupportedXmlEncoding = 'utf-8';
  let text: string;

  // 2. Check UTF-8, UTF-16BE, and UTF-16LE BOMs
  if (len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    encoding = 'utf-8';
    try {
      text = utf8FatalDecoder.decode(buf.subarray(3));
    } catch {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz UTF-8 bayt dizisi içeriyor.`,
      );
    }
  } else if (len >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    encoding = 'utf-16be';
    text = decodeUtf16BeBytes(buf.subarray(2), entryPath);
  } else if (len >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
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
    try {
      text = utf8FatalDecoder.decode(buf);
    } catch {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" geçersiz UTF-8 bayt dizisi içeriyor.`,
      );
    }
  }

  if (text.includes('\0')) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" içinde yasaklanmış NUL baytı (0x00) tespit edildi.`,
    );
  }

  validateDeclaredXmlEncoding(text, encoding, entryPath);

  return { text, encoding };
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
  if (xmlText.includes('\0')) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" içinde yasaklanmış NUL baytı (0x00) tespit edildi.`,
    );
  }

  const prologMatch = XML_PROLOG_ENCODING_RE.exec(xmlText);
  if (prologMatch) {
    const declared = prologMatch[1]!.trim().toLowerCase();
    if (
      !ALLOWED_UTF8_DECLARED_ENCODINGS.has(declared) &&
      !ALLOWED_UTF16_DECLARED_ENCODINGS.has(declared)
    ) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_ENCODING: "${entryPath}" desteklenmeyen XML kodlaması bildiriyor ("${prologMatch[1]}").`,
      );
    }
  }

  const maxDepth = Math.max(1, options.maxDepth ?? DEFAULT_MAX_XML_DEPTH);
  const len = xmlText.length;
  let depth = 0;
  let i = 0;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1) break;

    if (lt + 1 >= len) break;
    const nextCode = xmlText.charCodeAt(lt + 1);

    // 1. Comment (`<!-- ... -->`), CDATA (`<![CDATA[ ... ]]>`), or DTD declaration (`<!...`)
    if (nextCode === 0x21 /* ! */) {
      if (xmlText.startsWith('<!--', lt)) {
        const end = xmlText.indexOf('-->', lt + 4);
        if (end === -1) {
          throw new Error(
            `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış XML yorumu tespit edildi.`,
          );
        }
        i = end + 3;
        continue;
      }

      if (xmlText.startsWith('<![CDATA[', lt)) {
        const end = xmlText.indexOf(']]>', lt + 9);
        if (end === -1) {
          throw new Error(
            `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış CDATA bölümü tespit edildi.`,
          );
        }
        i = end + 3;
        continue;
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
      if (declEnd === -1) break;
      i = declEnd + 1;
      continue;
    }

    // 2. Processing instruction (`<? ... ?>`)
    if (nextCode === 0x3f /* ? */) {
      const end = xmlText.indexOf('?>', lt + 2);
      if (end === -1) {
        throw new Error(
          `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış XML işleme yönergesi tespit edildi.`,
        );
      }
      i = end + 2;
      continue;
    }

    // 3. Closing tag (`</...>`)
    if (nextCode === 0x2f /* / */) {
      const end = xmlText.indexOf('>', lt + 2);
      if (end === -1) break;
      if (depth > 0) depth -= 1;
      i = end + 1;
      continue;
    }

    // 4. Opening or self-closing tag (`<tag ...>` or `<tag .../>`)
    if (isTagNameStartChar(nextCode)) {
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

      if (j >= len) break;

      const isSelfClosing = lastNonWsOutsideQuote === 0x2f /* / */;
      const effectiveDepth = depth + 1;
      if (effectiveDepth > maxDepth) {
        throw new Error(
          `GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${maxDepth}).`,
        );
      }

      if (!isSelfClosing) {
        depth = effectiveDepth;
      }

      i = j + 1;
      continue;
    }

    i = lt + 1;
  }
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
  const { text } = detectAndDecodeXmlBuffer(input, entryPath);
  validateXmlSecurity(text, entryPath, options);
  return text;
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
 * case-insensitively, decodes UTF-8/UTF-16LE/UTF-16BE buffers, and runs
 * DTD/ENTITY and tag-depth pre-validation before any parser runs.
 * Returns a map of archive entry path -> decoded UTF-8 XML text.
 */
export function scanArchiveXmlEntries(
  entries: ReadonlyMap<string, { buffer: Buffer }>,
  options: XmlSecurityValidationOptions = {},
): Map<string, string> {
  const decoded = new Map<string, string>();
  for (const [name, entry] of entries.entries()) {
    if (!isXmlOrRelsPath(name)) continue;
    decoded.set(name, decodeAndValidateXmlBuffer(entry.buffer, name, options));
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
  const defaultMaxDepth = config.maxDepth ?? DEFAULT_MAX_XML_DEPTH;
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

  const parser = new XMLParser(parserOptions);

  return {
    parse<T = unknown>(
      input: string | Buffer | Uint8Array,
      entryPath: string,
      overrides?: XmlSecurityValidationOptions,
    ): T {
      const effectiveMaxDepth = overrides?.maxDepth ?? defaultMaxDepth;
      const xmlText =
        typeof input === 'string'
          ? (validateXmlSecurity(input, entryPath, { maxDepth: effectiveMaxDepth }), input)
          : decodeAndValidateXmlBuffer(input, entryPath, { maxDepth: effectiveMaxDepth });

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
  input: string | Buffer | Uint8Array,
  entryPath: string,
  config: SafeXmlParserConfig = {},
): T {
  return createSafeXmlParser(config).parse<T>(input, entryPath);
}
