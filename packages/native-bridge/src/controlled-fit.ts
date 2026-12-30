import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
import type { ComposedIdmlPreDispatchResult } from './composed-idml-pre-dispatch.ts';
import { normalizeNativeStoryContentsToParagraphs, normalizeStoryTextParagraphs,
  type NativeComposedInspectionReport } from './composed-idml-verification.ts';
import { imageOperationId, type NativeImages } from './issue-images.ts';

// The only authorized adjustment is a uniform reduction from zero tracking,
// expressed in thousandths of an em. No format changes on mixed tracking.
export const TrackingConsent = z.object({
  mode:z.literal('uniform-zero-tracking-v1'),maximum:z.union([z.literal(0),z.literal(5),z.literal(10)]),paragraphFlow:z.literal(true).optional(),
}).strict();
export type TrackingConsent = z.infer<typeof TrackingConsent>;
export type FitChange = {position:number; tracking:number; attempts:number};

export function productionOperationId(output:string, images?:NativeImages, consent?:TrackingConsent) {
  const base = images ? imageOperationId(output,images.instructions) : 'issue-'+output;
  if (!consent) return base;
  return 'fit-'+createHash('sha256').update(JSON.stringify([base,TrackingConsent.parse(consent)])).digest('hex');
}

type Article = NonNullable<ComposedIdmlPreDispatchResult['issueStories']>[number];
function identify(report:NativeComposedInspectionReport, article:Article) {
  const expected = normalizeStoryTextParagraphs(article.blocks);
  const candidates = report.stories.filter(s=>{
    if (s.context!=='document-active' || !s.contents || s.paragraphCount!==expected.length) return false;
    const actual = normalizeNativeStoryContentsToParagraphs(s.contents);
    return actual.length===expected.length && actual.every((text,i)=>text===expected[i]);
  });
  if (candidates.length!==1) throw new Error('FIT_SOURCE_NOT_UNIQUE');
  const story = candidates[0];
  if (story.containerFrameIds.length!==article.frameIds.length || !article.frameIds.length ||
      new Set(story.containerFrameIds).size!==article.frameIds.length ||
      story.containerFrameIds.some(id=>!report.textFrames.some(f=>f.id===id && f.storyId===story.id &&
        f.visible===true && f.pageId!==null))) throw new Error('FIT_FRAME_CHAIN_UNAVAILABLE');
  return story;
}

export function verifyFitChanges(report:NativeComposedInspectionReport,source:ComposedIdmlPreDispatchResult,
  changes:readonly FitChange[]) {
  for (const change of changes) {
    const item = source.issueStories?.find(a=>a.position===change.position);
    if (!item) throw new Error('FIT_ARTICLE_CHANGED');
    const story = identify(report,item);
    if (story.overset!==false || story.uniformTracking!==change.tracking) throw new Error('FIT_RESULT_CHANGED');
  }
}

export async function correctMeasuredOverset(options:{
  report:NativeComposedInspectionReport; source:ComposedIdmlPreDispatchResult; consent:TrackingConsent;
  nativeDocumentId:number; runner:AppleEventScriptRunner; runDir:string;
}):Promise<FitChange[]> {
  const {report,source,runDir,runner,nativeDocumentId} = options;
  const consent = TrackingConsent.parse(options.consent);
  const overset = report.stories.filter(s=>s.overset===true);
  if (!overset.length) return [];
  if (overset.length>8 || !source.issueStories?.length || !report.recomposed) throw new Error('FIT_LIMIT_OR_SOURCE');
  const targets = overset.map(story=>{
    if (!story.contents || story.uniformTracking!==0 || story.characterCount===null ||
        story.contents.length>100000 || story.context!=='document-active') throw new Error('FIT_STYLE_NOT_ELIGIBLE');
    const actual = normalizeNativeStoryContentsToParagraphs(story.contents);
    const matches = source.issueStories!.filter(a=>a.blocks.length===actual.length &&
      normalizeStoryTextParagraphs(a.blocks).every((t,i)=>t===actual[i]));
    if (matches.length!==1 || identify(report,matches[0]).id!==story.id) throw new Error('FIT_SOURCE_NOT_UNIQUE');
    return {position:matches[0].position,storyId:story.id,frameIds:story.containerFrameIds,
      characters:story.characterCount,paragraphs:story.paragraphCount};
  });
  if (new Set(targets.map(t=>t.position)).size!==targets.length) throw new Error('FIT_DUPLICATE_ARTICLE');
  const result = await runner({runDir,stepName:'03b-bounded-fit',timeoutMs:60000,
    params:{operation:'fit-overset-tracking',expectedNativeDocumentId:nativeDocumentId,maximum:consent.maximum,targets}});
  const reply = z.object({ok:z.literal(true),operation:z.literal('fit-overset-tracking'),documentId:z.coerce.string(),
    changes:z.array(z.object({position:z.number().int().positive(),tracking:z.number().int().negative(),
      attempts:z.number().int().min(1).max(2)})).min(1).max(8)}).parse(result.parsedResult);
  if (reply.documentId!==String(nativeDocumentId) || reply.changes.length!==targets.length ||
      reply.changes.some((c,i)=>c.position!==targets[i].position || c.tracking!==-5*c.attempts ||
        -c.tracking>consent.maximum)) throw new Error('FIT_RECEIPT_INVALID');
  return reply.changes;
}

export async function adjustParagraphFlow(report:NativeComposedInspectionReport,source:ComposedIdmlPreDispatchResult,
  runner:AppleEventScriptRunner,runDir:string,nativeDocumentId:number) {
  if (!report.recomposed || !source.issueStories?.length || source.issueStories.length>100)
    throw new Error('FLOW_SOURCE_REQUIRED');
  const targets=source.issueStories.map(article=>{
    const story=identify(report,article);
    const headings=article.blocks.flatMap((b,i)=>i+1<article.blocks.length &&
      /^(heading|başlık|baslik|ara başlık|alt başlık|headline|subhead)([ _-]?[1-6])?$/iu.test(
        (b.styleName??'').split('/').pop()?.trim()??'')?[i]:[]);
    return {position:article.position,storyId:story.id,frameIds:story.containerFrameIds,
      paragraphs:article.blocks.length,headings};
  });
  if (targets.reduce((n,t)=>n+t.paragraphs,0)>5000) throw new Error('FLOW_LIMIT');
  const response=await runner({runDir,stepName:'03a-paragraph-flow',timeoutMs:90000,
    params:{operation:'paragraph-flow',expectedNativeDocumentId:nativeDocumentId,targets}});
  const result=z.object({ok:z.literal(true),operation:z.literal('paragraph-flow'),documentId:z.coerce.string(),
    balanced:z.number().int().nonnegative(),keeps:z.number().int().nonnegative(),rolledBack:z.boolean()}).parse(response.parsedResult);
  if (result.documentId!==String(nativeDocumentId)) throw new Error('FLOW_DOCUMENT_CHANGED');
  return {balanced:result.balanced,keeps:result.keeps,rolledBack:result.rolledBack};
}
