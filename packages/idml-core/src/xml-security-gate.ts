import { XMLParser, XMLValidator, type EntityDecoderOptions, type X2jOptions } from 'fast-xml-parser';
import {
  decodeRawXmlBuffer,
  validateDeclaredXmlEncoding,
  validateXml10CharactersAndNul,
  type DecodedXmlBuffer,
  type SupportedXmlEncoding,
} from './xml-encoding-gate.ts';

export type { DecodedXmlBuffer, SupportedXmlEncoding };

export const DEFAULT_MAX_XML_DEPTH = 128;
export const MAX_SUPPORTED_XML_DEPTH = 512;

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

export interface XmlSecurityValidationOptions {
  maxDepth?: number;
}

function isValidXmlDepthInteger(resolved: unknown): resolved is number {
  return typeof resolved === 'number' && Number.isSafeInteger(resolved) && resolved >= 1 && resolved <= MAX_SUPPORTED_XML_DEPTH;
}

export function resolveXmlDepthLimit(maxDepth: unknown, entryPath: string): number {
  const resolved = maxDepth === undefined ? DEFAULT_MAX_XML_DEPTH : maxDepth;
  if (!isValidXmlDepthInteger(resolved)) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH_LIMIT_CONFIG: "${entryPath}" maxDepth 1 ile ${MAX_SUPPORTED_XML_DEPTH} arasında güvenli bir tam sayı olmalıdır.`,
    );
  }
  return resolved;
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
const statelessParserCache = new Map<string, XMLParser>();
const entityDecoderParserCache = new WeakMap<EntityDecoderOptions, Map<string, XMLParser>>();

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiWordChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x2d;
}

function isTagNameStartChar(code: number): boolean {
  return isAsciiLetter(code) || code === 0x5f || code === 0x3a || code >= 0x80;
}

export function detectAndDecodeXmlBuffer(
  input: Buffer | Uint8Array,
  entryPath: string,
): DecodedXmlBuffer {
  gateMetrics.decodeCount += 1;
  const { text, encoding, hasBom } = decodeRawXmlBuffer(input, entryPath);
  validateXml10CharactersAndNul(text, entryPath, () => {
    gateMetrics.charScanCount += 1;
  });
  validateDeclaredXmlEncoding({ text, detectedEncoding: encoding, entryPath, hasBom });
  return { text, encoding };
}

function assertNoForbiddenDtdKeyword(xmlText: string, lt: number, entryPath: string): void {
  const len = xmlText.length;
  let kwStart = lt + 2;
  while (kwStart < len && isAsciiWhitespace(xmlText.charCodeAt(kwStart))) kwStart += 1;
  let kwEnd = kwStart;
  while (kwEnd < len && isAsciiLetter(xmlText.charCodeAt(kwEnd))) kwEnd += 1;
  if (kwEnd <= kwStart) return;

  const keyword = xmlText.slice(kwStart, kwEnd).toUpperCase();
  const boundaryOk = kwEnd >= len || !isAsciiWordChar(xmlText.charCodeAt(kwEnd));
  if (boundaryOk && FORBIDDEN_DTD_KEYWORDS.has(keyword)) {
    throw new Error(
      `GUVENLIK_IHLALI_XXE: "${entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi.`,
    );
  }
}

function findDelimitedEnd(
  xmlText: string,
  startIndex: number,
  delimiter: string,
  errorPrefix: string,
  entryPath: string,
): number {
  const end = xmlText.indexOf(delimiter, startIndex);
  if (end === -1) {
    throw new Error(`${errorPrefix}: "${entryPath}" içinde kapatılmamış bölüm tespit edildi.`);
  }
  return end + delimiter.length;
}

function scanBangConstruct(xmlText: string, lt: number, entryPath: string): number {
  if (xmlText.startsWith('<!--', lt)) {
    return findDelimitedEnd(xmlText, lt + 4, '-->', 'GUVENLIK_IHLALI_XML_SYNTAX', entryPath);
  }
  if (xmlText.startsWith('<![CDATA[', lt)) {
    return findDelimitedEnd(xmlText, lt + 9, ']]>', 'GUVENLIK_IHLALI_XML_SYNTAX', entryPath);
  }
  assertNoForbiddenDtdKeyword(xmlText, lt, entryPath);
  throw new Error(
    `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde desteklenmeyen veya geçersiz XML bildirimi tespit edildi.`,
  );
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
    } else if (ch === 0x22 || ch === 0x27) {
      quote = ch;
      lastNonWsOutsideQuote = ch;
    } else if (ch === 0x3e) {
      return { nextIndex: j + 1, isSelfClosing: lastNonWsOutsideQuote === 0x2f };
    } else if (!isAsciiWhitespace(ch)) {
      lastNonWsOutsideQuote = ch;
    }
    j += 1;
  }
  return null;
}

