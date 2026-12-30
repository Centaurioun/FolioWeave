import { createHash } from 'node:crypto';
import { ManuscriptReadinessSchema, type ManuscriptIssue, type ManuscriptReadiness } from '../../packages/contracts/src/manuscript-readiness.ts';
import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import { CompositionRefusalError, compileArticleForComposition, hasCompiledBlockContent } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

export async function inspectProjectManuscript(repository: ProjectRepository, projectId: string, fileId: string) {
  const file = repository.getFile(fileId);
  if (!file || file.projectId !== projectId || file.kind !== 'docx') return null;
  const available = file.status === 'parsed' || file.status === 'partially-parsed';
  const bytes = available ? repository.getFileBuffer(fileId) : undefined;
  const article = available ? repository.getArticleByFileId(fileId) : undefined;
  return inspectManuscriptSource(fileId, file.sha256, article,
    bytes?.length === file.sizeBytes ? bytes : undefined);
}

// Never expose author text, XML names, paths, compiler exceptions or style values to an agent.
export async function inspectManuscriptSource(
  fileId: string, sourceSha256: string, article?: StructuredArticle, bytes?: Buffer,
): Promise<ManuscriptReadiness> {
  const issues = new Map<ManuscriptIssue, ManuscriptReadiness['issues'][number]>();
  let sourceBlocks: number | null = null;
  function add(code: ManuscriptIssue, position?: number) {
    const entry = issues.get(code) ?? { code, count: 0, firstSourcePositions: [] as number[] };
    entry.count++;
    if (position && entry.firstSourcePositions.length < 5 && !entry.firstSourcePositions.includes(position)) {
      entry.firstSourcePositions.push(position);
    }
    issues.set(code, entry);
  }
  function finish(status: ManuscriptReadiness['status']) {
    return ManuscriptReadinessSchema.parse({
      fileId, sourceSha256, status, scope: 'docx-source-only', sourceBlocks,
      articleBlocks: article?.segments.length ?? 0, issues: [...issues.values()],
    });
  }
  if (!bytes || !article) {
    add('source_unavailable');
    return finish('unavailable');
  }
  if (article.sourceFileId !== fileId || sourceSha256 !== article.sourceSha256 ||
      createHash('sha256').update(bytes).digest('hex') !== sourceSha256) {
    add('identity_mismatch');
    return finish('unavailable');
  }

  try {
    const { compilation: { ir }, lossReport, coverage } = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
    if (lossReport.sourceSha256 !== sourceSha256 || ir.fingerprints.sourceBytesSha256 !== sourceSha256) {
      add('identity_mismatch');
      return finish('unavailable');
    }
    sourceBlocks = ir.blocks.length;
    // A deletion-only paragraph may have no visible compiled content.
    const tracked=coverage.findings.filter(f=>['tracked_format','tracked_move','insertion','deletion','deleted_text','deleted_field'].includes(f.kind));
    if(tracked.length) issues.set('revision',{code:'revision',count:tracked.reduce((n,f)=>n+f.count,0),
      firstSourcePositions:[...new Set(tracked.flatMap(f=>f.positions))].sort((a,b)=>a-b).slice(0,5)});
    if (coverage.requiresReview) {
      issues.set('editorial_structure', { code: 'editorial_structure',
        count: coverage.findings.reduce((n, f) => n + f.count, 0),
        firstSourcePositions: [...new Set(coverage.findings.flatMap(f => f.positions))].sort((a,b) => a-b).slice(0,5) });
    }
    const positions = new Map<string, number>();
    let projected = 0;
    for (const [index, block] of ir.blocks.entries()) {
      const position = index + 1;
      positions.set(block.id, position);
      if (!hasCompiledBlockContent(block)) {
        add('blank_paragraph', position);
        continue;
      }
      const segment = article.segments[projected++];
      if (block.kind === 'table') add('table', position);
      else if (block.kind !== 'paragraph') add('unsupported_content', position);
      else {
        if (!segment || block.text !== segment.text) add('paragraph_alignment', position);
        if (block.noteReferences.length) add('note', position);
        if (block.media.length) add('media', position);
        if (block.hyperlinks.length) add('hyperlink', position);
        if (block.fieldReferences.length) add('field', position);
        if (!tracked.length && (block.revisions.length || block.runs.some(run => run.revision != null))) add('revision', position);
        if (block.classification === 'unsupported') add('unsupported_content', position);
      }
    }
    if (!projected) add('empty_manuscript');
    if (projected !== article.segments.length) add('paragraph_alignment');
    if (!issues.has('note') && (ir.notes.references.length || ir.notes.definitions.length ||
        ir.accounting.footnoteCount || ir.accounting.endnoteCount)) add('note');
    if (!issues.has('media') && (ir.mediaLibrary.assets.length || ir.accounting.mediaAssetCount)) add('media');
    if (!issues.has('table') && ir.accounting.tableBlocks) add('table');
    for (const finding of lossReport.findings) {
      if (finding.disposition === 'supported') continue;
      const position = finding.blockId ? positions.get(finding.blockId) : undefined;
      const kind = finding.construct.split(':', 1)[0];
      if (finding.disposition === 'review-required' &&
          (finding.construct.startsWith('character-style:') ||
           finding.construct.startsWith('character-style-not-representable-in-native-placement:'))) {
        add('character_style', position);
      } else if (kind === 'paragraph-property') add('paragraph_property', position);
      else if (kind === 'run-property') add('run_property', position);
      else add(finding.disposition === 'unsupported' ? 'unsupported_content' : 'review_required', position);
    }
    if ((ir.accounting.unsupportedBlocks || lossReport.overallDisposition === 'unsupported') &&
        !issues.has('unsupported_content')) add('unsupported_content');
    if ([...issues.keys()].some(code => code !== 'character_style' && code !== 'blank_paragraph')) {
      return finish('blocked');
    }
    return finish(issues.size || lossReport.overallDisposition === 'review-required' ? 'review' : 'awaiting_layout');
  } catch (error) {
    if (error instanceof CompositionRefusalError && error.refusalCode==='EMPTY_MANUSCRIPT') {
      add('empty_manuscript');
      return finish('blocked');
    }
    add('compiler_error');
    return finish('unavailable');
  }
}
