import type { EntityDecoderOptions } from 'fast-xml-parser';
import {
  createSafeXmlParser,
  DEFAULT_MAX_XML_DEPTH,
  type SafeXmlParser,
  validateXmlSecurity,
} from '../../idml-core/src/xml-security-gate.ts';

export const SAFE_DOCX_XML_ENTITY_LIMITS = {
  maxTotalExpansions: 10_000,
  maxExpandedLength: 100_000,
} as const;

export const DEFAULT_MAX_XML_NESTING_DEPTH = DEFAULT_MAX_XML_DEPTH;

export interface SafeDocxXmlParserOptions {
  preserveOrder?: boolean;
  maxTotalExpansions?: number;
  maxExpandedLength?: number;
  maxDepth?: number;
  maxNestingDepth?: number;
}

/**
 * Linear-time XML element nesting depth guard delegating to the unified XML security gate.
 */
export function assertXmlNestingDepth(
  xmlText: string,
  entryPath: string,
  maxDepth = DEFAULT_MAX_XML_NESTING_DEPTH,
): void {
  validateXmlSecurity(xmlText, entryPath, { maxDepth });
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

const MAX_CACHED_CUSTOM_DOCX_PARSERS = 16;

let defaultOrderedDocxParser: SafeXmlParser | null = null;
let defaultUnorderedDocxParser: SafeXmlParser | null = null;
const customDocxXmlParserCache = new Map<string, SafeXmlParser>();

function buildSafeDocxXmlParser(
  preserveOrder: boolean,
  maxTotalExpansions: number,
  maxExpandedLength: number,
): SafeXmlParser {
  return createSafeXmlParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder,
    entityDecoding: {
      enabled: true,
      maxTotalExpansions,
      maxExpandedLength,
      entityDecoder: createBoundedXmlEntityDecoder({
        maxTotalExpansions,
        maxExpandedLength,
      }),
    },
    ...(preserveOrder ? { trimValues: false, parseTagValue: false } : {}),
  });
}

function getSafeDocxXmlParser(
  preserveOrder: boolean,
  maxTotalExpansions: number,
  maxExpandedLength: number,
): SafeXmlParser {
  if (
    maxTotalExpansions === SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions &&
    maxExpandedLength === SAFE_DOCX_XML_ENTITY_LIMITS.maxExpandedLength
  ) {
    if (preserveOrder) {
      defaultOrderedDocxParser ??= buildSafeDocxXmlParser(
        true,
        maxTotalExpansions,
        maxExpandedLength,
      );
      return defaultOrderedDocxParser;
    }
    defaultUnorderedDocxParser ??= buildSafeDocxXmlParser(
      false,
      maxTotalExpansions,
      maxExpandedLength,
    );
    return defaultUnorderedDocxParser;
  }

  if (!Number.isFinite(maxTotalExpansions) || !Number.isFinite(maxExpandedLength)) {
    return buildSafeDocxXmlParser(preserveOrder, maxTotalExpansions, maxExpandedLength);
  }

  const cacheKey = `${preserveOrder ? '1' : '0'}:${maxTotalExpansions}:${maxExpandedLength}`;
  const cached = customDocxXmlParserCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const parser = buildSafeDocxXmlParser(preserveOrder, maxTotalExpansions, maxExpandedLength);
  if (customDocxXmlParserCache.size < MAX_CACHED_CUSTOM_DOCX_PARSERS) {
    customDocxXmlParserCache.set(cacheKey, parser);
  }
  return parser;
}

/**
 * Enforces the unified XML security gate (encoding normalization, DTD/ENTITY
 * blocking, and nesting depth cap) before parsing DOCX XML with bounded
 * predefined/numeric entity decoding (`htmlEntities: false`).
 */
export function parseSafeDocxXml<T = unknown>(
  xmlInput: string | Buffer | Uint8Array,
  entryPath: string,
  options: SafeDocxXmlParserOptions = {},
): T {
  const preserveOrder = options.preserveOrder ?? true;
  const maxTotalExpansions =
    options.maxTotalExpansions ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions;
  const maxExpandedLength =
    options.maxExpandedLength ?? SAFE_DOCX_XML_ENTITY_LIMITS.maxExpandedLength;
  const maxDepth = options.maxDepth ?? options.maxNestingDepth ?? DEFAULT_MAX_XML_DEPTH;

  const parser = getSafeDocxXmlParser(preserveOrder, maxTotalExpansions, maxExpandedLength);
  return parser.parse<T>(xmlInput, entryPath, { maxDepth });
}
