import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../../lib/api.ts';
import { issueOutputState, publicationSources, type NavSectionId } from './workbenchMetadata.ts';

export type Destination = NavSectionId | 'issue-builder' | 'choose-issue';
type Action = { title: string; message: string; section: Destination; label: string };

function step(title: string, message: string, section: Destination, label: string): Action {
  return { title, message, section, label };
}

function positions(rows: number[]) {
  return 'Yazı sıraları · ' + rows.slice(0, 12).join(', ') + (rows.length > 12 ? ' …' : '');
}

type PlanItem = VersionedIssuePlan['articles'][number];
type GuideLayout = WorkspaceSnapshot['idmlReports'][string];

function hasVisibleStory(layout: GuideLayout, storyId: string) {
  const story = layout.stories.find(s => s.storyId === storyId);
  if (!story?.isActive || story.storyContext !== 'document-active') return false;
  if (story.editSafety !== 'safe-editable' || story.unsupportedConstructs.length) return false;
  return layout.textFrames.some(frame => frame.parentStoryId === storyId && frame.parentStoryResolved &&
    frame.isVisible && frame.spreadType === 'document-spread');
}

function hasCurrentTarget(snapshot: WorkspaceSnapshot, files: WorkspaceSnapshot['files'], item: PlanItem) {
  if (!item.targetIssueFileId || !item.targetStoryId || item.bindingStatus !== 'confirmed') return false;
  const layout = snapshot.idmlReports[item.targetIssueFileId];
  if (layout?.status !== 'parsed' || layout.fileId !== item.targetIssueFileId) return false;
  const current = files.some(f => f.kind === 'idml' && f.fileId === layout.fileId && f.sha256 === layout.sha256);
  return current && hasVisibleStory(layout, item.targetStoryId);
}

function markSharedTarget(item: PlanItem, linked: Map<string, number>, unresolved: Set<number>) {
  if (!item.targetIssueFileId || !item.targetStoryId) return;
  const key = JSON.stringify([item.targetIssueFileId, item.targetStoryId]);
  const previous = linked.get(key);
  if (previous !== undefined) {
    unresolved.add(previous);
    unresolved.add(item.position);
  }
  linked.set(key, item.position);
}

function reviewBindings(snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan, files: WorkspaceSnapshot['files']) {
  const articles = new Map(snapshot.articles.filter(a => !a.isSampleData).map(a => [a.articleId, a]));
  const linked = new Map<string, number>();
  const unresolved = new Set<number>();
  const missing: number[] = [];
  for (const item of plan.articles) {
    const article = articles.get(item.articleId);
    if (!article || !files.some(f => f.kind === 'docx' && f.fileId === article.sourceFileId &&
        f.sha256 === article.sourceSha256)) missing.push(item.position);
    if (!hasCurrentTarget(snapshot, files, item)) unresolved.add(item.position);
    markSharedTarget(item, linked, unresolved);
  }
  return { missing, unresolved: [...unresolved].sort((a, b) => a - b) };
}

type Sources = ReturnType<typeof publicationSources>;

function nextSourceAction(snapshot: WorkspaceSnapshot, { sources, manuscripts, references }: Sources): Action | null {
  const hasArticle = manuscripts.some(f => snapshot.articles.some(a =>
    !a.isSampleData && a.sourceFileId === f.fileId && a.sourceSha256 === f.sha256));
  if (!hasArticle) {
    if (sources.some(f => f.kind === 'docx')) return step('Yazılar incelenmeli',
      'Henüz eksiksiz okunan bir yazı yok. Kaynak dosyaların durumunu kontrol edin ve gerekiyorsa yeni bir Word kopyası seçin.',
      'icerik-kutuphanesi', 'Yazıları incele');
    return step('Yazıları ekleyin',
      'Word belgeleri ve görsellerin bulunduğu klasörü seçin. Önceki sayıların IDML kopyalarını da ekleyebilirsiniz.',
      'icerik-kutuphanesi', 'Sayı klasörünü seç');
  }
  if (!references.size) return step('Dizgi için bir şablon seçin',
    'Önceki bir sayının IDML kopyasını ekleyin. Birden fazla sayıyı karşılaştırmak için farklı IDML dosyaları seçin.',
    'dergi-arsivi', 'Arşivi aç');
  return null;
}

