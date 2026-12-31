import { reviewWordTransfer, TransferReviewRequired } from './word-template-transfer.ts';
import {
  embeddedObjectLabel,
  isMetadataOnlySpacerBlock,
  projectAgentSafeReconciliationSummary,
  unsupportedBlockLabel,
  type ManuscriptReconciliationReport,
} from '../../packages/docx-core/src/index.ts';
import { createHash } from 'node:crypto';
import {
  ManuscriptReadinessSchema,
  type ManuscriptIssue,
  type ManuscriptReadiness,
} from '../../packages/contracts/src/manuscript-readiness.ts';
import type { StructuredArticle } from '../../packages/contracts/src/r14/docx-content.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import type {
  DocxFidelityBlock,
  DocxFidelityIR,
  DocxFidelityParagraphBlock,
  DocxLossAccountingReport,
  DocxLossFinding,
} from '../../packages/docx-core/src/compiler/ir-types.ts';
import {
  CompositionRefusalError,
  compileArticleForComposition,
} from './compiled-manuscript-composition.ts';
import { bindInboxManuscriptSnapshot } from './agent-inbox-source.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { groupWordFindings } from './production/word-findings.ts';
import type { ProjectRepository } from './repository.ts';

type IssueMap = Map<ManuscriptIssue, ManuscriptReadiness['issues'][number]>;
type CoverageReport = Awaited<ReturnType<typeof compileArticleForComposition>>['coverage'];
type CompiledSource = Awaited<ReturnType<typeof compileArticleForComposition>>;

const TRACKED_COVERAGE_KINDS = new Set([
  'tracked_format',
  'tracked_move',
  'insertion',
  'deletion',
  'deleted_text',
  'deleted_field',
]);

const PARAGRAPH_ARRAY_ISSUES: ReadonlyArray<{
  key: 'noteReferences' | 'media' | 'hyperlinks' | 'fieldReferences';
  issue: ManuscriptIssue;
}> = [
  { key: 'noteReferences', issue: 'note' },
  { key: 'media', issue: 'media' },
  { key: 'hyperlinks', issue: 'hyperlink' },
  { key: 'fieldReferences', issue: 'field' },
];

function isInspectableDocxFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
): file is UploadedFileRecord {
  return Boolean(file && file.projectId === projectId && file.kind === 'docx');
}

export async function inspectProjectManuscript(
  repository: ProjectRepository,
  projectId: string,
  fileId: string,
) {
  const file = repository.getFile(fileId);
  if (!isInspectableDocxFile(file, projectId)) return null;
  const available = file.status === 'parsed' || file.status === 'partially-parsed';
  const bytes = available ? repository.getFileBuffer(fileId) : undefined;
  const article = available ? repository.getArticleByFileId(fileId) : undefined;
  const validBytes = bytes?.length === file.sizeBytes ? bytes : undefined;
  return inspectManuscriptSource(fileId, file.sha256, article, validBytes);
}

export async function inspectProjectManuscriptDetailed(
  repository: ProjectRepository,
  projectId: string,
  fileId: string,
) {
  const file = repository.getFile(fileId);
  if (!isInspectableDocxFile(file, projectId)) return null;
  const available = file.status === 'parsed' || file.status === 'partially-parsed';
  const bytes = available ? repository.getFileBuffer(fileId) : undefined;
  const article = available ? repository.getArticleByFileId(fileId) : undefined;
  const validBytes = bytes?.length === file.sizeBytes ? bytes : undefined;
  const { report, compiled } = await assessSource(fileId, file.sha256, article, validBytes);
  return {
    report,
    reviewGroups: groupWordFindings(report),
    reconciliation: compiled ? projectAgentSafeReconciliationSummary(compiled.reconciliation) : null,
  };
}

function recordIssue(issues: IssueMap, code: ManuscriptIssue, position?: number): void {
  const entry = issues.get(code) ?? { code, count: 0, firstSourcePositions: [] as number[] };
  entry.count++;
  issues.set(code, entry);
  if (!position || entry.firstSourcePositions.length >= 5) return;
  if (!entry.firstSourcePositions.includes(position)) {
    entry.firstSourcePositions.push(position);
  }
}

