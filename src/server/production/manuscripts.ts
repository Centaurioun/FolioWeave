import { groupWordFindings } from '../production/word-findings.ts';
import {sourceForPlan} from '../agent-layout.ts';
import {compileArticleForComposition} from '../compiled-manuscript-composition.ts';
import {reviewWordTransfer,TransferReviewRequired} from '../word-template-transfer.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { inspectProjectManuscript } from '../manuscript-readiness.ts';
import type { ProjectRepository } from '../repository.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { IssueError } from './issue.ts';

// Only an exact secondary XML/IR agreement may route a blocked source to typography review.
async function templateReview(repo:ProjectRepository,projectId:string,fileId:string) {
  const record=repo.getArticleByFileId(fileId);
  if (!record) return {reason:'article_missing'};
  try {
    const {article,bytes,file}=sourceForPlan(repo,projectId,record.articleId);
    if (file.fileId!==fileId) return {reason:'identity_mismatch'};
    const {compilation,coverage,lossReportDigest}=await compileArticleForComposition({article,sourceDocxBytes:bytes});
    if (coverage.requiresReview) return {reason:'source_coverage'};
    const review=await reviewWordTransfer(article,bytes,compilation,lossReportDigest,null,true);
    return {requiresEditorApproval:true,spacers:review.blankPositions.length,propertyCount:review.properties.length};
  } catch(error) {return {reason:error instanceof TransferReviewRequired?error.reason:'inspection_failed'};}
}

export async function manuscriptWindow(repo:ProjectRepository,plan:VersionedIssuePlan,offset:number,expectedSnapshot?:string) {
  const sources=[...plan.articles].sort((a,b)=>a.position-b.position).map(item=>{
    const article=repo.getArticle(item.articleId);
    const file=article && repo.getFile(article.sourceFileId);
    if (!article || article.isSampleData || !file || file.isSampleData || file.projectId!==plan.projectId ||
        file.sha256!==article.sourceSha256 || file.kind!=='docx') throw new IssueError('SOURCE_CHANGED');
    return {position:item.position,fileId:file.fileId,sourceSha256:file.sha256,status:file.status};
  });
  const snapshot=fingerprint([plan,sources]);
  if ((expectedSnapshot || offset) && snapshot!==expectedSnapshot) throw new IssueError('RESTART_PAGINATION');
  const items=[];
  for (const row of sources.slice(offset,offset+4)) {
    const diagnostic=await inspectProjectManuscript(repo,plan.projectId,row.fileId);
    if (!diagnostic || diagnostic.sourceSha256!==row.sourceSha256) throw new IssueError('SOURCE_CHANGED');
    const editorHold=diagnostic.issues.some(f=>f.code==='revision')?'tracked-changes':null;
    const requiresSourceReview=!!editorHold || row.status!=='parsed' || diagnostic.status==='blocked' || diagnostic.status==='unavailable' ||
      diagnostic.issues.some(f=>['unsupported_content','identity_mismatch','compiler_error','source_unavailable'].includes(f.code));
    const assessment=diagnostic.status==='blocked' && row.status==='parsed' &&
      diagnostic.issues.every(i=>['paragraph_alignment','paragraph_property','run_property','character_style',
        'blank_paragraph','bookmark','review_required'].includes(i.code))
      ?await templateReview(repo,plan.projectId,row.fileId):null;
    const transfer=assessment && !('reason' in assessment)?assessment:null;
    const transferBlocker=assessment && 'reason' in assessment?assessment.reason:
      !assessment && requiresSourceReview?'source_findings':null;
    items.push({...row,editorHold,transferBlocker,templateReview:transfer,readiness:diagnostic.status,requiresSourceReview,blocks:diagnostic.sourceBlocks,
      reviewGroups:groupWordFindings(diagnostic),issueCount:diagnostic.issues.length,findings:diagnostic.issues.slice(0,10),
      next:transfer?'preview_word_transfer':requiresSourceReview?'inspect_word_objects':diagnostic.issues.length?'get_manuscript_findings':'preview_word_transfer'});
  }
  const end=offset+items.length;
  return {snapshot,items,trackedChangesPolicy:'hold-for-editor',total:sources.length,nextOffset:end<sources.length?end:null,scope:'source-only',layoutVerified:false};
}