function hasSavedIssue(snapshot: WorkspaceSnapshot) {
  return snapshot.issuePlans.some(other => other.projectId === snapshot.project.projectId &&
    !other.isSampleData && other.articles.length > 0);
}

function nextPlanAction(snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan | null, canDraft: boolean) {
  if (plan && hasSavedIssue(snapshot)) {
    return step('Çalışılan sayıyı seçin', 'Açık taslak boş. Kayıtlı bir sayıdan devam etmek için listeden seçin.',
      'choose-issue', 'Kayıtlı sayılara git');
  }
  if (canDraft) return step('Sayı taslağını hazırlayın',
    'Yazı sırasını, bölüm adlarını ve hedef sayfa sayısını belirleyin.', 'issue-builder', 'Sayı taslağını aç');
  return step('Yazı sırasını kontrol edin',
    'Planlayıcıda yazıları ekleyin. Sıralamayı ve hedef sayfa sayısını kaydedin.',
    'sayi-planlayici', 'Sayı planını aç');
}

function nextBindingAction(snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan, { files, references }: Sources) {
  const { missing, unresolved } = reviewBindings(snapshot, plan, files);
  if (missing.length) return step('Kaynağı kontrol edilecek yazılar',
    positions(missing) + '. Word dosyalarını ve eksik içerik uyarılarını inceleyin.', 'icerik-kutuphanesi', 'Yazıları incele');
  if (plan.publicationTemplate && (snapshot.designDna?.stateVersion !== plan.publicationTemplate.designVersion ||
      plan.publicationTemplate.referenceHashes.some(hash => !references.has(hash)))) {
    return step('Referansları yeniden karşılaştırın',
      'Bu taslağın yayın profili değişti veya bir kaynak eksik. Dizgiden önce kayıtlı şablonu kontrol edin.',
      'tasarim-dnasi', 'Referansları incele');
  }
  if (unresolved.length) return step('Metin alanlarını gözden geçirin',
    unresolved.length + ' yazının hedefi eksik, çakışıyor veya onay bekliyor. ' + positions(unresolved),
    'sayi-planlayici', 'Eşlemeleri aç');
  return null;
}

function nextLayoutAction(plan: VersionedIssuePlan, hasImages: boolean, hasOutput: boolean) {
  if (hasOutput) return step('IDML kopyasını inceleyin',
    'Yapısal çıktı kayıtlı. Paketi doğrulayıp kopyayı InDesign’da açın. Bağlantıları, fontları ve taşmaları kontrol edin.',
    'disa-aktarim', 'InDesign seçeneklerine git');
  if (hasImages && !plan.plannedImages?.length) return step('Görselleri gözden geçirin',
    'Bu sayı için kayıtlı görsel eşlemesi yok. Kullanılacak görselleri seçin veya görselsiz dizgiye geçin.',
    'kalite-kontrol', 'Görselleri incele');
  return step('Dizgi öncesi son inceleme', 'Yazıların biçimlerini ve şablonda kalacak eski içerikleri kontrol edin.',
    'kalite-kontrol', 'Kalite kontrolünü aç');
}

function isPublicationPlan(snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan) {
  return !plan.isSampleData && plan.projectId === snapshot.project.projectId;
}

export function nextEditorialAction(
  snapshot: WorkspaceSnapshot, plan: VersionedIssuePlan | null, canDraft: boolean
): Action | null {
  if (snapshot.project.isSampleData) return null;
  if (plan && !isPublicationPlan(snapshot, plan)) return step('Yayın planını seçin',
    'Bu planı yayının kaynaklarıyla eşleştiremiyoruz. Çalışılan sayıyı kontrol edin.', 'sayi-planlayici', 'Planı incele');
  const output = issueOutputState(snapshot, plan);
  if (output === 'review') return step('Dizgi kaydını inceleyin',
    'İşlem sürüyor veya sonuç doğrulanamadı. Yeniden başlatmadan önce iş geçmişine bakın.',
    'disa-aktarim', 'İşlemleri incele');
  const sources = publicationSources(snapshot);
  const sourceAction = nextSourceAction(snapshot, sources);
  if (sourceAction) return sourceAction;
  if (!plan?.articles.length) return nextPlanAction(snapshot, plan, canDraft);
  return nextBindingAction(snapshot, plan, sources) ??
    nextLayoutAction(plan, sources.images.length > 0, output === 'structural');
}
