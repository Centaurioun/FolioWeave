import { XMLParser, type EntityDecoderOptions } from 'fast-xml-parser';
import { assertXmlSafeNoEntities } from '../../idml-core/src/index.ts';

export const SAFE_DOCX_XML_ENTITY_LIMITS = {
  maxTotalExpansions: 10_000,
  maxExpandedLength: 100_000,
} as const;

export const SAFE_DOCX_XML_MAX_DEPTH = 128;

export interface SafeDocxXmlParserOptions {
  preserveOrder?: boolean;
  maxTotalExpansions?: number;
  maxExpandedLength?: number;
  maxDepth?: number;
}

const PREDEFINED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const XML_ENTITY_PATTERN = /&(?:(amp|lt|gt|quot|apos);|#([^;&]*)(;?))/g;
const DECIMAL_DIGITS_PATTERN = /^[0-9]+$/;
const HEX_DIGITS_PATTERN = /^[0-9a-fA-F]+$/;

function isLegalXml10CodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

function formatInvalidEntitySnippet(raw: string): string {
  return raw.length > 32 ? `${raw.slice(0, 32)}...` : raw;
}

function parseNumericXmlCharacterReference(
  rawMatch: string,
  body: string,
  semicolon: string,
): string {
  if (semicolon !== ';') {
    throw new Error(
      `GUVENLIK_IHLALI_XML_NUMERIC_ENTITY: Unterminated numeric XML character reference: ${formatInvalidEntitySnippet(rawMatch)}`,
    );
  }

  const isHex = body.startsWith('x');
  const digits = isHex ? body.slice(1) : body;
  const isWellFormed = isHex
    ? HEX_DIGITS_PATTERN.test(digits)
    : DECIMAL_DIGITS_PATTERN.test(digits);

  if (!isWellFormed) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_NUMERIC_ENTITY: Malformed numeric XML character reference: ${formatInvalidEntitySnippet(rawMatch)}`,
    );
  }

  let firstNonZero = 0;
  while (firstNonZero < digits.length && digits.charCodeAt(firstNonZero) === 0x30) {
    firstNonZero += 1;
  }

  const significant = digits.slice(firstNonZero);
  const maxSignificantDigits = isHex ? 6 : 7;
  if (significant.length === 0 || significant.length > maxSignificantDigits) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_NUMERIC_ENTITY: Out-of-range or illegal XML 1.0 numeric character reference: ${formatInvalidEntitySnippet(rawMatch)}`,
    );
  }

  const codePoint = Number.parseInt(significant, isHex ? 16 : 10);
  if (!isLegalXml10CodePoint(codePoint)) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_NUMERIC_ENTITY: Illegal XML 1.0 numeric character reference: ${formatInvalidEntitySnippet(rawMatch)}`,
    );
  }

  return String.fromCodePoint(codePoint);
}

/**
 * Single-pass XML 1.0 entity decoder limited to the 5 predefined XML entities
 * and valid decimal/hex numeric character references (including leading zeroes),
 * bounded by expansion count and expanded character length. Malformed,
 * out-of-range, surrogate, and XML 1.0-illegal numeric references fail closed.
 * HTML named entities and external/DTD entities are never registered or decoded.
 */
export function createBoundedXmlEntityDecoder(limits?: {
  maxTotalExpansions?: number;
  maxExpandedLength?: number;
}): EntityDecoderOptions {
  const maxTotalExpansions = Math.max(
    1,
    limits?.maxTotalExpansions ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions,
  );
  const maxExpandedLength = Math.max(
    1,
    limits?.maxExpandedLength ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxExpandedLength,
  );

  let totalExpansions = 0;
  let totalExpandedLength = 0;

  return {
    setExternalEntities() {
      // Intentionally ignored: external entity definitions are forbidden.
    },
    addInputEntities() {
      // Intentionally ignored: DTD/internal entity definitions are forbidden.
    },
    setXmlVersion() {
      // Always enforce XML 1.0 legal character ranges.
    },
    reset() {
      totalExpansions = 0;
      totalExpandedLength = 0;
    },
    decode(text: string): string {
      if (!text.includes('&')) return text;
      return text.replace(
        XML_ENTITY_PATTERN,
        (
          match,
          named: string | undefined,
          numericBody: string | undefined,
          semicolon: string | undefined,
        ) => {
          const replacement =
            named !== undefined
              ? PREDEFINED_XML_ENTITIES[named]
              : parseNumericXmlCharacterReference(match, numericBody ?? '', semicolon ?? '');

          if (replacement === undefined) {
            return match;
          }

          totalExpansions += 1;
          if (totalExpansions > maxTotalExpansions) {
            throw new Error(
              `GUVENLIK_IHLALI_XML_ENTITY_LIMIT: Entity expansion count limit exceeded: ${totalExpansions} > ${maxTotalExpansions}`,
            );
          }

          totalExpandedLength += replacement.length;
          if (totalExpandedLength > maxExpandedLength) {
            throw new Error(
              `GUVENLIK_IHLALI_XML_ENTITY_LIMIT: Expanded entity length limit exceeded: ${totalExpandedLength} > ${maxExpandedLength}`,
            );
          }

          return replacement;
        },
      );
    },
  };
}

function isXmlTagNameStartChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x5f || // _
    code === 0x3a || // :
    code >= 0x80
  );
}

/**
 * Lightweight linear-time tag-depth scanner that rejects XML nesting deeper
 * than `maxDepth` before invoking `fast-xml-parser`.
 */
export function assertXmlNestingDepth(
  xmlText: string,
  entryPath: string,
  maxDepth = SAFE_DOCX_XML_MAX_DEPTH,
): void {
  const effectiveMaxDepth = Math.max(1, maxDepth);
  const len = xmlText.length;
  let depth = 0;
  let i = 0;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1 || lt + 1 >= len) break;

    const nextCode = xmlText.charCodeAt(lt + 1);

    // Comment <!-- ... -->, CDATA <![CDATA[ ... ]]>, or declaration <! ... >
    if (nextCode === 0x21) {
      if (xmlText.startsWith('<!--', lt)) {
        const end = xmlText.indexOf('-->', lt + 4);
        if (end === -1) break;
        i = end + 3;
        continue;
      }
      if (xmlText.startsWith('<![CDATA[', lt)) {
        const end = xmlText.indexOf(']]>', lt + 9);
        if (end === -1) break;
        i = end + 3;
        continue;
      }
      const end = xmlText.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    // Processing instruction / XML declaration <? ... ?>
    if (nextCode === 0x3f) {
      const end = xmlText.indexOf('?>', lt + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }

    // Closing tag </ ... >
    if (nextCode === 0x2f) {
      const end = xmlText.indexOf('>', lt + 2);
      if (end === -1) break;
      if (depth > 0) depth -= 1;
      i = end + 1;
      continue;
    }

    // Opening or self-closing tag <Name ... > / <Name ... />
    if (!isXmlTagNameStartChar(nextCode)) {
      i = lt + 1;
      continue;
    }

    let j = lt + 2;
    let quote = 0;
    let closeIdx = -1;
    while (j < len) {
      const ch = xmlText.charCodeAt(j);
      if (quote !== 0) {
        if (ch === quote) quote = 0;
      } else if (ch === 0x22 || ch === 0x27) {
        quote = ch;
      } else if (ch === 0x3e) {
        closeIdx = j;
        break;
      }
      j += 1;
    }

    if (closeIdx === -1) break;

    const isSelfClosing = closeIdx > lt + 1 && xmlText.charCodeAt(closeIdx - 1) === 0x2f;
    if (isSelfClosing) {
      if (depth + 1 > effectiveMaxDepth) {
        throw new Error(
          `GUVENLIK_IHLALI_XML_DEPTH_LIMIT: "${entryPath}" içinde XML iç içe geçme derinliği sınırını aştı (${depth + 1} > ${effectiveMaxDepth}).`,
        );
      }
    } else {
      depth += 1;
      if (depth > effectiveMaxDepth) {
        throw new Error(
          `GUVENLIK_IHLALI_XML_DEPTH_LIMIT: "${entryPath}" içinde XML iç içe geçme derinliği sınırını aştı (${depth} > ${effectiveMaxDepth}).`,
        );
      }
    }

    i = closeIdx + 1;
  }
}

/**
 * Enforces `assertXmlSafeNoEntities` and `assertXmlNestingDepth` before
 * parsing DOCX XML with bounded `fast-xml-parser` entity decoding (`htmlEntities: false`).
 */
export function parseSafeDocxXml<T = unknown>(
  xmlText: string,
  entryPath: string,
  options: SafeDocxXmlParserOptions = {},
): T {
  assertXmlSafeNoEntities(xmlText, entryPath);
  assertXmlNestingDepth(xmlText, entryPath, options.maxDepth ?? SAFE_DOCX_XML_MAX_DEPTH);

  const preserveOrder = options.preserveOrder ?? true;
  const maxTotalExpansions =
    options.maxTotalExpansions ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions;
  const maxExpandedLength =
    options.maxExpandedLength ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxExpandedLength;

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder,
    processEntities: {
      enabled: true,
      maxTotalExpansions,
      maxExpandedLength,
    },
    htmlEntities: false,
    entityDecoder: createBoundedXmlEntityDecoder({
      maxTotalExpansions,
      maxExpandedLength,
    }),
    ...(preserveOrder ? { trimValues: false, parseTagValue: false } : {}),
  });

  return parser.parse(xmlText) as T;
}
