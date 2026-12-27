const PREDEFINED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const XML_ENTITY_PATTERN = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

function isValidXml10CodePoint(codePoint: number): boolean {
  if (!Number.isSafeInteger(codePoint)) return false;
  return (
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

/**
 * Decodes the five predefined XML 1.0 entities (`&amp;`, `&lt;`, `&gt;`,
 * `&quot;`, `&apos;`) and valid XML 1.0 numeric character references
 * (`&#...;`, `&#x...;`) in a single pass while keeping parser entity expansion
 * disabled (`processEntities: false`).
 *
 * Invalid XML 1.0 code points (NUL, disallowed C0 controls, UTF-16 surrogates,
 * U+FFFE/U+FFFF, out-of-range or overflowing values) and malformed/undeclared
 * entity syntax are preserved literally without throwing or silent loss.
 */
export function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(XML_ENTITY_PATTERN, (match, entity: string) => {
    const predefined = PREDEFINED_XML_ENTITIES[entity];
    if (predefined !== undefined) return predefined;

    if (entity.startsWith('#x')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return isValidXml10CodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }

    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return isValidXml10CodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }

    return match;
  });
}

export function decodeXmlPropertyText(prop: unknown, allowNumber = false): string | null {
  const raw =
    typeof prop === 'string' || (allowNumber && typeof prop === 'number')
      ? String(prop)
      : prop && typeof prop === 'object' && '#text' in prop && (prop as Record<string, unknown>)['#text']
      ? String((prop as Record<string, unknown>)['#text'])
      : null;
  return raw !== null ? decodeXmlEntities(raw) : null;
}

