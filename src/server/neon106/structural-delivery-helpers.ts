import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../../packages/contracts/src/r14/issue-composition.ts';
import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import type { UploadedFileRecord } from '../../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { LocalArtifactStore } from '../artifact-store.ts';
import { sourceForPlan } from '../agent-layout.ts';
import type { editorialDelivery } from '../editorial-delivery.ts';
import type { imageHandoff } from '../issue-image-plan.ts';
import type { layoutDependencies } from '../layout-dependencies.ts';
import type { ProjectRepository } from '../repository.ts';
import type { DeliveryRequest } from '../structural-delivery.ts';
import type { templateRemainders } from '../template-remainders.ts';

type DeliveryInput = z.infer<typeof DeliveryRequest>;
type EditorialResult = Awaited<ReturnType<typeof editorialDelivery>>;
type HandoffRows = ReturnType<typeof imageHandoff>;
type ResolvedHandoffRow = Extract<HandoffRows[number], { imageName: string }>;

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPlanMatchingInput(
  plan: VersionedIssuePlan | undefined,
  input: DeliveryInput,
): plan is VersionedIssuePlan {
  if (!plan || plan.isSampleData) return false;
  return plan.projectId === input.projectId && plan.version === input.expectedVersion;
}

function isRecordMatchingPlanAndInput(
  record: IssueCompositionRecordV2,
  plan: VersionedIssuePlan,
  input: DeliveryInput,
): boolean {
  if (!record.derivativeArtifactId || !record.qcArtifactId) return false;
  if (record.projectId !== plan.projectId || record.planId !== plan.planId) return false;
  if (record.planVersion !== plan.version || record.derivativeSha256 !== input.derivativeSha256) return false;
  return record.articles.length === plan.articles.length;
}

export function validateDeliveryIdentity(
  repo: ProjectRepository,
  input: DeliveryInput,
): { plan: VersionedIssuePlan; record: IssueCompositionRecordV2 } {
  const plan = repo.getIssuePlan(input.planId);
  const record = repo.getIssueComposition(input.compositionId);
  if (!isPlanMatchingInput(plan, input) || !isIssueCompositionRecordComplete(record)) {
    throw new Error('DELIVERY_IDENTITY_MISMATCH');
  }
  if (!isRecordMatchingPlanAndInput(record, plan, input)) {
    throw new Error('DELIVERY_IDENTITY_MISMATCH');
  }
  return { plan, record };
}

function isValidLayoutRecord(
  layout: UploadedFileRecord | undefined,
  projectId: string,
): layout is UploadedFileRecord {
  if (!layout || layout.isSampleData) return false;
  if (layout.kind !== 'idml' || layout.status !== 'parsed') return false;
  return layout.projectId === projectId;
}

function hasMatchingLayoutHash(
  layout: UploadedFileRecord,
  layoutBytes: Buffer,
  expectedSha256: string,
): boolean {
  return layout.sha256 === expectedSha256 && sha256Hex(layoutBytes) === expectedSha256;
}

export function validateDeliveryLayout(
  repo: ProjectRepository,
  record: IssueCompositionRecordV2,
  projectId: string,
): UploadedFileRecord {
  const layout = repo.getFile(record.idmlSourceFileId);
  const layoutBytes = repo.getFileBuffer(record.idmlSourceFileId);
  if (!isValidLayoutRecord(layout, projectId) || !layoutBytes) {
    throw new Error('DELIVERY_LAYOUT_MISMATCH');
  }
  if (!hasMatchingLayoutHash(layout, layoutBytes, record.idmlSourceSha256)) {
    throw new Error('DELIVERY_LAYOUT_MISMATCH');
  }
  return layout;
}

function doBindingBlocksMatch(
  bindingBlocks: IssueCompositionRecordV2['articles'][number]['blocks'],
  segments: ReturnType<typeof sourceForPlan>['article']['segments'],
): boolean {
  if (bindingBlocks.length !== segments.length) return false;
  return bindingBlocks.every((block, index) => {
    const seg = segments[index];
    return (
      block.orderIndex === index &&
      block.sourceBlockId === seg.sourceBlockId &&
      block.preservationStatus === seg.preservationStatus &&
      block.role === seg.role
    );
  });
}

function doesArticleTargetMatch(
  binding: IssueCompositionRecordV2['articles'][number],
  item: VersionedIssuePlan['articles'][number],
  layoutFileId: string,
): boolean {
  return (
    item.bindingStatus === 'confirmed' &&
    item.targetStoryId === binding.targetStoryId &&
    item.targetIssueFileId === layoutFileId
  );
}

