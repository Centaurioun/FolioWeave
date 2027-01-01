import { XMLParser, type EntityDecoderOptions, type X2jOptions } from 'fast-xml-parser';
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

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isTagNameStartChar(code: number): boolean {
  return isAsciiLetter(code) || code === 0x5f || code === 0x3a || code >= 0x80;
}

function isTagNameChar(code: number): boolean {
  if (isTagNameStartChar(code) || isAsciiDigit(code)) return true;
  return code === 0x2d || code === 0x2e;
}

function isTagNameDelimiter(code: number): boolean {
  if (code === 0x3e || code === 0x2f) return true;
  return isAsciiWhitespace(code);
}

function isQuoteChar(code: number): boolean {
  return code === 0x22 || code === 0x27;
}

function throwXmlSyntaxError(entryPath: string, reason: string): never {
  throw new Error(`GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" malformed XML — ${reason}`);
}

function scanTagNameEnd(xmlText: string, startIndex: number): number {
  const len = xmlText.length;
  let j = startIndex;
  while (j < len && isTagNameChar(xmlText.charCodeAt(j))) j += 1;
  return j;
}

function skipAsciiWhitespace(xmlText: string, startIndex: number): number {
  const len = xmlText.length;
  let j = startIndex;
  while (j < len && isAsciiWhitespace(xmlText.charCodeAt(j))) j += 1;
  return j;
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
  throwXmlSyntaxError(entryPath, 'desteklenmeyen veya geçersiz XML bildirimi tespit edildi.');
}

function parseOpeningTagName(
  xmlText: string,
  lt: number,
  entryPath: string,
): { tagName: string; nameEnd: number } {
  const nameEnd = scanTagNameEnd(xmlText, lt + 1);
  if (nameEnd >= xmlText.length || !isTagNameDelimiter(xmlText.charCodeAt(nameEnd))) {
    throwXmlSyntaxError(entryPath, 'geçersiz veya kapatılmamış XML başlangıç etiketi tespit edildi.');
  }
  return { tagName: xmlText.slice(lt + 1, nameEnd), nameEnd };
}

function findClosingQuote(
  xmlText: string,
  startIndex: number,
  quoteCode: number,
  entryPath: string,
): number {
  const len = xmlText.length;
  for (let j = startIndex; j < len; j += 1) {
    const ch = xmlText.charCodeAt(j);
    if (ch === 0x3c) {
      throwXmlSyntaxError(entryPath, 'XML öznitelik değeri içinde beklenmeyen "<" karakteri tespit edildi.');
    }
    if (ch === quoteCode) return j + 1;
  }
  throwXmlSyntaxError(entryPath, 'kapatılmamış XML öznitelik tırnağı tespit edildi.');
}

function scanOpeningOrSelfClosingTag(
  xmlText: string,
  lt: number,
  entryPath: string,
): { nextIndex: number; isSelfClosing: boolean; tagName: string } {
  const len = xmlText.length;
  const { tagName, nameEnd } = parseOpeningTagName(xmlText, lt, entryPath);
  let j = nameEnd;
  let lastNonWs = 0;

  while (j < len) {
    const ch = xmlText.charCodeAt(j);
    if (ch === 0x3c) {
      throwXmlSyntaxError(entryPath, 'XML etiketi içinde beklenmeyen "<" karakteri tespit edildi.');
    }
    if (isQuoteChar(ch)) {
      lastNonWs = ch;
      j = findClosingQuote(xmlText, j + 1, ch, entryPath);
      continue;
    }
    if (ch === 0x3e) {
      return { nextIndex: j + 1, isSelfClosing: lastNonWs === 0x2f, tagName };
    }
    if (!isAsciiWhitespace(ch)) lastNonWs = ch;
    j += 1;
  }
  throwXmlSyntaxError(entryPath, 'kapatılmamış XML başlangıç etiketi tespit edildi.');
}

function scanClosingTag(
  xmlText: string,
  lt: number,
  elementStack: string[],
  entryPath: string,
): number {
  const len = xmlText.length;
  const nameStart = lt + 2;
  if (nameStart >= len || !isTagNameStartChar(xmlText.charCodeAt(nameStart))) {
    throwXmlSyntaxError(entryPath, 'geçersiz veya kapatılmamış XML kapanış etiketi tespit edildi.');
  }
  const nameEnd = scanTagNameEnd(xmlText, nameStart);
  const closeName = xmlText.slice(nameStart, nameEnd);
  const closeEnd = skipAsciiWhitespace(xmlText, nameEnd);
  if (closeEnd >= len || xmlText.charCodeAt(closeEnd) !== 0x3e) {
    throwXmlSyntaxError(entryPath, 'kapatılmamış veya bozuk XML kapanış etiketi tespit edildi.');
  }
  const expectedName = elementStack.pop();
  if (expectedName !== closeName) {
    throwXmlSyntaxError(entryPath, `eşleşmeyen XML kapanış etiketi tespit edildi ("</${closeName}>").`);
  }
  return closeEnd + 1;
}

function stepClosingOrPiTag(
  xmlText: string,
  lt: number,
  elementStack: string[],
  entryPath: string,
): number {
  if (xmlText.charCodeAt(lt + 1) === 0x3f) {
    const end = xmlText.indexOf('?>', lt + 2);
    if (end === -1) {
      throwXmlSyntaxError(entryPath, 'kapatılmamış XML işleme yönergesi tespit edildi.');
    }
    return end + 2;
  }
  return scanClosingTag(xmlText, lt, elementStack, entryPath);
}

function stepTagDepthScan(params: {
  xmlText: string;
  lt: number;
  elementStack: string[];
  maxDepth: number;
  entryPath: string;
}): number {
  const { xmlText, lt, elementStack, maxDepth, entryPath } = params;
  const nextCode = xmlText.charCodeAt(lt + 1);

  if (nextCode === 0x21) return scanBangConstruct(xmlText, lt, entryPath);
  if (nextCode === 0x3f || nextCode === 0x2f) {
    return stepClosingOrPiTag(xmlText, lt, elementStack, entryPath);
  }
  if (!isTagNameStartChar(nextCode)) {
    throwXmlSyntaxError(entryPath, 'beklenmeyen "<" veya geçersiz XML etiketi başlangıcı tespit edildi.');
  }

  const tagScan = scanOpeningOrSelfClosingTag(xmlText, lt, entryPath);
  const effectiveDepth = elementStack.length + 1;
  if (effectiveDepth > maxDepth) {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${maxDepth}).`,
    );
  }
  if (!tagScan.isSelfClosing) elementStack.push(tagScan.tagName);
  return tagScan.nextIndex;
}

function validateXmlStructureAndDepth(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): number {
  gateMetrics.structureScanCount += 1;
  const maxDepth = resolveXmlDepthLimit(options.maxDepth, entryPath);
  const len = xmlText.length;
  const elementStack: string[] = [];
  let i = 0;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1) break;
    if (lt + 1 >= len) {
      throwXmlSyntaxError(entryPath, 'dosya sonunda kapatılmamış "<" karakteri tespit edildi.');
    }
    i = stepTagDepthScan({ xmlText, lt, elementStack, maxDepth, entryPath });
  }
  if (elementStack.length > 0) {
    const unclosedTag = elementStack[elementStack.length - 1];
    throwXmlSyntaxError(entryPath, `kapatılmamış XML öğesi tespit edildi ("<${unclosedTag}>").`);
  }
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
