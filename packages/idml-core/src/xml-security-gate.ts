import { XMLParser, type EntityDecoderOptions, type X2jOptions } from 'fast-xml-parser';
import {
  decodeRawXmlBuffer,
  validateDeclaredXmlEncoding,
  validateXml10CharactersAndNul,
  type DecodedXmlBuffer,
  type SupportedXmlEncoding,
} from './xml-encoding-gate.ts';
import { tokenizeAndValidateXmlStructure } from './xml-tokenizer.ts';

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

const statelessParserCache = new Map<string, XMLParser>();
const entityDecoderParserCache = new WeakMap<EntityDecoderOptions, Map<string, XMLParser>>();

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

function validateXmlStructureAndDepth(
  xmlText: string,
  entryPath: string,
  options: XmlSecurityValidationOptions = {},
): number {
  gateMetrics.structureScanCount += 1;
  const maxDepth = resolveXmlDepthLimit(options.maxDepth, entryPath);
  tokenizeAndValidateXmlStructure(xmlText, { entryPath, maxDepth });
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
