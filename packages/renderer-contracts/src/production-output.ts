import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  type IdmlInspectionReport,
  type IssuePlanArticleItem,
  type NormalizedUploadedFileRecord,
  type StructuredArticle,
  StructuredArticleSchema,
  type UploadedFileRecord,
  UploadedFileRecordSchema,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '@folioweave/contracts';
import { buildArticleEditorialLedger } from '@folioweave/docx-core';
import {
  buildOfflineProofBundle,
  evaluatePrintVisualPreflight,
  type HumanEditorialReviewRecord,
  type OfflineProofBundle,
  type PrintVisualPreflightInput,
} from './offline-proof-bundle.ts';

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');
const safeArticleKey = (articleId: string): string => sha256(Buffer.from(articleId, 'utf8')).slice(0, 20);
const ZIP_DATE = new Date('2000-01-01T00:00:00.000Z');

export interface IssueProductionOutputInput {
  projectId: string;
  plan: VersionedIssuePlan;
  layoutFile: UploadedFileRecord;
  layoutBytes: Buffer;
  layoutReport: IdmlInspectionReport;
  articles: StructuredArticle[];
  sourceDocxBytesByFileId?: ReadonlyMap<string, Buffer>;
}

export interface IssueProductionOutputProvenance {
  projectId: string;
  planId: string;
  planVersion: number;
  sourceLayoutFileId: string;
  sourceLayoutSha256: string;
  sourceLayoutBytes: number;
  sourceArticleFileIds: string[];
  sourceArticleSha256: Record<string, string>;
  previewMode: 'approximate-structural-idml';
  nativeLayoutVerified: false;
}

export interface IssueProductionOutput {
  bytes: Buffer;
  fileName: string;
  contentType: 'application/zip';
  sha256: string;
  validationStatus: 'structural';
  warnings: string[];
  provenance: IssueProductionOutputProvenance;
}

interface PlacementRecord {
  articleId: string;
  position: number;
  sectionLabel: string;
  targetIssueFileId: string | null;
  targetStoryId: string | null;
  targetFrameIds: string[];
  bindingStatus: IssuePlanArticleItem['bindingStatus'];
  storyActive: boolean;
  placementStatus: 'confirmed-active-story' | 'needs-review' | 'unassigned';
  notes: string[];
}

type LayoutStory = IdmlInspectionReport['stories'][number];
type LayoutTextFrame = IdmlInspectionReport['textFrames'][number];

function assertProjectScope(input: IssueProductionOutputInput): void {
  if (!input.projectId) {
    throw new Error('Production output project scope mismatch');
  }
  if (input.projectId !== input.plan.projectId || input.projectId !== input.layoutFile.projectId) {
    throw new Error('Production output project scope mismatch');
  }
}

function validateLayoutSource(input: IssueProductionOutputInput): NormalizedUploadedFileRecord {
  const sourceHash = sha256(input.layoutBytes);
  const hashMatches = sourceHash === input.layoutFile.sha256 && sourceHash === input.layoutReport.sha256;
  const identityMatches =
    input.layoutReport.fileId === input.layoutFile.fileId &&
    input.layoutBytes.byteLength === input.layoutFile.sizeBytes;
  if (!hashMatches || !identityMatches) {
    throw new Error('Layout source hash, size, or report identity mismatch');
  }
  const layoutFile = UploadedFileRecordSchema.parse(input.layoutFile);
  if (layoutFile.kind !== 'idml' || input.layoutReport.previewMode !== 'approximate-structural-idml') {
    throw new Error('Production output requires a parsed IDML structural preview source');
  }
  return layoutFile;
}

function indexValidatedArticles(articles: StructuredArticle[]): Map<string, StructuredArticle> {
  const articlesById = new Map<string, StructuredArticle>();
  for (const rawArticle of articles) {
    const article = StructuredArticleSchema.parse(rawArticle);
    if (article.sourceSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(article.sourceSha256)) {
      throw new Error(`Article source digest is invalid: ${article.articleId}`);
    }
    if (articlesById.has(article.articleId)) {
      throw new Error(`Duplicate article in production output: ${article.articleId}`);
    }
    articlesById.set(article.articleId, article);
  }
  return articlesById;
}

