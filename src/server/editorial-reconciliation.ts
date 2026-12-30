import { createHash } from 'node:crypto';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import type { ValidatedArchiveSession } from '../../packages/idml-core/src/index.ts';
import type { ValidatedCompiledArticle } from './compiled-manuscript-composition.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asIdml = (text: string) => text.replace(/\r\n?|\n/g, '\u2028');

function styleSpans(p: ValidatedCompiledArticle['paragraphs'][number]) {
  const spans: Array<{ end: number; style: string | null }> = [];
  let end = 0;
  for (const run of p.characterRuns?.length ? p.characterRuns : [p]) {
    if (!run.text.length) continue;
    const style = run.characterStyleId ?? null;
    end += asIdml(run.text).length;
    const previous = spans.at(-1);
    if (previous && previous.style === style) previous.end = end;
    else spans.push({ end, style });
  }
  return spans;
}

export function reconcileEditorialContent(compiled: ValidatedCompiledArticle[], output: ValidatedArchiveSession) {
  const used = new Set<string>();
  const articles = compiled.map(article => {
    const targets = output.storiesById.get(article.targetStoryId);
    if (!targets || targets.length !== 1 || !targets[0].isActive || used.has(article.targetStoryId)) {
      throw new Error('EDITORIAL_TARGET_UNRESOLVED');
    }
    used.add(article.targetStoryId);
    const entry = output.entries.get(targets[0].filePath);
    if (!entry) throw new Error('EDITORIAL_TARGET_MISSING');
    const paragraphs = extractStoryParagraphsFromXml(entry.buffer.toString('utf8'));
    const blocks = article.compilation.ir.blocks;
    const projected = article.paragraphs.length !== blocks.length;
    const omittedSpacerPositions:number[]=[];
    const sourceIndices=blocks.flatMap((block,index)=>{
      if (projected && block.kind==='paragraph' && block.text==='' && !block.media.length &&
          !block.noteReferences.length && !block.unsupportedConstructs.length && !block.fieldReferences.length &&
          !block.revisions.length && !block.hyperlinks.length && !block.runs.some(r=>r.text.length)) {
        omittedSpacerPositions.push(index+1);
        return [];
      }
      return [index];
    });
    if (paragraphs.length !== sourceIndices.length || article.paragraphs.length !== sourceIndices.length) {
      throw new Error('EDITORIAL_BLOCK_COUNT_CHANGED');
    }
    if (article.coverage.requiresReview || article.coverage.paragraphs.length !== blocks.length ||
        article.coverage.sourceSha256 !== article.compilation.ir.fingerprints.sourceBytesSha256) {
      throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
    }
    for (const position of omittedSpacerPositions) {
      const raw=article.coverage.paragraphs[position-1];
      if (!raw.matchesCompiler || raw.position!==position || raw.codePoints!==0 ||
          raw.sha256!==createHash('sha256').update('').digest('hex')) throw new Error('EDITORIAL_SPACER_CHANGED');
    }
    const evidence = sourceIndices.map((sourceIndex, index) => {
      const block=blocks[sourceIndex];
      const actual = paragraphs[index], expected = article.paragraphs[index];
      if (block.kind !== 'paragraph' || block.text !== expected.text || actual.text !== asIdml(block.text)) {
        throw new Error('EDITORIAL_TEXT_CHANGED:' + (index + 1));
      }
      const spans = styleSpans(actual);
      if (expected.paragraphStyleId !== actual.paragraphStyleId ||
          JSON.stringify(styleSpans(expected)) !== JSON.stringify(spans)) {
        throw new Error('EDITORIAL_STYLE_CHANGED:' + (index + 1));
      }
      const raw = article.coverage.paragraphs[sourceIndex];
      if (!raw.matchesCompiler || raw.position !== sourceIndex + 1 ||
          raw.sha256 !== createHash('sha256').update(block.text, 'utf8').digest('hex') ||
          raw.codePoints !== block.codePointCount || Array.from(actual.text).length !== Array.from(asIdml(block.text)).length) {
        throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
      }
      let offset = 0, spanIndex = 0;
      const inline = block.runs.map(run => {
        const content = asIdml(run.text);
        const start = offset;
        offset += content.length;
        while (spanIndex < spans.length && spans[spanIndex].end <= start) spanIndex++;
        const span = spans[spanIndex];
        if (actual.text.slice(start, offset) !== content || (content && (!span || span.end < offset)) ||
            block.text.slice(run.startUtf16, run.endUtf16) !== run.text) {
          throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
        }
        return [run.sourceOrder, run.startUtf16, run.endUtf16, run.startCodePoint, run.endCodePoint,
          start, offset, digest(run.text), run.formatting, content ? span.style : null];
      });
      if (block.runs.length && offset !== actual.text.length) throw new Error('EDITORIAL_INLINE_GAP');
      return { position: sourceIndex + 1, blockId: block.id, sourceCodePoints: block.codePointCount,
        sourceRuns: inline.length, inlineMappingSha256: digest(inline), rawTextSha256: raw.sha256,
        tabs: raw.tabs, breaks: raw.breaks, spaces: raw.spaces, nonbreakingSpaces: raw.nonbreakingSpaces,
        empty: block.text.length === 0, sourceTextSha256: digest(block.text), idmlTextSha256: digest(actual.text),
        lineBreakConversion: block.text !== actual.text, mappedSpans: spans.length,
        mappedStylesSha256: digest([actual.paragraphStyleId, spans]) };
    });
    return { articleId: article.articleId, targetStoryId: article.targetStoryId,
      sourceSha256: article.compilation.ir.fingerprints.sourceBytesSha256, paragraphs: evidence.length,
      omittedSpacerPositions, requiresSpacingReview:projected, orderedEvidenceSha256: digest([omittedSpacerPositions,evidence]), evidence };
  });
  return { scope: 'compiled-docx-paragraphs-to-idml', outputSha256: output.sha256, articles,
    validationStatus: 'structural', nativeLayoutVerified: false, overset: 'not-measured' };
}
