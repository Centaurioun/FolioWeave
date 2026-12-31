import crypto from 'node:crypto';
import { createSafeXmlParser, type ValidatedXmlDocument } from './xml-security-gate.ts';
import {
  type IdmlInspectionReport,
  IdmlInspectionReportSchema,
  SCHEMA_VERSION,
} from '../../contracts/src/index.ts';
import {
  buildArchiveSessionCacheKey,
  buildValidatedArchiveSession,
  getActiveArchiveSessionScopeCache,
  MAX_SCOPED_ARCHIVE_SESSIONS,
  projectCachedSessionForOptions,
  resolveIdmlZipLimits,
  type IdmlParseOptions,
  type ValidatedArchiveSession,
} from './r08/session-cache.ts';
import {
  discoverIdmlArchive,
  parseDesignMapAndLayers,
  parseIdmlResources,
} from './r08/archive-discovery.ts';
import { resolveSpreadsAndFrames } from './r08/spread-frame-resolution.ts';
import {
  classifyIdmlStories,
  validateStoryThreadingAndFinalizeSafety,
} from './r08/story-classification.ts';
import { createFindingRecorder } from './r08/shared.ts';

export * from './geometry.ts';
export * from './geometry/comparison.ts';
export {
  inspectRawZipCentralDirectory,
  isUnsafeArchivePath,
  loadAndValidateZipArchive,
  openValidatedZipArchive,
  parseZipCentralDirectory,
  readValidatedZipArchive,
  zipArchiveReaderHooks,
  type ParsedCentralDirectoryEntry,
  type ParsedZipDirectory,
  type ValidatedZipArchive,
  type ValidatedZipEntry,
  type ZipReadOptions,
  type ZipSecurityLimits,
} from './zip-reader.ts';
export {
  assertXmlSafeNoEntities,
  assertXmlTraversalDepth,
  createSafeXmlParser,
  DEFAULT_MAX_XML_DEPTH,
  MAX_SUPPORTED_XML_DEPTH,
  decodeAndValidateXmlBuffer,
  decodeAndValidateXmlDocument,
  detectAndDecodeXmlBuffer,
  getXmlSecurityGateMetrics,
  isValidatedXmlDocument,
  isXmlOrRelsPath,
  parseSafeXml,
  resetXmlSecurityGateMetrics,
  resolveXmlDepthLimit,
  scanArchiveXmlDocuments,
  scanArchiveXmlEntries,
  validateXmlSecurity,
  type DecodedXmlBuffer,
  type SafeXmlEntityDecodingConfig,
  type SafeXmlInput,
  type SafeXmlParser,
  type SafeXmlParserConfig,
  type SupportedXmlEncoding,
  type ValidatedXmlDocument,
  type XmlSecurityGateMetrics,
  type XmlSecurityValidationOptions,
} from './xml-security-gate.ts';
export {
  resolveCanonicalSpreadEntries,
  type CanonicalSpreadEntry,
  type CanonicalSpreadResolution,
} from './spread-order.ts';
export type { IdmlParseOptions, ValidatedArchiveSession } from './r08/session-cache.ts';
export { withIdmlArchiveSessionScope } from './r08/session-cache.ts';
export { buildIdmlSpreadPreview } from './structural-preview.ts';
export type { IdmlStructuralPreviewItem, IdmlStructuralSpreadPreview } from './structural-preview.ts';
export { STORY_METADATA_LOCAL_TAGS } from './composer/index.ts';

function computeDocumentFingerprint(
  sha256: string,
  stories: IdmlInspectionReport['stories'],
  textFrames: IdmlInspectionReport['textFrames']
): string {
  const fingerprintPayload = JSON.stringify({
    sha256,
    activeStoryIds: stories
      .filter((s) => s.isActive)
      .map((s) => s.storyId)
      .sort(),
    frameBindings: textFrames
      .map((tf) => `${tf.frameId}->${tf.parentStoryId ?? 'none'}`)
      .sort(),
  });
  return `idml-fp-${crypto
    .createHash('sha256')
    .update(fingerprintPayload)
    .digest('hex')
    .slice(0, 16)}`;
}

function buildInspectionReport(params: {
  options: IdmlParseOptions;
  sha256: string;
  totalUncompressedBytes: number;
  idmlVersion: string | null;
  zipManifest: IdmlInspectionReport['zipManifest'];
  spreads: IdmlInspectionReport['spreads'];
  stories: IdmlInspectionReport['stories'];
  textFrames: IdmlInspectionReport['textFrames'];
  imageFrames: IdmlInspectionReport['imageFrames'];
  nestedGroupFramesCount: number;
  styles: IdmlInspectionReport['styles'];
  swatches: string[];
  fonts: string[];
  findings: IdmlInspectionReport['findings'];
}): IdmlInspectionReport {
  const {
    options,
    sha256,
    totalUncompressedBytes,
    idmlVersion,
    zipManifest,
    spreads,
    stories,
    textFrames,
    imageFrames,
    nestedGroupFramesCount,
    styles,
    swatches,
    fonts,
    findings,
  } = params;

  const activeStoriesCount = stories.filter((s) => s.isActive).length;
  const masterOnlyStoriesCount = stories.filter((s) => s.storyContext === 'master-spread-only').length;
  const orphanStoriesCount = stories.filter((s) => s.storyContext === 'orphan').length;
  const hasErrors = findings.some((f) => f.severity === 'error');
  const docSpreadsCount = spreads.filter((s) => s.spreadType === 'document-spread').length;
  const masterSpreadsCount = spreads.filter((s) => s.spreadType === 'master-spread').length;
  const totalPages = spreads
    .filter((s) => s.spreadType === 'document-spread')
    .reduce((acc, s) => acc + s.pageCount, 0);

  return {
    schemaVersion: SCHEMA_VERSION,
    fileId: options.fileId,
    fileName: options.fileName,
    sha256,
    documentFingerprint: computeDocumentFingerprint(sha256, stories, textFrames),
    inspectedAt: new Date().toISOString(),
    idmlVersion,
    status: hasErrors ? 'partially-parsed' : 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: zipManifest.length,
      totalUncompressedBytes,
      spreads: docSpreadsCount,
      masterSpreads: masterSpreadsCount,
      pages: totalPages,
      storiesTotal: stories.length,
      storiesActive: activeStoriesCount,
      storiesOrphan: orphanStoriesCount,
      storiesMasterOnly: masterOnlyStoriesCount,
      textFrames: textFrames.length,
      imageFrames: imageFrames.length,
      nestedGroupFrames: nestedGroupFramesCount,
      paragraphStyles: styles.filter((s) => s.kind === 'paragraph').length,
      characterStyles: styles.filter((s) => s.kind === 'character').length,
      objectStyles: styles.filter((s) => s.kind === 'object').length,
      swatches: swatches.length,
    },
    zipManifest,
    spreads,
    stories,
    textFrames,
    imageFrames,
    styles,
    swatches,
    fonts,
    findings,
    isSampleData: Boolean(options.isSampleData),
  };
}

