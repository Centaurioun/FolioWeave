import { XMLParser, type EntityDecoderOptions } from 'fast-xml-parser';
import { assertXmlSafeNoEntities } from '../../idml-core/src/index.ts';

export const SAFE_DOCX_XML_ENTITY_LIMITS = {
  maxTotalExpansions: 10_000,
  maxExpandedLength: 100_000,
} as const;

export interface SafeDocxXmlParserOptions {
  preserveOrder?: boolean;
  maxTotalExpansions?: number;
  maxExpandedLength?: number;
}

const PREDEFINED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const XML_ENTITY_PATTERN = /&(?:(amp|lt|gt|quot|apos)|#([0-9]{1,7})|#x([0-9a-fA-F]{1,6}));/g;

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

/**
 * Single-pass XML 1.0 entity decoder limited to the 5 predefined XML entities
 * and valid decimal/hex numeric character references, bounded by expansion count
 * and expanded character length. HTML named entities and external/DTD entities
 * are never registered or decoded.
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
        (match, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
          let replacement: string | null = null;
          if (named !== undefined) {
            replacement = PREDEFINED_XML_ENTITIES[named] ?? null;
          } else if (dec !== undefined) {
            const codePoint = Number.parseInt(dec, 10);
            if (isLegalXml10CodePoint(codePoint)) {
              replacement = String.fromCodePoint(codePoint);
            }
          } else if (hex !== undefined) {
            const codePoint = Number.parseInt(hex, 16);
            if (isLegalXml10CodePoint(codePoint)) {
              replacement = String.fromCodePoint(codePoint);
            }
          }

          if (replacement === null) {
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

/**
 * Enforces `assertXmlSafeNoEntities` before parsing DOCX XML with bounded
 * `fast-xml-parser` entity decoding (`htmlEntities: false`).
 */
export function parseSafeDocxXml<T = unknown>(
  xmlText: string,
  entryPath: string,
  options: SafeDocxXmlParserOptions = {},
): T {
  assertXmlSafeNoEntities(xmlText, entryPath);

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