function buildReadinessResult(params: {
  fileId: string;
  sourceSha256: string;
  status: ManuscriptReadiness['status'];
  sourceBlocks: number | null;
  articleBlocks: number;
  issues: IssueMap;
}): ManuscriptReadiness {
  return ManuscriptReadinessSchema.parse({
    fileId: params.fileId,
    sourceSha256: params.sourceSha256,
    status: params.status,
    scope: 'docx-source-only',
    sourceBlocks: params.sourceBlocks,
    articleBlocks: params.articleBlocks,
    issues: [...params.issues.values()],
  });
}

function matchesSourceIdentity(params: {
  fileId: string;
  sourceSha256: string;
  article: StructuredArticle;
  bytes: Buffer;
}): boolean {
  const { fileId, sourceSha256, article, bytes } = params;
  if (article.sourceFileId !== fileId || sourceSha256 !== article.sourceSha256) return false;
  return createHash('sha256').update(bytes).digest('hex') === sourceSha256;
}

function aggregateCoverageEntry(
  code: ManuscriptIssue,
  findings: CoverageReport['findings'],
): ManuscriptReadiness['issues'][number] {
  const count = findings.reduce((total, finding) => total + finding.count, 0);
  const firstSourcePositions = [...new Set(findings.flatMap((finding) => finding.positions))]
    .sort((a, b) => a - b)
    .slice(0, 5);
  return { code, count, firstSourcePositions };
}

function recordCoverageIssues(issues: IssueMap, coverage: CoverageReport): boolean {
  const tracked = coverage.findings.filter((finding) => TRACKED_COVERAGE_KINDS.has(finding.kind));
  if (tracked.length) {
    issues.set('revision', aggregateCoverageEntry('revision', tracked));
  }
  if (coverage.requiresReview) {
    issues.set('editorial_structure', aggregateCoverageEntry('editorial_structure', coverage.findings));
  }
  return tracked.length > 0;
}

interface VisibleBlockContext<TBlock extends DocxFidelityBlock = DocxFidelityBlock> {
  block: TBlock;
  segment: StructuredArticle['segments'][number] | undefined;
  position: number;
  hasTrackedCoverage: boolean;
  issues: IssueMap;
}

function hasParagraphRevisions(block: DocxFidelityParagraphBlock): boolean {
  return block.revisions.length > 0 || block.runs.some((run) => run.revision != null);
}

function matchesObjectLabel(block: DocxFidelityParagraphBlock, segment: VisibleBlockContext['segment']) {
  if (!segment || segment.charCount !== 0 || block.text !== '' || block.runs.length) return false;
  if (block.media.length && segment.text === embeddedObjectLabel) return true;
  const tag = segment.styleName;
  return (
    segment.role === 'unsupported' &&
    segment.preservationStatus === 'unsupported' &&
    !!tag &&
    /^w:bookmark(Start|End)$/.test(tag) &&
    block.unsupportedConstructs.includes(tag) &&
    segment.unsupportedFormattingFlags.includes(tag) &&
    segment.text === unsupportedBlockLabel(tag)
  );
}

function recordParagraphIssues(ctx: VisibleBlockContext<DocxFidelityParagraphBlock>): void {
  const { block, segment, position, hasTrackedCoverage, issues } = ctx;
  if (block.text !== segment?.text && !matchesObjectLabel(block, segment)) {
    recordIssue(issues, 'paragraph_alignment', position);
  }
  for (const { key, issue } of PARAGRAPH_ARRAY_ISSUES) {
    if (block[key].length) recordIssue(issues, issue, position);
  }
  if (!hasTrackedCoverage && hasParagraphRevisions(block)) recordIssue(issues, 'revision', position);
  if (block.classification === 'unsupported') recordIssue(issues, 'unsupported_content', position);
}

function inspectVisibleBlock(ctx: VisibleBlockContext): void {
  const { block, position, issues } = ctx;
  if (block.kind === 'table') {
    recordIssue(issues, 'table', position);
    return;
  }
  if (block.kind !== 'paragraph') {
    recordIssue(issues, 'unsupported_content', position);
    return;
  }
  recordParagraphIssues({ ...ctx, block });
}

export function isReviewSpacer(block: DocxFidelityBlock): boolean {
  return isMetadataOnlySpacerBlock(block);
}

function nonDocumentPartIssueCode(sourcePart: string): ManuscriptIssue {
  if (/^word\/header\d*\.xml$/i.test(sourcePart)) return 'header_text';
  if (/^word\/footer\d*\.xml$/i.test(sourcePart)) return 'footer_text';
  return 'other_part_text';
}

