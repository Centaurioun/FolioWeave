import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  NormalizedUploadedFileRecord,
  StructuredArticle,
  StructuredArticleSchema,
  UploadedFileRecord,
  UploadedFileRecordSchema,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../packages/contracts/src/index.ts';
import { buildArticleEditorialLedger } from '../../packages/docx-core/src/index.ts';
import {
  buildOfflineProofBundle,
  evaluatePrintVisualPreflight,
  HumanEditorialReviewRecord,
  OfflineProofBundle,
  PrintVisualPreflightInput,
} from '../../packages/renderer-contracts/src/index.ts';

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');
const safeArticleKey = (articleId: string): string => sha256(Buffer.from(articleId, 'utf8')).slice(0, 20);
const ZIP_DATE = new Date('2000-01-01T00:00:00.000Z');

export type ManifestSourceProofKind = 'approximate-structural-idml' | 'source-proof-pdf' | 'none';

/**
 * Pure boundary adapter that translates `UploadedFileRecordSchema.proofKind`
 * (`approximate-idml-preview`) into the canonical manifest proof label
 * (`approximate-structural-idml`) without migrating persisted Zod contracts.
 *
 * Known technical debt (intentionally deferred to avoid cross-package schema churn):
 * Three proof-classification enums currently diverge across packages:
 * - `UploadedFileRecordSchema.proofKind` (`packages/contracts/src/index.ts`):
 *   `'source-proof-pdf' | 'approximate-idml-preview' | 'none'`
 * - `OfflineProofKindSchema` (`packages/renderer-contracts/src/offline-proof-bundle.ts`):
 *   `'approximate-structural-idml' | 'source-proof-pdf' | 'native-app-verified'`
 * - `ProofClassificationSchema` (`packages/renderer-contracts/src/proof-attestation.ts`):
 *   `'source-proof' | 'structural-approximation' | 'native-produced-unreviewed' | 'native-app-verified'`
 */
export function normalizeManifestProofKind(
  proofKind: UploadedFileRecord['proofKind'],
): ManifestSourceProofKind {
  if (proofKind === 'approximate-idml-preview') {
    return 'approximate-structural-idml';
  }
  return proofKind;
}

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

