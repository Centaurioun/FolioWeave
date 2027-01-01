import crypto from 'node:crypto';
import { createSafeXmlParser } from './xml-security-gate.ts';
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
  parseDocumentMargins,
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
export { UNSUPPORTED_STORY_LOCAL_TAGS } from './story-ast.ts';
export { decodeXmlEntities } from './xml-entities.ts';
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
  decodeXmlBuffer,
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
export { buildIdmlSpreadPreview, computeSpreadCoordinateEnvelope } from './structural-preview.ts';
export type {
  IdmlCoordinateBounds,
  IdmlSpreadCoordinateEnvelope,
  IdmlStructuralPreviewItem,
  IdmlStructuralSpreadPreview,
  SpreadCoordinateEnvelopeInput,
} from './structural-preview.ts';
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

const IDML_XML_PARSER_OPTIONS = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  trimValues: false,
} as const;

async function buildUncachedIdmlArchiveSession(
  buffer: Buffer,
  options: IdmlParseOptions,
  sha256: string,
  limits: ReturnType<typeof resolveIdmlZipLimits>
): Promise<ValidatedArchiveSession> {
  const archive = await discoverIdmlArchive(buffer, limits);
  const xmlParser = createSafeXmlParser(IDML_XML_PARSER_OPTIONS);
  const { findings, addFinding } = createFindingRecorder();
  const designMap = parseDesignMapAndLayers(archive.validatedXmlDocs, xmlParser, addFinding);
  const documentMarginsPt = parseDocumentMargins(
    archive.validatedXmlDocs,
    designMap.declaredPreferencesRefs,
    xmlParser
  );
  const resolvedSpreads = resolveSpreadsAndFrames({
    zipManifest: archive.zipManifest,
    declaredSpreadRefs: designMap.declaredSpreadRefs,
    declaredMasterRefs: designMap.declaredMasterRefs,
    rawFiles: archive.validatedXmlDocs,
    xmlParser,
    layerVisibility: designMap.layerVisibility,
    documentMarginsPt,
    addFinding,
  });
  const { stories, storyMap } = classifyIdmlStories({
    zipManifest: archive.zipManifest,
    rawFiles: archive.validatedXmlDocs,
    storyReferences: resolvedSpreads.storyReferences,
    addFinding,
  });
  validateStoryThreadingAndFinalizeSafety({
    stories,
    storyMap,
    textFrames: resolvedSpreads.textFrames,
    findings,
    addFinding,
  });
  const resources = parseIdmlResources(archive.validatedXmlDocs, xmlParser);
  const validatedReport = IdmlInspectionReportSchema.parse(
    buildInspectionReport({
      options,
      sha256,
      totalUncompressedBytes: archive.totalUncompressedBytes,
      idmlVersion: designMap.idmlVersion,
      zipManifest: archive.zipManifest,
      spreads: resolvedSpreads.spreads,
      stories,
      textFrames: resolvedSpreads.textFrames,
      imageFrames: resolvedSpreads.imageFrames,
      nestedGroupFramesCount: resolvedSpreads.nestedGroupFramesCount,
      styles: resources.styles,
      swatches: resources.swatches,
      fonts: resources.fonts,
      findings,
    })
  );
  return buildValidatedArchiveSession({
    sha256,
    totalUncompressedBytes: archive.totalUncompressedBytes,
    entries: archive.entries,
    validatedReport,
    spreadPageTransforms: resolvedSpreads.spreadPageTransforms,
    duplicateSpreadPageIds: resolvedSpreads.duplicateSpreadPageIds,
  });
}

export async function inspectIdmlArchiveSession(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<ValidatedArchiveSession> {
  const limits = resolveIdmlZipLimits(options);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const scopeCache = getActiveArchiveSessionScopeCache();

  if (!scopeCache) {
    return buildUncachedIdmlArchiveSession(buffer, options, sha256, limits);
  }

  const cacheKey = buildArchiveSessionCacheKey(sha256, limits);
  const cached = scopeCache.get(cacheKey);
  if (cached) {
    return projectCachedSessionForOptions(cached, options);
  }

  const session = await buildUncachedIdmlArchiveSession(buffer, options, sha256, limits);
  if (scopeCache.size < MAX_SCOPED_ARCHIVE_SESSIONS) {
    scopeCache.set(cacheKey, session);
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