function inspectCompiledBlocks(params: {
  ir: DocxFidelityIR;
  article: StructuredArticle;
  hasTrackedCoverage: boolean;
  issues: IssueMap;
}): Map<string, number> {
  const { ir, article, hasTrackedCoverage, issues } = params;
  const positions = new Map<string, number>();
  const body = article.segments.filter((s) => s.role !== 'footnote' && s.role !== 'endnote');
  if (body.length !== article.segments.length && !hasIrNotes(ir)) recordIssue(issues, 'paragraph_alignment');
  let projected = 0;
  for (const [index, block] of ir.blocks.entries()) {
    const position = index + 1;
    positions.set(block.id, position);
    if (block.sourcePart !== 'word/document.xml') {
      recordIssue(issues, nonDocumentPartIssueCode(block.sourcePart), position);
      continue;
    }
    if (block.unsupportedConstructs.some((c) => /^(?:[^:]+:)?AlternateContent$/.test(c))) {
      recordIssue(issues, 'alternate_content', position);
    }
    if (block.unsupportedConstructs.some((c) => /^(?:unhandled-word-element:)?w:bookmark(Start|End)$/.test(c))) {
      recordIssue(issues, 'bookmark', position);
    }
    if (isReviewSpacer(block)) {
      recordIssue(issues, 'blank_paragraph', position);
      continue;
    }
    inspectVisibleBlock({ block, segment: body[projected++], position, hasTrackedCoverage, issues });
  }
  if (!projected) recordIssue(issues, 'empty_manuscript');
  if (projected !== body.length) recordIssue(issues, 'paragraph_alignment');
  return positions;
}

function hasIrNotes(ir: DocxFidelityIR): boolean {
  if (ir.notes.references.length || ir.notes.definitions.length) return true;
  return Boolean(ir.accounting.footnoteCount || ir.accounting.endnoteCount);
}

function hasIrMedia(ir: DocxFidelityIR): boolean {
  return Boolean(ir.mediaLibrary.assets.length || ir.accounting.mediaAssetCount);
}

function recordDocumentAccountingIssues(ir: DocxFidelityIR, issues: IssueMap): void {
  const checks: ReadonlyArray<[ManuscriptIssue, boolean]> = [
    ['note', hasIrNotes(ir)],
    ['media', hasIrMedia(ir)],
    ['table', Boolean(ir.accounting.tableBlocks)],
  ];
  for (const [code, present] of checks) {
    if (present && !issues.has(code)) recordIssue(issues, code);
  }
}

function isCharacterStyleFinding(finding: DocxLossFinding): boolean {
  if (finding.disposition !== 'review-required') return false;
  return (
    finding.construct.startsWith('character-style:') ||
    finding.construct.startsWith('character-style-not-representable-in-native-placement:')
  );
}

function classifyLossFinding(finding: DocxLossFinding): ManuscriptIssue {
  if (isCharacterStyleFinding(finding)) return 'character_style';
  const kind = finding.construct.split(':', 1)[0];
  if (kind === 'paragraph-property') return 'paragraph_property';
  if (kind === 'run-property') return 'run_property';
  return finding.disposition === 'unsupported' ? 'unsupported_content' : 'review_required';
}

function recordLossReportIssues(params: {
  lossReport: DocxLossAccountingReport;
  ir: DocxFidelityIR;
  positions: ReadonlyMap<string, number>;
  issues: IssueMap;
}): void {
  const { lossReport, ir, positions, issues } = params;
  for (const finding of lossReport.findings) {
    if (finding.disposition === 'supported') continue;
    const position = finding.blockId ? positions.get(finding.blockId) : undefined;
    recordIssue(issues, classifyLossFinding(finding), position);
  }
  const hasUnsupported =
    Boolean(ir.accounting.unsupportedBlocks) || lossReport.overallDisposition === 'unsupported';
  if (hasUnsupported && !issues.has('unsupported_content')) {
    recordIssue(issues, 'unsupported_content');
  }
}

function recordReconciliationIssues(reconciliation: ManuscriptReconciliationReport, issues: IssueMap): void {
  if (reconciliation.unexplainedBlockCount > 0 && !issues.has('paragraph_alignment')) {
    recordIssue(issues, 'paragraph_alignment');
  }
  if ((!reconciliation.surrogatePairSafe || !reconciliation.combiningMarkBoundarySafe) && !issues.has('paragraph_alignment')) {
    recordIssue(issues, 'paragraph_alignment');
  }
}