function parseIdmlArchiveStructure(
  zipManifest: IdmlInspectionReport['zipManifest'],
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>
) {
  const xmlParser = createSafeXmlParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    trimValues: false,
  });

  const { findings, addFinding } = createFindingRecorder();
  const {
    idmlVersion,
    layerVisibility,
    declaredSpreadRefs,
    declaredMasterRefs,
    declaredSpreadOrder,
    declaredMasterOrder,
  } = parseDesignMapAndLayers(validatedXmlDocs, xmlParser, addFinding);

  const spreadResolution = resolveSpreadsAndFrames({
    zipManifest,
    declaredSpreadRefs,
    declaredMasterRefs,
    rawFiles: validatedXmlDocs,
    xmlParser,
    layerVisibility,
    declaredSpreadOrder,
    declaredMasterOrder,
    addFinding,
  });

  const { stories, storyMap } = classifyIdmlStories({
    zipManifest,
    rawFiles: validatedXmlDocs,
    storyReferences: spreadResolution.storyReferences,
    addFinding,
  });

  validateStoryThreadingAndFinalizeSafety({
    stories,
    storyMap,
    textFrames: spreadResolution.textFrames,
    findings,
    addFinding,
  });

  const { styles, swatches, fonts } = parseIdmlResources(validatedXmlDocs, xmlParser);

  return {
    idmlVersion,
    spreads: spreadResolution.spreads,
    textFrames: spreadResolution.textFrames,
    imageFrames: spreadResolution.imageFrames,
    spreadPageTransforms: spreadResolution.spreadPageTransforms,
    duplicateSpreadPageIds: spreadResolution.duplicateSpreadPageIds,
    nestedGroupFramesCount: spreadResolution.nestedGroupFramesCount,
    stories,
    styles,
    swatches,
    fonts,
    findings,
  };
}

function lookupScopedArchiveSession(
  scopeCache: Map<string, ValidatedArchiveSession> | undefined,
  cacheKey: string | null
): ValidatedArchiveSession | undefined {
  if (!scopeCache || !cacheKey) {
    return undefined;
  }
  return scopeCache.get(cacheKey);
}

function cacheScopedArchiveSession(
  scopeCache: Map<string, ValidatedArchiveSession> | undefined,
  cacheKey: string | null,
  session: ValidatedArchiveSession
): boolean {
  if (!scopeCache || !cacheKey) {
    return false;
  }
  if (scopeCache.size >= MAX_SCOPED_ARCHIVE_SESSIONS) {
    return false;
  }
  scopeCache.set(cacheKey, session);
  return true;
}

export async function inspectIdmlArchiveSession(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<ValidatedArchiveSession> {
  const limits = resolveIdmlZipLimits(options);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  const scopeCache = getActiveArchiveSessionScopeCache();
  const cacheKey = scopeCache ? buildArchiveSessionCacheKey(sha256, limits) : null;
  const cached = lookupScopedArchiveSession(scopeCache, cacheKey);
  if (cached) {
    return projectCachedSessionForOptions(cached, options);
  }

  const { entries, totalUncompressedBytes, zipManifest, validatedXmlDocs } =
    await discoverIdmlArchive(buffer, limits);
  const parsed = parseIdmlArchiveStructure(zipManifest, validatedXmlDocs);

  const report = buildInspectionReport({
    options,
    sha256,
    totalUncompressedBytes,
    idmlVersion: parsed.idmlVersion,
    zipManifest,
    spreads: parsed.spreads,
    stories: parsed.stories,
    textFrames: parsed.textFrames,
    imageFrames: parsed.imageFrames,
    nestedGroupFramesCount: parsed.nestedGroupFramesCount,
    styles: parsed.styles,
    swatches: parsed.swatches,
    fonts: parsed.fonts,
    findings: parsed.findings,
  });

  const validatedReport = IdmlInspectionReportSchema.parse(report);

  const session = buildValidatedArchiveSession({
    sha256,
    totalUncompressedBytes,
    entries,
    validatedReport,
    spreadPageTransforms: parsed.spreadPageTransforms,
    duplicateSpreadPageIds: parsed.duplicateSpreadPageIds,
  });

  if (cacheScopedArchiveSession(scopeCache, cacheKey, session)) {
    return projectCachedSessionForOptions(session, options);
  }

  return session;
}

export async function inspectIdmlBuffer(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<IdmlInspectionReport> {
  const session = await inspectIdmlArchiveSession(buffer, options);
  return session.report;
}