function validateInput(input: IssueProductionOutputInput): {
  plan: VersionedIssuePlan;
  layoutFile: NormalizedUploadedFileRecord;
  articlesById: Map<string, StructuredArticle>;
  warnings: string[];
  placements: PlacementRecord[];
} {
  if (!input.projectId || input.projectId !== input.plan.projectId || input.projectId !== input.layoutFile.projectId) {
    throw new Error('Production output project scope mismatch');
  }
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  const sourceHash = sha256(input.layoutBytes);
  if (sourceHash !== input.layoutFile.sha256 || sourceHash !== input.layoutReport.sha256 ||
      input.layoutReport.fileId !== input.layoutFile.fileId || input.layoutBytes.byteLength !== input.layoutFile.sizeBytes) {
    throw new Error('Layout source hash, size, or report identity mismatch');
  }
  const layoutFile = UploadedFileRecordSchema.parse(input.layoutFile);
  if (layoutFile.kind !== 'idml' || input.layoutReport.previewMode !== 'approximate-structural-idml') {
    throw new Error('Production output requires a parsed IDML structural preview source');
  }

  const articlesById = new Map<string, StructuredArticle>();
  for (const rawArticle of input.articles) {
    const article = StructuredArticleSchema.parse(rawArticle);
    if (article.sourceSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(article.sourceSha256)) {
      throw new Error(`Article source digest is invalid: ${article.articleId}`);
    }
    if (articlesById.has(article.articleId)) throw new Error(`Duplicate article in production output: ${article.articleId}`);
    articlesById.set(article.articleId, article);
  }
  const planArticleIds = plan.articles.map(article => article.articleId);
  if (new Set(planArticleIds).size !== planArticleIds.length) throw new Error('Issue plan contains duplicate articles');
  for (const articleId of planArticleIds) {
    if (!articlesById.has(articleId)) throw new Error(`Issue plan article is unavailable: ${articleId}`);
  }

  const storiesById = new Map(input.layoutReport.stories.map((candidate) => [candidate.storyId, candidate]));
  const visibleDocFrameIdsByStoryId = new Map<string, string[]>();
  for (const frame of input.layoutReport.textFrames) {
    if (frame.parentStoryId && frame.spreadType === 'document-spread' && frame.isVisible) {
      const bucket = visibleDocFrameIdsByStoryId.get(frame.parentStoryId);
      if (bucket) bucket.push(frame.frameId);
      else visibleDocFrameIdsByStoryId.set(frame.parentStoryId, [frame.frameId]);
    }
  }

  const warnings: string[] = [];
  const placements = plan.articles.map((item): PlacementRecord => {
    const notes = item.notes ? [item.notes] : [];
    const story = item.targetStoryId ? storiesById.get(item.targetStoryId) ?? null : null;
    const scopeMatches = item.targetIssueFileId === input.layoutFile.fileId;
    const storyActive = story?.isActive === true && story.storyContext === 'document-active';
    const targetFrameIds = story ? [...(visibleDocFrameIdsByStoryId.get(story.storyId) ?? [])] : [];
    if (!scopeMatches) {
      const message = `${item.articleId}: bağlı IDML kaynak dosyası yok veya farklı; çıktı eşleştirmesi inceleme bekliyor.`;
      warnings.push(message);
      notes.push(message);
    }
    if (!item.targetStoryId || item.bindingStatus === 'unassigned') {
      const message = `${item.articleId}: hedef Story atanmamış.`;
      warnings.push(message);
      notes.push(message);
    } else if (!story) {
      const message = `${item.articleId}: hedef Story ${item.targetStoryId} kaynak IDML raporunda bulunamadı.`;
      warnings.push(message);
      notes.push(message);
    } else if (!storyActive) {
      const message = `${item.articleId}: hedef Story ${item.targetStoryId} görünür belge TextFrame'ine bağlı etkin bir öykü değil; yerleşim yapılmadı.`;
      warnings.push(message);
      notes.push(message);
    } else if (item.bindingStatus !== 'confirmed') {
      const message = `${item.articleId}: Story ${item.targetStoryId} etkin; bağ kullanıcı tarafından doğrulanmamış.`;
      warnings.push(message);
      notes.push(message);
    }
    const confirmed = scopeMatches && storyActive && story?.editSafety !== 'unsupported-read-only' && item.bindingStatus === 'confirmed';
    return {
      articleId: item.articleId,
      position: item.position,
      sectionLabel: item.sectionLabel,
      targetIssueFileId: item.targetIssueFileId ?? null,
      targetStoryId: item.targetStoryId ?? null,
      targetFrameIds,
      bindingStatus: item.bindingStatus,
      storyActive,
      placementStatus: confirmed ? 'confirmed-active-story' : item.targetStoryId ? 'needs-review' : 'unassigned',
      notes,
    };
  });
  if (input.layoutReport.status !== 'parsed') warnings.push(`IDML kaynak ayrıştırma durumu: ${input.layoutReport.status}.`);
  if (plan.status !== 'approved' && plan.status !== 'structurally-validated') {
    warnings.push(`Sayı planı durumu "${plan.status}"; üretim paketi taslak düzeyindedir.`);
  }
  if (plan.nativeLayoutVerified !== false) throw new Error('Native verification claims are not accepted by the structural production output');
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
      proofKind: layoutFile.proofKind === 'none' ? 'approximate-structural-idml' : normalizeManifestProofKind(layoutFile.proofKind),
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
    nativeAttestation: null,
  });

  const artifacts = new Map<string, Buffer>();
  for (const spec of artifactSpecs) {
    artifacts.set(spec.path, spec.bytes);
  }
  return { bundle, artifacts };
}
