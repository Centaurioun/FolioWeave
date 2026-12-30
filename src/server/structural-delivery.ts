import { editorialDelivery } from './editorial-delivery.ts';
import { reviewSectionPages } from './section-page-review.ts';
import { issueContents, contentsText } from './issue-contents.ts';
import { buildLinkedCopy } from './image-link-delivery.ts';
import { imageHandoff } from './issue-image-plan.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { layoutDependencies } from './layout-dependencies.ts';
import { templateRemainders } from './template-remainders.ts';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { z } from 'zod';
import { isIssueCompositionRecordComplete, SafeIssuePlanIdSchema } from '../../packages/contracts/src/index.ts';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import type { ProjectRepository } from './repository.ts';
import type { LocalArtifactStore } from './artifact-store.ts';
import { sourceForPlan } from './agent-layout.ts';

export const DeliveryRequest = z.object({
  projectId: ProposalId, planId: SafeIssuePlanIdSchema, expectedVersion: z.number().int().positive(),
  compositionId: ProposalId, derivativeSha256: ProposalHash,
}).strict();
export const LinkedDeliveryRequest = DeliveryRequest.extend({
  approvedImageHashes: z.array(ProposalHash).min(1).max(100),
  rightsConfirmed: z.literal(true), createSeparateLinkedCopy: z.literal(true),
});
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function buildStructuralDelivery(
  input: z.infer<typeof DeliveryRequest>, repo: ProjectRepository,
  composition: IssueCompositionService, artifacts: Pick<LocalArtifactStore, 'read' | 'get'>,
  approvedImageHashes?: readonly string[],
) {
  const plan = repo.getIssuePlan(input.planId);
  const record = repo.getIssueComposition(input.compositionId);
  if (!plan || plan.projectId !== input.projectId || plan.version !== input.expectedVersion ||
      plan.isSampleData || !isIssueCompositionRecordComplete(record) ||
      !record.derivativeArtifactId || !record.qcArtifactId || record.projectId !== plan.projectId ||
      record.planId !== plan.planId || record.planVersion !== plan.version ||
      record.derivativeSha256 !== input.derivativeSha256 || record.articles.length !== plan.articles.length) {
    throw new Error('DELIVERY_IDENTITY_MISMATCH');
  }
  const layout = repo.getFile(record.idmlSourceFileId);
  const layoutBytes = repo.getFileBuffer(record.idmlSourceFileId);
  if (!layout || !layoutBytes || layout.kind !== 'idml' || layout.status !== 'parsed' ||
      layout.projectId !== input.projectId || layout.isSampleData || layout.sha256 !== record.idmlSourceSha256 ||
      hash(layoutBytes) !== record.idmlSourceSha256) throw new Error('DELIVERY_LAYOUT_MISMATCH');
  const articles = plan.articles.map(item => {
    const binding = record.articles.find(a => a.articleId === item.articleId);
    const { file, article } = sourceForPlan(repo, input.projectId, item.articleId);
    if (!binding || item.bindingStatus !== 'confirmed' || item.targetStoryId !== binding.targetStoryId ||
        item.targetIssueFileId !== layout.fileId || binding.docxFileId !== file.fileId ||
        binding.docxSha256 !== file.sha256 || binding.blocks.length !== article.segments.length ||
        binding.blocks.some((block, index) => block.orderIndex !== index ||
          block.sourceBlockId !== article.segments[index].sourceBlockId ||
          block.preservationStatus !== article.segments[index].preservationStatus ||
          block.role !== article.segments[index].role)) throw new Error('DELIVERY_ARTICLE_MISMATCH');
    return { position: item.position, manuscriptSha256: file.sha256, blocks: binding.blocks.length };
  });
  await composition.verifyCompletedRecord(record);
  const derivative = await artifacts.read(record.derivativeArtifactId);
  const qc = await artifacts.read(record.qcArtifactId);
  const qcMeta = await artifacts.get(record.qcArtifactId);
  if (hash(derivative) !== input.derivativeSha256 || !qcMeta || hash(qc) !== qcMeta.sha256 ||
      qcMeta.projectId !== input.projectId || qcMeta.jobId !== record.jobId) throw new Error('DELIVERY_ARTIFACT_CHANGED');
  const editorial = await editorialDelivery(repo, record, qc, derivative);
  const slug = 'folioweave-v' + plan.version + '-' + input.derivativeSha256.slice(0, 16);
  const output = await inspectIdmlBuffer(derivative, {
    fileId: 'output-' + input.derivativeSha256, fileName: slug + '.idml', isSampleData: false,
  });
  if (output.sha256 !== input.derivativeSha256 || output.status !== 'parsed') throw new Error('OUTPUT_INSPECTION_INCOMPLETE');
  const project = repo.getProjectOverview(input.projectId);
  if (!project) throw new Error('DELIVERY_PROJECT_UNAVAILABLE');
  const dependencies = layoutDependencies(output, project.files);
  const remaining = templateRemainders(output, record.articles.map(article => article.targetStoryId));
  const contents = issueContents(repo, plan, layout.fileId, output);
  const zip = new JSZip();
  const ledger = ['Word ve IDML içerik karşılaştırması', '',
    'Karşılaştırma IDML içindeki metni ve eşlenen stilleri kapsar. Sayfalardaki görünürlüğü InDesign’da denetleyin.', ''];
  for (const article of editorial.articles) {
    const position = plan.articles.find(a => a.articleId === article.articleId)?.position;
    const rows = article.evidence;
    ledger.push('Yazı ' + position + ' · ' + rows.length + ' paragraf',
      'Boş paragraf ' + rows.filter(r => r.empty).length + ' · Sekme ' + rows.reduce((n,r) => n + r.tabs, 0) +
      ' · Kesintisiz boşluk ' + rows.reduce((n,r) => n + r.nonbreakingSpaces, 0),
      'Karakter biçimi aralığı ' + rows.reduce((n,r) => n + r.sourceRuns, 0) +
      ' · Dönüştürülen satır sonu ' + rows.reduce((n,r) => n + r.breaks, 0),
      article.reviewedTemplateTypography ? 'Şablon tipografisi için editör kararı kaydedildi.' : 'Standart stil eşlemesi uygulandı.',
      'Word SHA-256 · ' + article.sourceSha256, '');
  }
  const entries = [
    { name: slug + '-icerik-kontrolu.txt', bytes: Buffer.from(ledger.join('\n')) },
    { name: slug + '.idml', bytes: derivative },
    { name: slug + '-editorial.json', bytes: Buffer.from(JSON.stringify(editorial)) },
    { name: slug + '-qc.json', bytes: qc },
    { name: slug + '-contents.json', bytes: Buffer.from(JSON.stringify(contents, null, 2)) },
    { name: slug + '-icindekiler.txt', bytes: Buffer.from(contentsText(contents)) },
    { name: slug + '-output-review.json', bytes: Buffer.from(JSON.stringify({
      validationStatus: 'structural', derivativeSha256: input.derivativeSha256,
      scope: 'reopened-idml-archive', nativeLayoutVerified: false, overset: 'not-measured',
      remainingStories: remaining, fontNames: dependencies.fonts,
      imageFrames: dependencies.frames.map(({ candidateFileId, ...row }) => row),
      dependencies: dependencies.summary, nameMatchesAreUnverified: true,
    })) },
  ];
  const report = repo.getIdmlReport(layout.fileId);
  if (report && report.fileId === layout.fileId && report.sha256 === layout.sha256 && report.status === 'parsed') {
    if (plan.sectionConstraints?.length) {
      let sectionReview;
      try { sectionReview = reviewSectionPages(plan, layout.fileId, output); }
      catch { sectionReview = { evidence: 'unavailable', nativeLayoutVerified: false }; }
      entries.push({ name: slug + '-section-pages.json', bytes: Buffer.from(JSON.stringify(sectionReview, null, 2)) });
    }
    const inventory = templateRemainders(report, record.articles.map(article => article.targetStoryId));
    entries.push({ name: slug + '-source-remainders.json', bytes: Buffer.from(JSON.stringify({
      scope: 'source-template-only', validationStatus: 'requires-editor-review', outputInspected: false,
      sourceLayoutSha256: layout.sha256, ...inventory,
    })) });
  }
  const instructions: ReturnType<typeof imageHandoff> =
    report && report.fileId === layout.fileId && report.sha256 === layout.sha256 &&
    report.status === 'parsed' ? imageHandoff(repo, plan, report, output) :
    (plan.plannedImages ?? []).map(image => ({ frameRef: image.frameRef, status: 'review-source-layout' }));
  if (instructions.length) {
    entries.push({ name: slug + '-image-plan.json', bytes: Buffer.from(JSON.stringify({
      validationStatus: 'manual-review-required', placementVerified: false, imagesIncluded: Boolean(approvedImageHashes),
      derivativeSha256: input.derivativeSha256, planVersion: plan.version, instructions,
    }, null, 2)) });
    const lines = ['Görsel yerleşim planı', '', approvedImageHashes ? 'Görseller Links klasöründe. Ek IDML kopyasındaki bağlantıları kontrol edin.' :
      'Görseller pakete eklenmedi. Bu liste IDML bağlantılarını değiştirmez.',
      'Kaynakları, kullanım haklarını, kadrajı, altyazıları ve görsel künyelerini InDesign’da kontrol edin.', ''];
    for (const row of instructions) {
      if (!('imageName' in row) || !row.imageName || !row.bounds) {
        lines.push('Eşleme yeniden incelenmeli · ' + row.frameRef.slice(0, 16) + ' · ' + row.status, '');
        continue;
      }
      const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
      lines.push('Yazı sırası ' + row.position + ' · Sayfa ' + clean(row.page ?? '?'),
        'Görsel · ' + clean(row.imageName), 'Çerçeve · ' + clean(row.frameId ?? '?'),
        'Forma koordinatları (üst, sol, alt, sağ) · ' +
          [row.bounds.top, row.bounds.left, row.bounds.bottom, row.bounds.right].join(', '),
        row.fit === 'cover' ? 'Orantılı doldurun. Kırpılan kenarları kontrol edin.' : 'Tamamını orantılı sığdırın.',
        row.fitEstimate ? 'Tahmini etkin çözünürlük ' + row.fitEstimate.estimatedPpi + ' ppi · Kırpma %' +
          row.fitEstimate.croppedPercent + ' · Boş alan %' + row.fitEstimate.emptyPercent :
          'Kadraj ve çözünürlük için InDesign ölçümü gerekiyor.',
        row.outputHasLink ? 'Çıktıda bağlantı var. Hedef dosyayı doğrulayın.' : 'Çıktıda bağlantı tespit edilmedi.',
        'SHA-256 · ' + row.imageSha256, '');
    }
    entries.push({ name: slug + '-gorsel-plani.txt', bytes: Buffer.from(lines.join('\n')) });
  }
  const linked = approvedImageHashes ? await buildLinkedCopy(repo, plan, layout.fileId, derivative, approvedImageHashes) : null;
  if (linked) {
    const linkedEditorial = await editorialDelivery(repo, record, qc, linked.bytes, linked.sha256);
    entries.push({ name: slug + '-linked-editorial.json', bytes: Buffer.from(JSON.stringify(linkedEditorial)) });
    entries.push({ name: slug + '-linked-' + linked.sha256.slice(0, 12) + '.idml', bytes: linked.bytes });
    for (const [name, bytes] of linked.images) entries.push({ name, bytes });
  }
  const date = new Date('2000-01-01T00:00:00Z');
  for (const entry of entries) zip.file(entry.name, entry.bytes, { date, compression: 'STORE', createFolders: false });
  zip.file('manifest.json', JSON.stringify({
    format: 'folioweave-structural-delivery', version: 1, validationStatus: 'structural',
    ...(plan.publicationTemplate ? { publicationTemplate: plan.publicationTemplate } : {}),
    compositionId: record.compositionId, planId: plan.planId, planVersion: plan.version,
    sourceLayoutSha256: layout.sha256, requestDigest: record.requestDigest,
    files: entries.map(entry => ({ name: entry.name, sizeBytes: entry.bytes.length, sha256: hash(entry.bytes) })),
    imageInstructions: instructions.length, imagePlacementVerified: false,
    outputDependencies: dependencies.summary, remainingStories: remaining.summary,
    editorialParagraphs: editorial.paragraphs, editorialRuns: editorial.sourceRuns,
    articles, nativeLayoutVerified: false, overset: 'not-measured',
    linkedAssetsIncluded: Boolean(linked), fontsIncluded: false, originalsIncluded: Boolean(linked),
    ...(linked ? { separateLinkedCopy: { sha256: linked.sha256, validationStatus: 'structural',
      changedLinks: linked.changes, approvedImageHashes, relativeLinksResolvedInHost: false, fittingApplied: false,
      sourceCompositionQcAppliesToBaseOnly: true } } : {}),
    requiredReview: ['inspect-prior-issue-content', 'inspect-hidden-and-parent-stories', 'open-in-indesign', 'recompose', 'check-links-and-fonts', 'check-overset',
      'compare-content', 'inspect-spreads', 'preflight', 'editor-approval'],
  }, null, 2), { date });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  if (repo.getIssuePlan(plan.planId)?.version !== input.expectedVersion) throw new Error('DELIVERY_PLAN_CHANGED');
  return { bytes, sha256: hash(bytes), editorialParagraphs: editorial.paragraphs, editorialRuns: editorial.sourceRuns, remaining: remaining.summary, dependencies: dependencies.summary, name: slug + (linked ? '-linked.zip' : '-structural.zip') };
}