function assertPlanArticlesAvailable(
  plan: VersionedIssuePlan,
  articlesById: ReadonlyMap<string, StructuredArticle>,
): void {
  const planArticleIds = plan.articles.map((article) => article.articleId);
  if (new Set(planArticleIds).size !== planArticleIds.length) {
    throw new Error('Issue plan contains duplicate articles');
  }
  for (const articleId of planArticleIds) {
    if (!articlesById.has(articleId)) {
      throw new Error(`Issue plan article is unavailable: ${articleId}`);
    }
  }
}

function isVisibleDocumentFrame(frame: LayoutTextFrame): boolean {
  return Boolean(frame.parentStoryId) && frame.spreadType === 'document-spread' && frame.isVisible;
}

function indexVisibleDocumentFramesByStoryId(textFrames: LayoutTextFrame[]): Map<string, string[]> {
  const visibleDocFrameIdsByStoryId = new Map<string, string[]>();
  for (const frame of textFrames) {
    if (!isVisibleDocumentFrame(frame) || !frame.parentStoryId) continue;
    const bucket = visibleDocFrameIdsByStoryId.get(frame.parentStoryId) ?? [];
    bucket.push(frame.frameId);
    visibleDocFrameIdsByStoryId.set(frame.parentStoryId, bucket);
  }
  return visibleDocFrameIdsByStoryId;
}

function getStoryBindingWarning(
  item: IssuePlanArticleItem,
  story: LayoutStory | null,
  storyActive: boolean,
): string | null {
  if (!item.targetStoryId || item.bindingStatus === 'unassigned') {
    return `${item.articleId}: hedef Story atanmamış.`;
  }
  if (!story) {
    return `${item.articleId}: hedef Story ${item.targetStoryId} kaynak IDML raporunda bulunamadı.`;
  }
  if (!storyActive) {
    return `${item.articleId}: hedef Story ${item.targetStoryId} görünür belge TextFrame'ine bağlı etkin bir öykü değil; yerleşim yapılmadı.`;
  }
  if (item.bindingStatus !== 'confirmed') {
    return `${item.articleId}: Story ${item.targetStoryId} etkin; bağ kullanıcı tarafından doğrulanmamış.`;
  }
  return null;
}

function isConfirmedActivePlacement(
  scopeMatches: boolean,
  storyActive: boolean,
  story: LayoutStory | null,
  bindingStatus: IssuePlanArticleItem['bindingStatus'],
): boolean {
  if (!scopeMatches || !storyActive) return false;
  return story?.editSafety !== 'unsupported-read-only' && bindingStatus === 'confirmed';
}

function isDocumentActiveStory(story: LayoutStory | null): boolean {
  return story?.isActive === true && story.storyContext === 'document-active';
}

function resolvePlacementStatus(
  confirmed: boolean,
  targetStoryId: string | null | undefined,
): PlacementRecord['placementStatus'] {
  if (confirmed) return 'confirmed-active-story';
  return targetStoryId ? 'needs-review' : 'unassigned';
}

function buildPlacementRecord(
  item: IssuePlanArticleItem,
  layoutFileId: string,
  storiesById: ReadonlyMap<string, LayoutStory>,
  visibleDocFrameIdsByStoryId: ReadonlyMap<string, string[]>,
  warnings: string[],
): PlacementRecord {
  const notes = item.notes ? [item.notes] : [];
  const story = item.targetStoryId ? storiesById.get(item.targetStoryId) ?? null : null;
  const scopeMatches = item.targetIssueFileId === layoutFileId;
  const storyActive = isDocumentActiveStory(story);
  const targetFrameIds = story ? [...(visibleDocFrameIdsByStoryId.get(story.storyId) ?? [])] : [];
  if (!scopeMatches) {
    const message = `${item.articleId}: bağlı IDML kaynak dosyası yok veya farklı; çıktı eşleştirmesi inceleme bekliyor.`;
    warnings.push(message);
    notes.push(message);
  }
  const bindingWarning = getStoryBindingWarning(item, story, storyActive);
  if (bindingWarning) {
    warnings.push(bindingWarning);
    notes.push(bindingWarning);
  }
  const confirmed = isConfirmedActivePlacement(scopeMatches, storyActive, story, item.bindingStatus);
  return {
    articleId: item.articleId,
    position: item.position,
    sectionLabel: item.sectionLabel,
    targetIssueFileId: item.targetIssueFileId ?? null,
    targetStoryId: item.targetStoryId ?? null,
    targetFrameIds,
    bindingStatus: item.bindingStatus,
    storyActive,
    placementStatus: resolvePlacementStatus(confirmed, item.targetStoryId),
    notes,
  };
}