function doesArticleSourceMatch(
  binding: IssueCompositionRecordV2['articles'][number],
  file: UploadedFileRecord,
  segments: ReturnType<typeof sourceForPlan>['article']['segments'],
): boolean {
  return (
    binding.docxFileId === file.fileId &&
    binding.docxSha256 === file.sha256 &&
    doBindingBlocksMatch(binding.blocks, segments)
  );
}

export function validateDeliveryArticles(params: {
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  record: IssueCompositionRecordV2;
  layoutFileId: string;
  projectId: string;
}) {
  const { repo, plan, record, layoutFileId, projectId } = params;
  return plan.articles.map((item) => {
    const binding = record.articles.find((a) => a.articleId === item.articleId);
    const { file, article } = sourceForPlan(repo, projectId, item.articleId);
    if (!binding || !doesArticleTargetMatch(binding, item, layoutFileId)) {
      throw new Error('DELIVERY_ARTICLE_MISMATCH');
    }
    if (!doesArticleSourceMatch(binding, file, article.segments)) {
      throw new Error('DELIVERY_ARTICLE_MISMATCH');
    }
    return { position: item.position, manuscriptSha256: file.sha256, blocks: binding.blocks.length };
  });
}

export async function loadAndVerifyDeliveryArtifacts(
  artifacts: Pick<LocalArtifactStore, 'read' | 'get'>,
  record: IssueCompositionRecordV2,
  input: DeliveryInput,
): Promise<{ derivative: Buffer; qc: Buffer }> {
  const derivative = await artifacts.read(record.derivativeArtifactId!);
  const qc = await artifacts.read(record.qcArtifactId!);
  const qcMeta = await artifacts.get(record.qcArtifactId!);
  const validDerivative = sha256Hex(derivative) === input.derivativeSha256;
  const validQc = Boolean(
    qcMeta &&
    sha256Hex(qc) === qcMeta.sha256 &&
    qcMeta.projectId === input.projectId &&
    qcMeta.jobId === record.jobId,
  );
  if (!validDerivative || !validQc) {
    throw new Error('DELIVERY_ARTIFACT_CHANGED');
  }
  return { derivative, qc };
}

export function isParsedSourceReportMatchingLayout(
  report: IdmlInspectionReport | undefined,
  layout: UploadedFileRecord,
): report is IdmlInspectionReport {
  return Boolean(
    report &&
    report.fileId === layout.fileId &&
    report.sha256 === layout.sha256 &&
    report.status === 'parsed',
  );
}

export function buildEditorialLedgerText(editorial: EditorialResult, plan: VersionedIssuePlan): string {
  const ledger = [
    'Word ve IDML içerik karşılaştırması',
    '',
    'Karşılaştırma IDML içindeki metni ve eşlenen stilleri kapsar. Sayfalardaki görünürlüğü InDesign’da denetleyin.',
    '',
  ];
  for (const article of editorial.articles) {
    const position = plan.articles.find((a) => a.articleId === article.articleId)?.position;
    const rows = article.evidence;
    const emptyCount = rows.filter((r) => r.empty).length;
    const tabCount = rows.reduce((n, r) => n + r.tabs, 0);
    const nbspCount = rows.reduce((n, r) => n + r.nonbreakingSpaces, 0);
    const runCount = rows.reduce((n, r) => n + r.sourceRuns, 0);
    const breakCount = rows.reduce((n, r) => n + r.breaks, 0);
    ledger.push(
      `Yazı ${position} · ${rows.length} paragraf`,
      `Boş paragraf ${emptyCount} · Sekme ${tabCount} · Kesintisiz boşluk ${nbspCount}`,
      `Karakter biçimi aralığı ${runCount} · Dönüştürülen satır sonu ${breakCount}`,
      article.reviewedTemplateTypography
        ? 'Şablon tipografisi için editör kararı kaydedildi.'
        : 'Standart stil eşlemesi uygulandı.',
      `Word SHA-256 · ${article.sourceSha256}`,
      '',
    );
  }
  return ledger.join('\n');
}

function sanitizeImageLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
}

function formatImageFitEstimate(fitEstimate: ResolvedHandoffRow['fitEstimate']): string {
  if (!fitEstimate) return 'Kadraj ve çözünürlük için InDesign ölçümü gerekiyor.';
  return `Tahmini etkin çözünürlük ${fitEstimate.estimatedPpi} ppi · Kırpma %${fitEstimate.croppedPercent} · Boş alan %${fitEstimate.emptyPercent}`;
}

