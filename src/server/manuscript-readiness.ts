import { reviewWordTransfer, TransferReviewRequired } from './word-template-transfer.ts';
import { embeddedObjectLabel, unsupportedBlockLabel } from '../../packages/docx-core/src/index.ts';
import { createHash } from 'node:crypto';
import {
  ManuscriptReadinessSchema,
  type ManuscriptIssue,
  type ManuscriptReadiness,
} from '../../packages/contracts/src/manuscript-readiness.ts';
import type { StructuredArticle, UploadedFileRecord } from '../../packages/contracts/src/index.ts';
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
  hasCompiledBlockContent,
} from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

type IssueMap = Map<ManuscriptIssue, ManuscriptReadiness['issues'][number]>;
type CoverageReport = Awaited<ReturnType<typeof compileArticleForComposition>>['coverage'];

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
  if (!file) return false;
  if (file.projectId !== projectId) return false;
  return file.kind === 'docx';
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
  if (article.sourceFileId !== fileId) return false;
  if (sourceSha256 !== article.sourceSha256) return false;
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
  // A deletion-only paragraph may have no visible compiled content.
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

// Display labels have no authored characters. Require independent compiler
// evidence and keep the object on hold. Never strip labels from source text.
function matchesObjectLabel(block: DocxFidelityParagraphBlock, segment: VisibleBlockContext['segment']) {
  if (!segment || segment.charCount !== 0 || block.text !== '' || block.runs.length) return false;
  if (block.media.length && segment.text === embeddedObjectLabel) return true;
  const tag = segment.styleName;
  return segment.role === 'unsupported' && segment.preservationStatus === 'unsupported' &&
    !!tag && /^w:bookmark(Start|End)$/.test(tag) && block.unsupportedConstructs.includes(tag) &&
    segment.unsupportedFormattingFlags.includes(tag) && segment.text === unsupportedBlockLabel(tag);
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

export function isReviewSpacer(block: DocxFidelityBlock) {
  // A paragraph mark can carry formatting without consuming a source segment.
  // Retain its original position and loss findings for reviewed spacer placement.
  const markOnly = block.kind === 'paragraph' && block.text === '' && !block.runs.length &&
    !block.revisions.length && !block.media.length && !block.noteReferences.length &&
    !block.hyperlinks.length && !block.fieldReferences.length && block.classification !== 'unsupported' &&
    block.unsupportedConstructs.every(c => c.startsWith('paragraph-property:') ||
      c.startsWith('run-property:') || /^unhandled-word-element:w:bookmark(Start|End)$/.test(c));
  return markOnly || !hasCompiledBlockContent(block);
}

function inspectCompiledBlocks(params: {
  ir: DocxFidelityIR;
  article: StructuredArticle;
  hasTrackedCoverage: boolean;
  issues: IssueMap;
}): Map<string, number> {
  const { ir, article, hasTrackedCoverage, issues } = params;
  const positions = new Map<string, number>();
  // The parser emits notes as separate segments. The compiler accounts for them
  // through ir.notes. Keep the note hold without shifting every subsequent paragraph.
  const body = article.segments.filter(s => s.role !== 'footnote' && s.role !== 'endnote');
  if (body.length !== article.segments.length && !hasIrNotes(ir)) recordIssue(issues, 'paragraph_alignment');
  let projected = 0;
  for (const [index, block] of ir.blocks.entries()) {
    const position = index + 1;
    positions.set(block.id, position);
    // Extra package text is evidence, not a body segment. Keep it on hold even
    // when the body is otherwise a character-for-character match.
    if (block.sourcePart !== 'word/document.xml') {
      const code = /^word\/header\d*\.xml$/i.test(block.sourcePart) ? 'header_text'
        : /^word\/footer\d*\.xml$/i.test(block.sourcePart) ? 'footer_text' : 'other_part_text';
      recordIssue(issues, code, position);
      continue;
    }
    if (block.unsupportedConstructs.some(c => /^(?:[^:]+:)?AlternateContent$/.test(c))) {
      recordIssue(issues, 'alternate_content', position);
    }
    if (block.unsupportedConstructs.some(c => /^(?:unhandled-word-element:)?w:bookmark(Start|End)$/.test(c))) {
      recordIssue(issues, 'bookmark', position);
    }
    if (isReviewSpacer(block)) {
      recordIssue(issues, 'blank_paragraph', position);
      continue;
    }
    inspectVisibleBlock({
      block,
      segment: body[projected++],
      position,
      hasTrackedCoverage,
      issues,
    });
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

function resolveReadinessStatus(
  issues: IssueMap,
  overallDisposition: DocxLossAccountingReport['overallDisposition'],
): ManuscriptReadiness['status'] {
  const hasBlockingIssue = [...issues.keys()].some(
    (code) => code !== 'character_style' && code !== 'blank_paragraph',
  );
  if (hasBlockingIssue) return 'blocked';
  return issues.size || overallDisposition === 'review-required' ? 'review' : 'awaiting_layout';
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
  const compiled = await compileArticleForComposition({
    article,
    sourceDocxBytes: bytes,
  });
  const { compilation: { ir }, lossReport, coverage } = compiled;
  if (lossReport.sourceSha256 !== sourceSha256 || ir.fingerprints.sourceBytesSha256 !== sourceSha256) {
    recordIssue(issues, 'identity_mismatch');
    return { status: 'unavailable', sourceBlocks: null };
  }
  const hasTrackedCoverage = recordCoverageIssues(issues, coverage);
  const positions = inspectCompiledBlocks({ ir, article, hasTrackedCoverage, issues });
  recordDocumentAccountingIssues(ir, issues);
  recordLossReportIssues({ lossReport, ir, positions, issues });
  return {
    status: resolveReadinessStatus(issues, lossReport.overallDisposition),
    sourceBlocks: ir.blocks.length, compiled,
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

// Never expose author text, XML names, paths, compiler exceptions or style values to an agent.
type CompiledSource = Awaited<ReturnType<typeof compileArticleForComposition>>;

async function assessSource(
  fileId: string,
  sourceSha256: string,
  article?: StructuredArticle,
  bytes?: Buffer,
): Promise<{report: ManuscriptReadiness; compiled?: CompiledSource}> {
  const issues: IssueMap = new Map();
  const articleBlocks = article?.segments.length ?? 0;
  const finish = (status: ManuscriptReadiness['status'], sourceBlocks: number | null = null) =>
    buildReadinessResult({ fileId, sourceSha256, status, sourceBlocks, articleBlocks, issues });

  if (!bytes || !article) {
    recordIssue(issues, 'source_unavailable');
    return {report: finish('unavailable')};
  }
  if (!matchesSourceIdentity({ fileId, sourceSha256, article, bytes })) {
    recordIssue(issues, 'identity_mismatch');
    return {report: finish('unavailable')};
  }

  try {
    const assessed = await compileAndAssessManuscript({ article, bytes, sourceSha256, issues });
    return {report: finish(assessed.status, assessed.sourceBlocks), compiled: assessed.compiled};
  } catch (error) {
    return {report: finish(resolveCompileErrorStatus(error, issues))};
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

export async function inspectInboxManuscript(fileId: string, sha: string, article: StructuredArticle, bytes: Buffer, findingOffset = 0) {
  const { report, compiled } = await assessSource(fileId, sha, article, bytes);
  const preview = async () => {
    if (!compiled || report.status === 'unavailable') return { state: 'unavailable' };
    if (compiled.coverage.requiresReview) {
      const { findings } = compiled.coverage;
      const end = findingOffset + 8;
      return {
        state: 'held', reason: 'editorial_structure', nextAction: reviewAction.editorial_structure,
        structure: {
          total: findings.length,
          nextOffset: end < findings.length ? end : null,
          items: findings.slice(findingOffset, end).map(({ kind, part, count, positions }) => ({
            kind, part, count, firstSourcePositions: positions.slice(0, 5),
          })),
        },
      };
    }
    try {
      const transfer = await reviewWordTransfer(article, bytes, compiled.compilation,
        compiled.lossReportDigest, null, true);
      return { state: 'preview-only', spacers: transfer.blankPositions.length,
        formattingDecisions: transfer.properties.length };
    } catch (error) {
      return error instanceof TransferReviewRequired
        ? { state: 'held', reason: error.reason, nextAction: reviewAction[error.reason] } : { state: 'unavailable' };
    }
  };
  return { ...report, templatePreview: { ...await preview(), approved: false } };
}
