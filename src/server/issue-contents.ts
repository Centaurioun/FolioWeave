import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import type { ProjectRepository } from './repository.ts';

export function issueContents(repo: ProjectRepository, plan: VersionedIssuePlan,
  layoutFileId: string, report: IdmlInspectionReport) {
  const pages = report.spreads.filter(s => s.spreadType === 'document-spread').flatMap(s => s.pages);
  const pageNames = new Map<string, number>();
  const pageIds = new Map<string, number>();
  for (const p of pages) {
    pageNames.set(p.name, (pageNames.get(p.name) ?? 0) + 1);
    pageIds.set(p.pageId, (pageIds.get(p.pageId) ?? 0) + 1);
  }
  const flows = new Map(analyzeStoryFlows(report).map(f => [f.storyId, f]));
  const frames = new Map(report.textFrames.map(f => [f.frameId, f]));
  let previousStart = -1;
  const assigned = new Set<string>();
  const items = [...plan.articles].sort((a, b) => a.position - b.position).map(item => {
    const warnings: string[] = [];
    const article = repo.getArticle(item.articleId);
    const source = article && repo.getFile(article.sourceFileId);
    const valid = article && source?.projectId === plan.projectId && source.sha256 === article.sourceSha256;
    if (!valid) warnings.push('source-unavailable');
    const bound = item.bindingStatus === 'confirmed' && item.targetIssueFileId === layoutFileId && item.targetStoryId;
    const flow = bound ? flows.get(bound) : undefined;
    const labels: string[] = [];
    if (!bound || !flow || flow.status !== 'verified-structural-chain' || !flow.orderedFrameIds.length) {
      warnings.push('unresolved-thread');
    } else {
      if (assigned.has(bound)) warnings.push('duplicate-story');
      assigned.add(bound);
      const visited = new Set<string>();
      for (const id of flow.orderedFrameIds) {
        const frame = frames.get(id);
        if (!frame?.pageId || !frame.isVisible || frame.resolutionConfidence !== 'exact' ||
            frame.parentStoryId !== bound || pageIds.get(frame.pageId) !== 1) {
          warnings.push('unresolved-page');
          break;
        }
        if (visited.has(frame.pageId)) continue;
        visited.add(frame.pageId);
        const index = pages.findIndex(page => page.pageId === frame.pageId);
        const page = pages[index];
        if (!page?.name.trim() || pageNames.get(page.name) !== 1) {
          warnings.push('ambiguous-label');
          break;
        }
        if (!labels.length) {
          if (index < previousStart) warnings.push('check-plan-order');
          previousStart = index;
        }
        labels.push(page.name);
      }
    }
    const reliable = !warnings.some(w => w !== 'check-plan-order') && labels.length > 0;
    return { position: item.position, section: item.sectionLabel, title: valid ? article.title : null,
      bylineCandidate: valid ? article.bylineCandidate : null, firstFramePage: reliable ? labels[0] : null,
      framePages: reliable ? labels : [], warnings };
  });
  return { validationStatus: 'structural-review-required', documentSha256: report.sha256, planVersion: plan.version,
    nativePageNumbersVerified: false, titlesRequireEditorReview: true, items };
}

export function contentsText(contents: ReturnType<typeof issueContents>) {
  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
  const lines = ['İçindekiler taslağı', 'Başlıkları, yazarları ve ilk çerçevenin sayfa etiketini InDesign’da kontrol edin.', ''];
  let section = '';
  for (const item of contents.items) {
    if (section !== item.section) { section = item.section; lines.push('', clean(section)); }
    lines.push([clean(item.title ?? 'Başlığı inceleyin'), clean(item.bylineCandidate ?? ''),
      clean(item.firstFramePage ?? 'Sayfayı kontrol edin')].join('\t'));
    if (item.warnings.includes('check-plan-order')) lines.push('   Plan sırası ile sayfa sırasını karşılaştırın.');
  }
  return lines.join('\n');
}