function formatResolvedImageRow(
  row: ResolvedHandoffRow,
  bounds: NonNullable<ResolvedHandoffRow['bounds']>,
): string[] {
  const coords = [bounds.top, bounds.left, bounds.bottom, bounds.right].join(', ');
  const fitLine = row.fit === 'cover'
    ? 'Orantılı doldurun. Kırpılan kenarları kontrol edin.'
    : 'Tamamını orantılı sığdırın.';
  const linkLine = row.outputHasLink
    ? 'Çıktıda bağlantı var. Hedef dosyayı doğrulayın.'
    : 'Çıktıda bağlantı tespit edilmedi.';
  return [
    `Yazı sırası ${row.position} · Sayfa ${sanitizeImageLabel(row.page ?? '?')}`,
    `Görsel · ${sanitizeImageLabel(row.imageName)}`,
    `Çerçeve · ${sanitizeImageLabel(row.frameId ?? '?')}`,
    `Forma koordinatları (üst, sol, alt, sağ) · ${coords}`,
    fitLine,
    formatImageFitEstimate(row.fitEstimate),
    linkLine,
    `SHA-256 · ${row.imageSha256}`,
    '',
  ];
}

function formatImagePlanRow(row: HandoffRows[number]): string[] {
  if (!('imageName' in row)) {
    return [`Eşleme yeniden incelenmeli · ${row.frameRef.slice(0, 16)} · ${row.status}`, ''];
  }
  if (!row.imageName || !row.bounds) {
    return [`Eşleme yeniden incelenmeli · ${row.frameRef.slice(0, 16)} · ${row.status}`, ''];
  }
  return formatResolvedImageRow(row, row.bounds);
}

export function buildImagePlanText(instructions: HandoffRows, imagesIncluded: boolean): string {
  const lines = [
    'Görsel yerleşim planı',
    '',
    imagesIncluded
      ? 'Görseller Links klasöründe. Ek IDML kopyasındaki bağlantıları kontrol edin.'
      : 'Görseller pakete eklenmedi. Bu liste IDML bağlantılarını değiştirmez.',
    'Kaynakları, kullanım haklarını, kadrajı, altyazıları ve görsel künyelerini InDesign’da kontrol edin.',
    '',
  ];
  for (const row of instructions) {
    lines.push(...formatImagePlanRow(row));
  }
  return lines.join('\n');
}

export function buildDeliveryManifest(params: {
  plan: VersionedIssuePlan;
  record: IssueCompositionRecordV2;
  layoutSha256: string;
  entries: { name: string; bytes: Buffer }[];
  instructionsCount: number;
  dependencies: ReturnType<typeof layoutDependencies>;
  remaining: ReturnType<typeof templateRemainders>;
  editorial: EditorialResult;
  articles: { position: number; manuscriptSha256: string; blocks: number }[];
  linked: { sha256: string; changes: unknown } | null;
  approvedImageHashes?: readonly string[];
}) {
  const { plan, record, entries, dependencies, remaining, editorial, linked, approvedImageHashes } = params;
  return {
    format: 'folioweave-structural-delivery',
    version: 1,
    validationStatus: 'structural',
    ...(plan.publicationTemplate ? { publicationTemplate: plan.publicationTemplate } : {}),
    compositionId: record.compositionId,
    planId: plan.planId,
    planVersion: plan.version,
    sourceLayoutSha256: params.layoutSha256,
    requestDigest: record.requestDigest,
    files: entries.map((entry) => ({
      name: entry.name,
      sizeBytes: entry.bytes.length,
      sha256: sha256Hex(entry.bytes),
    })),
    imageInstructions: params.instructionsCount,
    imagePlacementVerified: false,
    outputDependencies: dependencies.summary,
    remainingStories: remaining.summary,
    editorialParagraphs: editorial.paragraphs,
    editorialRuns: editorial.sourceRuns,
    articles: params.articles,
    nativeLayoutVerified: false,
    overset: 'not-measured',
    linkedAssetsIncluded: Boolean(linked),
    fontsIncluded: false,
    originalsIncluded: Boolean(linked),
    ...(linked
      ? {
          separateLinkedCopy: {
            sha256: linked.sha256,
            validationStatus: 'structural',
            changedLinks: linked.changes,
            approvedImageHashes,
            relativeLinksResolvedInHost: false,
            fittingApplied: false,
            sourceCompositionQcAppliesToBaseOnly: true,
          },
        }
      : {}),
    requiredReview: [
      'inspect-prior-issue-content',
      'inspect-hidden-and-parent-stories',
      'open-in-indesign',
      'recompose',
      'check-links-and-fonts',
      'check-overset',
      'compare-content',
      'inspect-spreads',
      'preflight',
      'editor-approval',
    ],
  };
}
