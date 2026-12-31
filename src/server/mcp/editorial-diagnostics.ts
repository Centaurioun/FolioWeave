import { ReturnedIdmlSelection, returnedIdmlReview } from '../returned-idml-review.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isIssueCompositionRecordComplete, IssueCompositionRecordV2Schema } from '../../../packages/contracts/src/r14/issue-composition.ts';
import { SafeIssuePlanIdSchema } from '../../../packages/contracts/src/r14/issue-plan.ts';
import { ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import type { ProjectRepository } from '../repository.ts';
import { isReviewSpacer } from '../manuscript-readiness.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { sourceForPlan } from '../agent-layout.ts';

const hints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const page = { offset: z.number().int().min(0).max(1000000).default(0), expectedSnapshot: ProposalHash.optional() };
const properties = new Set([
  'spacing', 'ind', 'jc', 'tabs', 'numPr', 'keepNext', 'keepLines', 'pageBreakBefore',
  'widowControl', 'pBdr', 'rPr', 'sectPr', 'contextualSpacing', 'bidi', 'outlineLvl',
  'rFonts', 'sz', 'szCs', 'lang', 'color', 'highlight', 'vertAlign', 'strike', 'dstrike',
  'caps', 'smallCaps', 'vanish', 'rtl', 'shd', 'noProof', 'bCs', 'iCs', 'kern', 'position',
  'bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd', 'proofErr', 'sdt',
]);
const families = new Set([
  'paragraph-property', 'run-property', 'unhandled-word-element', 'rendered-page-break-hint',
  'footnote-reference', 'endnote-reference', 'embedded-image-reference', 'character-style',
  'run-formatting-explicit-off-toggle', 'unmodeled-package-part', 'note', 'media', 'field', 'hyperlink',
  'character-style-not-representable-in-native-placement',
]);
function publicFinding(value: string) {
  const [kind, ...rest] = value.split(':');
  const property = rest.at(-1);
  return { kind: families.has(kind) ? kind : 'other',
    property: property && properties.has(property) ? property : null };
}
function send(value: unknown, isError = false) {
  return { isError, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export function registerEditorialDiagnostics(server: McpServer, read: () => Promise<ProjectRepository>) {
  server.registerTool('compare_returned_idml', {
    title: 'Compare an imported IDML story with a planned Word article',
    description: 'Select a visible story using a reference from inspect_layout_targets. Compare exact paragraph positions after mapping Word line breaks to IDML. Positions are one-based. An insertion may shift all following comparisons. No prose returned. A text match does not establish visual fit, style fidelity or editorial approval.',
    annotations: hints, inputSchema: ReturnedIdmlSelection.extend(page),
  }, async input => {
    try {
      const { offset, expectedSnapshot, ...selection } = input;
      const { differences, ...summary } = await returnedIdmlReview(await read(), selection);
      const snapshot = fingerprint([selection, summary, differences]);
      if ((offset || expectedSnapshot) && snapshot !== expectedSnapshot) return send('RESTART_PAGINATION', true);
      const end = offset + 20;
      return send({ ...summary, snapshot, totalDifferences: differences.length,
        nextOffset: end < differences.length ? end : null, items: differences.slice(offset, end) });
    } catch { return send('IDML_COMPARISON_UNAVAILABLE', true); }
  });
  server.registerTool('get_manuscript_findings', {
    title: 'Locate Word fidelity findings',
    description: 'Read source-block positions and Word property categories. No manuscript excerpts or document paths. Positions count all original blocks including blank paragraphs. Unlocated findings have a null position.',
    annotations: hints, inputSchema: z.object({
      projectId: ProposalId, fileId: ProposalId, sourceSha256: ProposalHash, ...page,
    }).strict(),
  }, async input => {
    try {
      const repo = await read();
      const selected = repo.getArticleByFileId(input.fileId);
      if (!selected || selected.sourceSha256 !== input.sourceSha256) return send('SOURCE_CHANGED', true);
      const { article, bytes } = sourceForPlan(repo, input.projectId, selected.articleId);
      const { compilation: { ir }, lossReport, lossReportDigest } = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
      const snapshot = fingerprint([input.projectId, input.fileId, input.sourceSha256, lossReportDigest]);
      if ((input.offset || input.expectedSnapshot) && input.expectedSnapshot !== snapshot) return send('RESTART_PAGINATION', true);
      const byBlock = new Map<string, number>(), byPath = new Map<string, number>();
      const rows = new Map<string, { position: number | null; kind: string; property: string | null; disposition: string }>();
      for (const [index, block] of ir.blocks.entries()) {
        byBlock.set(block.id, index + 1);
        byPath.set(block.sourcePath, index + 1);
        if (isReviewSpacer(block)) rows.set('blank-' + index, {
          position: index + 1, kind: 'blank-paragraph', property: null, disposition: 'review-required',
        });
      }
      for (const item of lossReport.findings) {
        if (item.disposition === 'supported') continue;
        const position = (item.blockId ? byBlock.get(item.blockId) : undefined) ?? byPath.get(item.sourcePath) ?? null;
        const row = { position, ...publicFinding(item.construct), disposition: item.disposition };
        rows.set(JSON.stringify(row), row);
      }
      const end = input.offset + 30;
      return send({
        snapshot, disposition: lossReport.overallDisposition, sourceBlocks: ir.blocks.length,
        totalDistinctFindings: rows.size, nextOffset: end < rows.size ? end : null,
        items: [...rows.values()].slice(input.offset, end),
      });
    } catch { return send('SOURCE_FINDINGS_UNAVAILABLE', true); }
  });

  server.registerTool('list_issue_outputs', {
    title: 'Locate structural issue derivatives',
    description: 'Saved composition records only. A completed record is not a current artifact-integrity check. Open through FolioWeave for verified downloads. No native rendering or print approval is inferred.',
    annotations: hints, inputSchema: z.object({ projectId: ProposalId, planId: SafeIssuePlanIdSchema, ...page }).strict(),
  }, async input => {
    try {
      const repo = await read();
      const plan = repo.getIssuePlan(input.planId);
      if (!plan || plan.projectId !== input.projectId) return send('PLAN_NOT_FOUND', true);
      const rows = repo.listIssueCompositions(input.projectId)
        .flatMap(record => {
          const parsed = IssueCompositionRecordV2Schema.safeParse(record);
          if (!parsed.success || parsed.data.planId !== input.planId || parsed.data.projectId !== input.projectId) return [];
          const data = parsed.data;
          const complete = isIssueCompositionRecordComplete(data);
          return [{
            compositionId: ProposalId.parse(data.compositionId), version: data.planVersion,
            matchesCurrentPlan: data.planVersion === plan.version, lifecycle: data.lifecycleStatus,
            articles: data.articles.length, structuralCompletionRecorded: complete,
            derivativeSha256: complete ? data.derivativeSha256 : null,
            warnings: data.warnings.length, nativeLayoutVerified: false, overset: 'not-measured',
          }];
        });
      const snapshot = fingerprint([input.projectId, input.planId, plan.version, rows]);
      if ((input.offset || input.expectedSnapshot) && input.expectedSnapshot !== snapshot) return send('RESTART_PAGINATION', true);
      const end = input.offset + 15;
      return send({ snapshot, total: rows.length, nextOffset: end < rows.length ? end : null,
        items: rows.slice(input.offset, end), currentVersion: plan.version, legacyRecordsExcluded: true });
    } catch { return send('OUTPUT_RECORDS_UNAVAILABLE', true); }
  });
}
