import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LayoutSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { inspectIdmlArchiveSession } from '../../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../../packages/idml-core/src/composer/index.ts';
import { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import type { ProjectRepository } from '../repository.ts';
import { eligibleStories, sourceForPlan, storyRef } from '../agent-layout.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { issue, IssueError } from './issue.ts';

export const RetouchSelection=LayoutSelection.extend({approvedDigest:ProposalHash.optional()});
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const escapeXml=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function conflict(position:number,paragraph:number):never {
  throw new IssueError('MANUAL_REVISION_REQUIRED_'+position+'_'+paragraph);
}

export async function retouchedLayout(repo:ProjectRepository,input:z.infer<typeof RetouchSelection>,localReview=false) {
  const plan=issue(repo,input);
  const origin=plan.derivedFrom;
  if (origin?.purpose!=='manuscript-revision' || !origin.changes.length) throw new IssueError('REVISION_REQUIRED');
  const base=repo.getIssuePlan(origin.planId);
  const file=repo.getFile(input.layoutFileId);
  const bytes=repo.getFileBuffer(input.layoutFileId);
  if (!base || base.version!==origin.version || base.projectId!==plan.projectId || base.isSampleData ||
      !file || file.kind!=='idml' || file.projectId!==plan.projectId || file.isSampleData || file.status!=='parsed' ||
      !bytes || bytes.length!==file.sizeBytes || file.sha256!==input.layoutSha256 || hash(bytes)!==file.sha256 ||
      base.articles.some(a=>a.targetIssueFileId===file.fileId || repo.getFile(a.targetIssueFileId??'')?.sha256===file.sha256))
    throw new IssueError('DISTINCT_RETOUCHED_LAYOUT_REQUIRED');
  const session=await inspectIdmlArchiveSession(bytes,{fileId:file.fileId,fileName:'returned.idml'});
  if (session.report.status!=='parsed' || session.sha256!==file.sha256 || !session.entries.has('mimetype'))
    throw new IssueError('RETURNED_IDML_UNREADABLE');
  const eligible=eligibleStories(session.report);
  const flows=analyzeStoryFlows(session.report);
  const patched=new Map<string,Buffer>();
  let reviewBytes=0;
  const edits:{position:number;paragraph:number;before:number;after:number;previousText?:string;revisedText?:string}[]=[];
  const preserved:{position:number;paragraph:number}[]=[];
  for (const change of origin.changes) {
    const position=change.position;
    const old=base.articles.find(a=>a.position===position);
    const revised=plan.articles.find(a=>a.position===position);
    if (!old || !revised || old.locked || revised.locked || !old.targetStoryId || old.bindingStatus!=='confirmed' ||
        revised.targetStoryId!==old.targetStoryId || revised.targetIssueFileId!==old.targetIssueFileId ||
        base.sectionConstraints?.some(s=>s.sectionId===old.sectionId && s.locked) ||
        plan.sectionConstraints?.some(s=>s.sectionId===revised.sectionId && s.locked)) conflict(position,0);
    const story=eligible.get(storyRef(session.report,old.targetStoryId))?.story;
    if (!story || session.storiesById.get(story.storyId)?.length!==1 || patched.has(story.filePath) ||
        !flows.some(f=>f.storyId===story.storyId && f.status==='verified-structural-chain' && f.orderedFrameIds.length))
      conflict(position,0);
    const entry=session.entries.get(story.filePath);
    if (!entry) conflict(position,0);
    let xml=entry.buffer.toString('utf8');
    if (!Buffer.from(xml).equals(entry.buffer) || /<!|<\?(?!xml\s)/.test(xml.replace(/^(?:\uFEFF)?\s*(?:<\?xml[^<>?]*\?>\s*)?(?:<\?aid\s[^<>?]*\?>\s*)*/,''))) conflict(position,0);
    const original=sourceForPlan(repo,plan.projectId,old.articleId);
    const next=sourceForPlan(repo,plan.projectId,revised.articleId);
    if (original.file.sha256!==change.originalSha256 || next.file.sha256!==change.replacementSha256) conflict(position,0);
    const before=await compileArticleForComposition({article:original.article,sourceDocxBytes:original.bytes});
    const after=await compileArticleForComposition({article:next.article,sourceDocxBytes:next.bytes});
    const a=before.compilation.ir.blocks,b=after.compilation.ir.blocks;
    const current=extractStoryParagraphsFromXml(xml);
    const spans=[...xml.matchAll(/<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g)];
    if (a.length!==b.length || b.length!==current.length || spans.length!==current.length ||
        before.coverage.requiresReview || after.coverage.requiresReview) conflict(position,0);
    const expected=current.map(p=>p.text);
    for (let i=a.length-1;i>=0;i--) {
      const x=a[i],y=b[i],paragraph=i+1;
      if (x.kind!=='paragraph' || y.kind!=='paragraph' || x.styleName!==y.styleName ||
          [x,y].some(r=>r.fieldReferences.length || r.hyperlinks.length || r.revisions.length || r.media.length ||
            r.noteReferences.length || r.unsupportedConstructs.length)) conflict(position,paragraph);
      if (x.text===y.text) {
        if (fingerprint(x.runs.map(r=>[r.text,r.formatting]))!==fingerprint(y.runs.map(r=>[r.text,r.formatting])))
          conflict(position,paragraph);
        if (current[i].text!==x.text) preserved.push({position,paragraph});
        continue;
      }
      const span=spans[i], part=span[0];
      const nodes=[...part.matchAll(/<Content>([^<]*)<\/Content>/g)];
      if (current[i].text!==x.text || !x.text || !y.text || nodes.length!==1 ||
          (part.match(/<CharacterStyleRange[\s>]/g)??[]).length!==1 ||
          /[\u0000-\u001f\u2028\u2029]/u.test(x.text+y.text) || x.runs.length!==1 || y.runs.length!==1 ||
          fingerprint(x.runs[0].formatting)!==fingerprint(y.runs[0].formatting)) conflict(position,paragraph);
      const at=span.index!+nodes[0].index!+9;
      xml=xml.slice(0,at)+escapeXml(y.text)+xml.slice(at+nodes[0][1].length);
      expected[i]=y.text;
      reviewBytes+=Buffer.byteLength(x.text)+Buffer.byteLength(y.text);
      if (reviewBytes>2*1024*1024) throw new IssueError('REVISION_LIMIT');
      edits.push({...(localReview?{previousText:x.text,revisedText:y.text}:{}),position,paragraph,before:x.codePointCount,after:y.codePointCount});
      if (edits.length>500 || Buffer.byteLength(xml)>16*1024*1024) throw new IssueError('REVISION_LIMIT');
    }
    const actual=extractStoryParagraphsFromXml(xml);
    if (actual.length!==current.length || actual.some((p,i)=>p.text!==expected[i] ||
        p.paragraphStyleId!==current[i].paragraphStyleId || p.characterStyleId!==current[i].characterStyleId))
      conflict(position,0);
    patched.set(story.filePath,Buffer.from(xml));
  }
  if (!edits.length) throw new IssueError('NO_TEXT_EDITS');
  const digest=fingerprint([plan,base,file.sha256,edits.map(({position,paragraph,before,after})=>[position,paragraph,before,after]),preserved,[...patched.values()].map(hash)]);
  if (!input.approvedDigest) return {kind:'preview' as const,digest,edits:edits.reverse(),preserved,
    nativeLayoutVerified:false,overset:'not-measured',sourceUnchanged:true};
  if (input.approvedDigest!==digest) throw new IssueError('RESTART_REVISION_PREVIEW');
  const zip=new JSZip();
  const entries=[...session.entries].sort(([x],[y])=>Number(y==='mimetype')-Number(x==='mimetype'));
  for (const [name,item] of entries) zip.file(name,patched.get(name)??item.buffer,
    {createFolders:false,date:new Date('2000-01-01T00:00:00Z'),compression:name==='mimetype'?'STORE':'DEFLATE'});
  const output=await zip.generateAsync({type:'nodebuffer'});
  const reopened=await inspectIdmlArchiveSession(output,{fileId:'revision-copy',fileName:'revision.idml'});
  if (reopened.report.status!=='parsed' || reopened.entries.size!==entries.length ||
      entries.some(([name,e])=>!reopened.entries.get(name)?.buffer.equals(patched.get(name)??e.buffer)) ||
      repo.getIssuePlan(plan.planId)?.version!==plan.version || repo.getIssuePlan(base.planId)?.version!==base.version)
    throw new IssueError('REVISION_COPY_CHANGED');
  return {kind:'copy' as const,bytes:output,sha256:hash(output),validationStatus:'structural' as const};
}