function appendStructuralStatusWarnings(
  layoutReport: IdmlInspectionReport,
  plan: VersionedIssuePlan,
  warnings: string[],
): void {
  if (layoutReport.status !== 'parsed') {
    warnings.push(`IDML kaynak ayrıştırma durumu: ${layoutReport.status}.`);
  }
  if (plan.status !== 'approved' && plan.status !== 'structurally-validated') {
    warnings.push(`Sayı planı durumu "${plan.status}"; üretim paketi taslak düzeyindedir.`);
  }
}

function validateInput(input: IssueProductionOutputInput): {
  plan: VersionedIssuePlan;
  layoutFile: NormalizedUploadedFileRecord;
  articlesById: Map<string, StructuredArticle>;
  warnings: string[];
  placements: PlacementRecord[];
} {
  assertProjectScope(input);
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  const layoutFile = validateLayoutSource(input);
  const articlesById = indexValidatedArticles(input.articles);
  assertPlanArticlesAvailable(plan, articlesById);

  const storiesById = new Map(input.layoutReport.stories.map((candidate) => [candidate.storyId, candidate]));
  const visibleDocFrameIdsByStoryId = indexVisibleDocumentFramesByStoryId(input.layoutReport.textFrames);
  const warnings: string[] = [];
  const placements = plan.articles.map((item) =>
    buildPlacementRecord(item, input.layoutFile.fileId, storiesById, visibleDocFrameIdsByStoryId, warnings),
  );

  appendStructuralStatusWarnings(input.layoutReport, plan, warnings);
  if (plan.nativeLayoutVerified !== false) {
    throw new Error('Native verification claims are not accepted by the structural production output');
  }
  warnings.push('Çıktı yapısal üretim paketidir; Adobe InDesign içinde yerleştirme veya sayfa render işlemi yapılmadı.');
  return { plan, layoutFile, articlesById, warnings, placements };
}

/**
 * Builds an inspectable, source-preserving ZIP package. Originals are copied
 * byte-for-byte; the package contains plans and ledger sidecars only. It never
 * mutates IDML stories or claims to be an InDesign-rendered document.
 */
export async function buildIssueProductionOutput(input: IssueProductionOutputInput): Promise<IssueProductionOutput> {
  const { plan, layoutFile, articlesById, warnings, placements } = validateInput(input);
  const zip = new JSZip();
  const put = (path: string, bytes: Buffer | string, compression: 'STORE' | 'DEFLATE' = 'DEFLATE') =>
    zip.file(path, bytes, { date: ZIP_DATE, createFolders: false, compression });

  // Nested IDML and DOCX payloads are already ZIP-compressed containers; STORE avoids redundant DEFLATE CPU work.
  put('sources/layout.idml', input.layoutBytes, 'STORE');
  const articleSourceFileIds: string[] = [];
  const sourceArticleSha256: Record<string, string> = {};
  const articleLedgers: Array<{ articleId: string; sourceFileId: string; sourceSha256: string; path: string }> = [];
  for (const planItem of [...plan.articles].sort((a, b) => a.position - b.position || a.articleId.localeCompare(b.articleId))) {
    const article = articlesById.get(planItem.articleId)!;
    const sourceDocxBytes = input.sourceDocxBytesByFileId?.get(article.sourceFileId);
    if (sourceDocxBytes) {
      if (sha256(sourceDocxBytes) !== article.sourceSha256) throw new Error(`DOCX source hash mismatch: ${article.sourceFileId}`);
      const sourcePath = `sources/article-${safeArticleKey(article.articleId)}.docx`;
      put(sourcePath, sourceDocxBytes, 'STORE');
      articleSourceFileIds.push(article.sourceFileId);
      sourceArticleSha256[article.sourceFileId] = article.sourceSha256;
    } else {
      warnings.push(`${article.articleId}: kaynak DOCX baytları üretim paketinde yok; ayrıştırılmış içerik defteri korunuyor.`);
    }
    const ledgerPath = `editorial/article-${safeArticleKey(article.articleId)}.json`;
    const ledger = buildArticleEditorialLedger(article);
    put(ledgerPath, JSON.stringify(ledger, null, 2));
    articleLedgers.push({ articleId: article.articleId, sourceFileId: article.sourceFileId, sourceSha256: article.sourceSha256, path: ledgerPath });
  }

  const provenance: IssueProductionOutputProvenance = {
    projectId: input.projectId,
    planId: plan.planId,
    planVersion: plan.version,
    sourceLayoutFileId: input.layoutFile.fileId,
    sourceLayoutSha256: input.layoutFile.sha256,
    sourceLayoutBytes: input.layoutFile.sizeBytes,
    sourceArticleFileIds: [...new Set(articleSourceFileIds)].sort(),
    sourceArticleSha256,
    previewMode: 'approximate-structural-idml',
    nativeLayoutVerified: false,
  };
  const manifest = {
    format: 'folioweave-issue-production-bundle',
    formatVersion: 1,
    validationStatus: 'structural',
    proofKind: 'approximate-structural-idml',
    projectId: input.projectId,
    issuePlan: plan,
    sourceLayout: {
      path: 'sources/layout.idml', fileId: layoutFile.fileId, fileName: layoutFile.originalName,
      sha256: layoutFile.sha256, sizeBytes: layoutFile.sizeBytes,
      proofKind: layoutFile.proofKind === 'none' ? 'approximate-structural-idml' : layoutFile.proofKind,
    },
    articleLedgers,
    placements,
    warnings: [...new Set(warnings)],
    provenance,
    nativeLayoutVerified: false,
  };
  put('manifest.json', JSON.stringify(manifest, null, 2));
  const bytes = await zip.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 },
    mimeType: 'application/zip', platform: 'UNIX',
  });
  const safeIssue = plan.issueNumber.replace(/[^a-zA-Z0-9_-]/g, '_') || 'issue';
  return {
    bytes,
    fileName: `folioweave-${safeIssue}-handoff.zip`,
    contentType: 'application/zip',
    sha256: sha256(bytes),
    validationStatus: 'structural',
    warnings: [...new Set(warnings)],
    provenance,
  };
}