function stepClosingOrPiTag(
  xmlText: string,
  lt: number,
  nextCode: number,
  depth: number,
  entryPath: string,
): { nextIndex: number; nextDepth: number } | null {
  if (nextCode === 0x3f) {
    const end = xmlText.indexOf('?>', lt + 2);
    if (end === -1) {
      throw new Error(`GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış XML işleme yönergesi tespit edildi.`);
    }
    return { nextIndex: end + 2, nextDepth: depth };
  }
  const end = xmlText.indexOf('>', lt + 2);
  return end === -1 ? null : { nextIndex: end + 1, nextDepth: depth > 0 ? depth - 1 : 0 };
}

function stepTagDepthScan(params: {
  xmlText: string;
  lt: number;
  depth: number;
  maxDepth: number;
  entryPath: string;
}): { nextIndex: number; nextDepth: number } | null {
  const { xmlText, lt, depth, maxDepth, entryPath } = params;
  const nextCode = xmlText.charCodeAt(lt + 1);

  if (nextCode === 0x21) {
    const nextIndex = scanBangConstruct(xmlText, lt, entryPath);
    return { nextIndex, nextDepth: depth };
  }
  if (nextCode === 0x3f || nextCode === 0x2f) {
    return stepClosingOrPiTag(xmlText, lt, nextCode, depth, entryPath);
  }
  if (!isTagNameStartChar(nextCode)) return { nextIndex: lt + 1, nextDepth: depth };

  const tagScan = scanOpeningOrSelfClosingTag(xmlText, lt, nextCode);
  if (!tagScan) return null;
  const effectiveDepth = depth + 1;
  if (effectiveDepth > maxDepth) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${maxDepth}).`,
    );
  }
  return { nextIndex: tagScan.nextIndex, nextDepth: tagScan.isSelfClosing ? depth : effectiveDepth };
}

function validateWellFormedXml(xmlText: string, entryPath: string): void {
  let validationResult = XMLValidator.validate(xmlText, { allowBooleanAttributes: false });
  if (
    validationResult !== true &&
    validationResult.err?.code === 'InvalidChar' &&
    validationResult.err.msg === "char '&' is not expected."
  ) {
    validationResult = XMLValidator.validate(xmlText.replaceAll('&', '&amp;'), {
      allowBooleanAttributes: false,
    });
  }
  if (validationResult !== true) {
    const detail = validationResult.err
      ? `${validationResult.err.code} (line ${validationResult.err.line}, col ${validationResult.err.col}): ${validationResult.err.msg}`
      : 'malformed XML syntax';
    throw new Error(
      `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" geçersiz (malformed) XML yapısı içeriyor: ${detail}`,
    );
  }
}

function validateXmlStructureAndDepth(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): number {
  gateMetrics.structureScanCount += 1;
  const maxDepth = resolveXmlDepthLimit(options.maxDepth, entryPath);
  const len = xmlText.length;
  let depth = 0;
  let i = 0;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1) break;
    if (lt + 1 >= len) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde kapatılmamış (malformed) XML etiketi tespit edildi.`,
      );
    }
    const step = stepTagDepthScan({ xmlText, lt, depth, maxDepth, entryPath });
    if (!step) {
      throw new Error(
        `GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" içinde bozuk (malformed) veya kapatılmamış XML etiketi tespit edildi.`,
      );
    }
    depth = step.nextDepth;
    i = step.nextIndex;
  }

  validateWellFormedXml(xmlText, entryPath);
  return maxDepth;
}

export function validateXmlSecurity(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): void {
  validateXml10CharactersAndNul(xmlText, entryPath, () => {
    gateMetrics.charScanCount += 1;
  });
  validateDeclaredXmlEncoding({ text: xmlText, detectedEncoding: null, entryPath, hasBom: false });
  validateXmlStructureAndDepth(xmlText, entryPath, options);
}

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

export function decodeAndValidateXmlBuffer(
  input: Buffer | Uint8Array,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): string {
  return decodeAndValidateXmlDocument(input, entryPath, options).text;
}

export function assertXmlSafeNoEntities(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): void {
  validateXmlSecurity(xmlText, entryPath, options);
}

export function isXmlOrRelsPath(entryPath: string): boolean {
  const lower = entryPath.toLowerCase();
  return lower.endsWith('.xml') || lower.endsWith('.rels');
}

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

function buildCanonicalParserKey(
  config: SafeXmlParserConfig,
  entityDecoding: SafeXmlEntityDecodingConfig | false,
): string {
  return JSON.stringify([
    config.ignoreAttributes ?? false,
    config.attributeNamePrefix ?? '@_',
    config.textNodeName ?? null,
    config.preserveOrder ?? null,
    config.trimValues ?? null,
    config.parseTagValue ?? null,
    config.cdataPropName ?? null,
    config.commentPropName ?? null,
    config.ignorePiTags ?? null,
    entityDecoding ? [entityDecoding.maxTotalExpansions, entityDecoding.maxExpandedLength] : false,
  ]);
}