function resolveReadinessStatus(
  issues: IssueMap,
  overallDisposition: DocxLossAccountingReport['overallDisposition'],
  reconciliation: ManuscriptReconciliationReport,
): ManuscriptReadiness['status'] {
  const hasBlockingIssue = [...issues.keys()].some(
    (code) => code !== 'character_style' && code !== 'blank_paragraph',
  );
  if (hasBlockingIssue || reconciliation.unexplainedBlockCount > 0) return 'blocked';
  return issues.size || overallDisposition === 'review-required' || reconciliation.blockDelivery
    ? 'review'
    : 'awaiting_layout';
}

async function compileAndAssessManuscript(params: {
  article: StructuredArticle;
  bytes: Buffer;
  sourceSha256: string;
  issues: IssueMap;
}): Promise<{ status: ManuscriptReadiness['status']; sourceBlocks: number | null; compiled?: CompiledSource }> {
  const { article, bytes, sourceSha256, issues } = params;
  const seen = new Set<string>();
  for (const [index, segment] of article.segments.entries()) {
    if (segment.orderIndex !== index || seen.has(segment.sourceBlockId)) {
      recordIssue(issues, 'identity_mismatch');
      return { status: 'blocked', sourceBlocks: null };
    }
    seen.add(segment.sourceBlockId);
  }
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const { compilation: { ir }, lossReport, coverage, reconciliation } = compiled;
  if (lossReport.sourceSha256 !== sourceSha256 || ir.fingerprints.sourceBytesSha256 !== sourceSha256) {
    recordIssue(issues, 'identity_mismatch');
    return { status: 'unavailable', sourceBlocks: null };
  }
  const hasTrackedCoverage = recordCoverageIssues(issues, coverage);
  const positions = inspectCompiledBlocks({ ir, article, hasTrackedCoverage, issues });
  recordDocumentAccountingIssues(ir, issues);
  recordLossReportIssues({ lossReport, ir, positions, issues });
  recordReconciliationIssues(reconciliation, issues);
  return {
    status: resolveReadinessStatus(issues, lossReport.overallDisposition, reconciliation),
    sourceBlocks: ir.blocks.length,
    compiled,
  };
}

function resolveCompileErrorStatus(error: unknown, issues: IssueMap): ManuscriptReadiness['status'] {
  if (error instanceof CompositionRefusalError && error.refusalCode === 'EMPTY_MANUSCRIPT') {
    recordIssue(issues, 'empty_manuscript');
    return 'blocked';
  }
  recordIssue(issues, 'compiler_error');
  return 'unavailable';
}

async function assessSource(
  fileId: string,
  sourceSha256: string,
  article?: StructuredArticle,
  bytes?: Buffer,
): Promise<{ report: ManuscriptReadiness; compiled?: CompiledSource }> {
  const issues: IssueMap = new Map();
  const articleBlocks = article?.segments.length ?? 0;
  const finish = (status: ManuscriptReadiness['status'], sourceBlocks: number | null = null) =>
    buildReadinessResult({ fileId, sourceSha256, status, sourceBlocks, articleBlocks, issues });

  if (!bytes || !article) {
    recordIssue(issues, 'source_unavailable');
    return { report: finish('unavailable') };
  }
  if (!matchesSourceIdentity({ fileId, sourceSha256, article, bytes })) {
    recordIssue(issues, 'identity_mismatch');
    return { report: finish('unavailable') };
  }

  try {
    const assessed = await compileAndAssessManuscript({ article, bytes, sourceSha256, issues });
    return { report: finish(assessed.status, assessed.sourceBlocks), compiled: assessed.compiled };
  } catch (error) {
    return { report: finish(resolveCompileErrorStatus(error, issues)) };
  }
}

export async function inspectManuscriptSource(...input: Parameters<typeof assessSource>) {
  return (await assessSource(...input)).report;
}

