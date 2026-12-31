import type { z } from 'zod';
import type { LayoutSelection } from '../../packages/contracts/src/agent-proposals.ts';
import { normalizeStyleName } from '../../packages/contracts/src/style-normalization.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import { characterRef, paragraphRef, loadLayout, sourceForPlan, styleRef, eligibleStories, storyRef } from './agent-layout.ts';
import { reviewWordTransfer } from './word-template-transfer.ts';
import type { ProjectRepository } from './repository.ts';

function matchingStyles(report: IdmlInspectionReport) {
  const index = new Map<string, string[]>();
  for (const style of report.styles) {
    if (style.kind !== 'paragraph' && style.kind !== 'character') continue;
    const key = style.kind + '/' + normalizeStyleName(style.name);
    const refs = index.get(key) ?? [];
    refs.push(styleRef(report, style));
    index.set(key, refs);
  }
  return (kind: 'paragraph' | 'character', name: string | null | undefined) => {
    if (!name || !normalizeStyleName(name)) return { match: 'unnamed', reference: null };
    const refs = index.get(kind + '/' + normalizeStyleName(name)) ?? [];
    return refs.length === 1 ? { match: 'unique-name', reference: refs[0] } :
      { match: refs.length ? 'ambiguous' : 'missing', reference: null };
  };
}

export async function previewTransfer(repo: ProjectRepository,
  selection: z.infer<typeof LayoutSelection>, position: number, spacerRef?: string, layout = loadLayout(repo, selection)) {
  const { report, plan } = layout;
  const item = plan.articles.find(entry => entry.position === position);
  if (!item) throw new Error('POSITION_UNAVAILABLE');
  const { file, article, bytes } = sourceForPlan(repo, plan.projectId, item.articleId);
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const { ir } = compiled.compilation;
  const blankPositions = ir.blocks.flatMap((block, index) =>
    block.kind === 'paragraph' && block.text.length === 0 ? [index + 1] : []);
  const spacers = report.styles.filter(s => s.kind === 'paragraph' && styleRef(report, s) === spacerRef);
  if (spacerRef && spacers.length !== 1) throw new Error('INVALID_SPACER_STYLE');
  let transfer: 'reviewable' | 'manual' | 'spacer-required' = 'manual';
  let reviewedProperties: string[] = [];
  try {
    if (compiled.coverage.requiresReview) throw new Error('WORD_EDITORIAL_REVIEW_REQUIRED');
    const review = await reviewWordTransfer(article, bytes, compiled.compilation, compiled.lossReportDigest,
      spacers[0]?.styleId ?? null, true);
    transfer = blankPositions.length && !spacerRef ? 'spacer-required' : 'reviewable';
    reviewedProperties = review.properties;
  } catch {
    // An unsupported source stays blocked even when its style names happen to match.
  }
  const match = matchingStyles(report);
  const rows = new Map<string, { kind: 'paragraph' | 'character'; sourceRef: string; untrustedName: string;
    role?: string; match: string; reference: string | null; occurrences: number }>();
  for (const segment of article.segments) {
    const sourceRef = paragraphRef(segment);
    const row = rows.get(sourceRef);
    if (row) row.occurrences++;
    else rows.set(sourceRef, { kind: 'paragraph', sourceRef, role: segment.role, occurrences: 1,
      untrustedName: (segment.styleName ?? '').slice(0, 96), ...match('paragraph', segment.styleName) });
  }
  const emphasis = new Set<string>();
  for (const block of ir.blocks) {
    if (block.kind !== 'paragraph') continue;
    for (const run of block.runs) {
      const { bold, italic, underline } = run.formatting;
      const combination = [bold && 'Bold', italic && 'Italic', underline && 'Underline'].filter(Boolean).join('');
      if (combination) emphasis.add(combination[0].toLowerCase() + combination.slice(1));
      const name = run.formatting.characterStyle;
      if (!name) continue;
      const sourceRef = characterRef(name);
      const row = rows.get(sourceRef);
      if (row) row.occurrences++;
      else rows.set(sourceRef, { kind: 'character', sourceRef, occurrences: 1,
        untrustedName: name.slice(0, 96), ...match('character', name) });
    }
  }
  const bindingConfirmed = item.bindingStatus === 'confirmed' && item.targetIssueFileId === report.fileId &&
    Boolean(item.targetStoryId && eligibleStories(report).has(storyRef(report, item.targetStoryId)));
  return {
    fileId: file.fileId, sourceSha256: file.sha256, position, bindingConfirmed, transfer,
    emphasis: [...emphasis], reviewedProperties, blankPositions, styles: [...rows.values()],
    sourceDisposition: compiled.lossReport.overallDisposition,
    sourceBlocks: ir.blocks.length, nativeFitMeasured: false, requiresEditorApproval: true,
  };
}