export interface ProductionOfflineProofBundleOptions {
  bundleId: string;
  sourceLayoutBytes: Buffer;
  reportBytes?: Buffer;
  preflightInput?: PrintVisualPreflightInput;
  humanReview?: HumanEditorialReviewRecord | null;
  createdAt?: string;
}

/**
 * Wraps a structural IssueProductionOutput into a sealed, self-contained OfflineProofBundle.
 * Always classifies the output honestly as `approximate-structural-idml` with
 * `nativeLayoutVerified: false` and honest NOT_TESTED preflight defaults when native binaries are absent.
 */
export function buildProductionOfflineProofBundle(
  output: IssueProductionOutput,
  options: ProductionOfflineProofBundleOptions,
): { bundle: OfflineProofBundle; artifacts: Map<string, Buffer> } {
  const sourceSha = sha256(options.sourceLayoutBytes);
  if (sourceSha !== output.provenance.sourceLayoutSha256) {
    throw new Error('Source layout bytes do not match production output provenance SHA-256');
  }

  const preflight = evaluatePrintVisualPreflight(
    options.preflightInput ?? {
      assertedPrintReady: false,
      nativePdfBinaryAvailable: false,
      nativeFontBinariesAvailable: false,
    },
  );

  const reportBytes =
    options.reportBytes ??
    Buffer.from(
      JSON.stringify(
        {
          format: 'folioweave-production-provenance-report',
          provenance: output.provenance,
          warnings: output.warnings,
          preflightOverallStatus: preflight.overallStatus,
          nativeLayoutVerified: false,
        },
        null,
        2,
      ),
      'utf8',
    );

  const artifactSpecs = [
    {
      role: 'source' as const,
      path: 'sources/layout.idml',
      mediaType: 'application/vnd.adobe.indesign-idml-package',
      bytes: options.sourceLayoutBytes,
    },
    {
      role: 'derivative' as const,
      path: `derivatives/${output.fileName}`,
      mediaType: output.contentType,
      bytes: output.bytes,
    },
    {
      role: 'report' as const,
      path: 'reports/production-provenance.json',
      mediaType: 'application/json',
      bytes: reportBytes,
    },
  ];

  const bundle = buildOfflineProofBundle({
    bundleId: options.bundleId,
    createdAt: options.createdAt,
    projectId: output.provenance.projectId,
    proofKind: 'approximate-structural-idml',
    rendererId: 'folioweave-structural-production-packager',
    rendererKind: 'structural',
    nativeLayoutVerified: false,
    artifacts: artifactSpecs,
    preflight,
    humanReview: options.humanReview ?? null,
  });

  const artifacts = new Map<string, Buffer>();
  for (const spec of artifactSpecs) {
    artifacts.set(spec.path, spec.bytes);
  }
  return { bundle, artifacts };
}