function buildFastXmlParserOptions(
  config: SafeXmlParserConfig,
  entityDecoding: SafeXmlEntityDecodingConfig | false,
): X2jOptions {
  return {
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
      : { processEntities: false }),
  };
}

function lookupCachedXmlParser(
  cacheKey: string,
  entityDecoding: SafeXmlEntityDecodingConfig | false,
): XMLParser | undefined {
  if (!entityDecoding) return statelessParserCache.get(cacheKey);
  return entityDecoderParserCache.get(entityDecoding.entityDecoder)?.get(cacheKey);
}

function storeCachedXmlParser(
  cacheKey: string,
  entityDecoding: SafeXmlEntityDecodingConfig | false,
  parser: XMLParser,
): void {
  if (!entityDecoding) {
    statelessParserCache.set(cacheKey, parser);
    return;
  }
  let perDecoder = entityDecoderParserCache.get(entityDecoding.entityDecoder);
  if (!perDecoder) {
    perDecoder = new Map();
    entityDecoderParserCache.set(entityDecoding.entityDecoder, perDecoder);
  }
  perDecoder.set(cacheKey, parser);
}

function getOrCreateCachedXmlParser(
  config: SafeXmlParserConfig,
  entityDecoding: SafeXmlEntityDecodingConfig | false,
): XMLParser {
  const cacheKey = buildCanonicalParserKey(config, entityDecoding);
  const cached = lookupCachedXmlParser(cacheKey, entityDecoding);
  if (cached) return cached;

  gateMetrics.parserInstantiationCount += 1;
  const parser = new XMLParser(buildFastXmlParserOptions(config, entityDecoding));
  storeCachedXmlParser(cacheKey, entityDecoding, parser);
  return parser;
}

function isUnbrandedTextCarrier(input: unknown): input is { text: string } {
  return typeof input === 'object' && input !== null && typeof (input as { text?: unknown }).text === 'string';
}

function resolveValidatedXmlText(
  input: unknown,
  entryPath: string,
  effectiveMaxDepth: number,
): string {
  if (isValidatedXmlDocument(input)) {
    if (input.validatedMaxDepth > effectiveMaxDepth) {
      validateXmlStructureAndDepth(input.text, entryPath, { maxDepth: effectiveMaxDepth });
    }
    return input.text;
  }
  if (typeof input === 'string') {
    validateXmlSecurity(input, entryPath, { maxDepth: effectiveMaxDepth });
    return input;
  }
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return decodeAndValidateXmlDocument(input, entryPath, { maxDepth: effectiveMaxDepth }).text;
  }
  if (isUnbrandedTextCarrier(input)) {
    validateXmlSecurity(input.text, entryPath, { maxDepth: effectiveMaxDepth });
    return input.text;
  }
  throw new Error(`GUVENLIK_IHLALI_XML_INPUT: "${entryPath}" geçersiz XML girdi türü aldı.`);
}

export function createSafeXmlParser(config: SafeXmlParserConfig = {}): SafeXmlParser {
  const defaultMaxDepth = Object.prototype.hasOwnProperty.call(config, 'maxDepth') ? config.maxDepth : undefined;
  const entityDecoding = config.entityDecoding ?? false;
  const parser = getOrCreateCachedXmlParser(config, entityDecoding);

  return {
    parse<T = unknown>(
      input: SafeXmlInput,
      entryPath: string,
      overrides?: XmlSecurityValidationOptions,
    ): T {
      const requestedMaxDepth =
        overrides && Object.prototype.hasOwnProperty.call(overrides, 'maxDepth') ? overrides.maxDepth : defaultMaxDepth;
      const effectiveMaxDepth = resolveXmlDepthLimit(requestedMaxDepth, entryPath);
      const xmlText = resolveValidatedXmlText(input, entryPath, effectiveMaxDepth);

      if (entityDecoding && typeof entityDecoding.entityDecoder.reset === 'function') {
        entityDecoding.entityDecoder.reset();
      }
      return parser.parse(xmlText) as T;
    },
  };
}

/**
 * Decodes an XML buffer synchronously (UTF-8, UTF-16LE, UTF-16BE) via the unified XML security gate.
 */
export function decodeXmlBuffer(buffer: Buffer, entryPath: string): string {
  return detectAndDecodeXmlBuffer(buffer, entryPath).text;
}

export function parseSafeXml<T = unknown>(
  input: SafeXmlInput,
  entryPath: string,
  config: SafeXmlParserConfig = {},
): T {
  return createSafeXmlParser(config).parse<T>(input, entryPath);
}