const reviewAction: Record<TransferReviewRequired['reason'] | 'editorial_structure', string> = {
  section_layout: 'Word bölüm sonlarını, sütunları ve okuma sırasını inceleyin.',
  text_direction: 'Word’de yazı yönünü, noktalama ve sayıların sırasını inceleyin.',
  word_structure: 'Şablonun karşılayamadığı Word öğelerini kaynak kopyada inceleyin.',
  complex_script_format: 'Farklı yazı sistemleri için kalın ve italik ayarlarını inceleyin.',
  bookmark: 'Yer imlerinin kapsadığı metni ve bağlantılarını inceleyin.',
  property: 'Paragraf ve karakter biçimlerini kaynak kopyada inceleyin.',
  loss_accounting: 'Aktarımda korunamayan öğeleri kayıp raporunda inceleyin.',
  paragraph_identity: 'Kaynakla aktarım arasındaki metin ve paragraf sırası farklarını inceleyin.',
  editorial_structure: 'Dipnot, tablo ve diğer editoryal öğeler için bulguları inceleyin.',
};

async function buildTemplatePreview(params: {
  report: ManuscriptReadiness;
  compiled: CompiledSource | undefined;
  article: StructuredArticle;
  bytes: Buffer;
  findingOffset: number;
}) {
  const { report, compiled, article, bytes, findingOffset } = params;
  if (!compiled || report.status === 'unavailable') return { state: 'unavailable' as const, approved: false as const };
  if (compiled.coverage.requiresReview) {
    const { findings } = compiled.coverage;
    const end = findingOffset + 8;
    return {
      state: 'held' as const,
      reason: 'editorial_structure' as const,
      nextAction: reviewAction.editorial_structure,
      structure: {
        total: findings.length,
        nextOffset: end < findings.length ? end : null,
        items: findings.slice(findingOffset, end).map(({ kind, part, count, positions }) => ({
          kind,
          part,
          count,
          firstSourcePositions: positions.slice(0, 5),
        })),
      },
      approved: false as const,
    };
  }
  try {
    const transfer = await reviewWordTransfer(
      article,
      bytes,
      compiled.compilation,
      compiled.lossReportDigest,
      null,
      true,
    );
    return {
      state: 'preview-only' as const,
      spacers: transfer.blankPositions.length,
      formattingDecisions: transfer.properties.length,
      approved: false as const,
    };
  } catch (error) {
    return error instanceof TransferReviewRequired
      ? { state: 'held' as const, reason: error.reason, nextAction: reviewAction[error.reason], approved: false as const }
      : { state: 'unavailable' as const, approved: false as const };
  }
}

export async function inspectInboxManuscript(
  fileId: string,
  sha: string,
  article: StructuredArticle,
  bytes: Buffer,
  findingOffset = 0,
  options?: { snapshot?: string },
) {
  const { report, compiled } = await assessSource(fileId, sha, article, bytes);
  const templatePreview = await buildTemplatePreview({ report, compiled, article, bytes, findingOffset });
  const reviewGroups = groupWordFindings(report);
  const reconciliation = compiled ? projectAgentSafeReconciliationSummary(compiled.reconciliation) : null;
  const snapshotAnchor = options?.snapshot
    ? bindInboxManuscriptSnapshot(options.snapshot, fileId, report.sourceSha256)
    : null;
  const inspectionDigest = fingerprint([
    snapshotAnchor?.bindingDigest ?? null,
    fileId,
    report.sourceSha256,
    report.status,
    report.sourceBlocks,
    reviewGroups,
    reconciliation?.reconciliationDigest ?? null,
  ]);
  return {
    ...report,
    reviewGroups,
    reconciliation,
    snapshotBinding: {
      snapshot: snapshotAnchor?.snapshot ?? null,
      bindingDigest: snapshotAnchor?.bindingDigest ?? null,
      sourceSha256: report.sourceSha256,
      reconciliationDigest: reconciliation?.reconciliationDigest ?? null,
      inspectionDigest,
    },
    templatePreview,
  };
}

export async function summarizeInboxManuscript(
  fileId: string,
  sha: string,
  article: StructuredArticle,
  bytes: Buffer,
  snapshot: string,
) {
  const inspection = await inspectInboxManuscript(fileId, sha, article, bytes, 0, { snapshot });
  const { structure, ...preview } = inspection.templatePreview as {
    structure?: { total: number };
    state: string;
    approved: boolean;
    reason?: string;
    nextAction?: string;
    spacers?: number;
    formattingDecisions?: number;
  };
  return {
    reference: inspection.fileId,
    sha256: inspection.sourceSha256,
    status: inspection.status,
    blocks: inspection.sourceBlocks,
    groups: inspection.reviewGroups.map((g) => g.group),
    reconciliation: inspection.reconciliation,
    snapshotBinding: inspection.snapshotBinding,
    preview: structure ? { ...preview, structureCount: structure.total } : preview,
  };
}
