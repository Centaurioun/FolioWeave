import { join } from 'node:path';
import { z } from 'zod';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { LocalArtifactStore } from '../artifact-store.ts';
import { editorialDelivery } from '../editorial-delivery.ts';
import { loadLayout } from '../agent-layout.ts';
import type { ProjectRepository } from '../repository.ts';
import { issue, IssueError, IssueKey, Window, windowOf } from './issue.ts';

export const ContentSelection=IssueKey.extend({...Window,compositionId:z.string().min(1).max(200),
  derivativeSha256:ProposalHash,position:z.number().int().positive().optional()});

export async function contentLedger(root:string,repo:ProjectRepository,input:z.infer<typeof ContentSelection>) {
  const plan=issue(repo,input);
  const record=repo.getIssueComposition(input.compositionId);
  if (!isIssueCompositionRecordComplete(record) || record.planId!==plan.planId || record.planVersion!==plan.version ||
      record.projectId!==plan.projectId || record.derivativeSha256!==input.derivativeSha256 ||
      !record.qcArtifactId || !record.derivativeArtifactId || record.articles.length!==plan.articles.length)
    throw new IssueError('OUTPUT_SELECTION_CHANGED');
  loadLayout(repo,{projectId:plan.projectId,planId:plan.planId,expectedVersion:plan.version,
    layoutFileId:record.idmlSourceFileId,layoutSha256:record.idmlSourceSha256});
  const reader=await LocalArtifactStore.openProductionReader(join(root,'artifacts-v1'));
  const derivative=await reader.get(record.derivativeArtifactId);
  const report=await reader.get(record.qcArtifactId);
  const original=derivative?.sourceArtifactId && await reader.get(derivative.sourceArtifactId);
  if (!original || original.kind!=='source' || original.cleanupState!=='active' || original.sha256!==record.idmlSourceSha256 ||
      original.projectId!==plan.projectId || derivative?.kind!=='derivative' || report?.kind!=='report' ||
      derivative.sha256!==input.derivativeSha256 || report.sourceArtifactId!==original.artifactId ||
      [report,derivative].some(a=>a.jobId!==record.jobId || a.projectId!==plan.projectId || a.validationStatus!=='structural'))
    throw new IssueError('OUTPUT_LINEAGE_CHANGED');
  const ledger=await editorialDelivery(repo,record,await reader.read(report.artifactId),await reader.read(derivative.artifactId));
  const rows=[...plan.articles].sort((a,b)=>a.position-b.position).map(article=>{
    const entry=ledger.articles.find(a=>a.articleId===article.articleId);
    if (!entry || article.bindingStatus!=='confirmed' || article.targetIssueFileId!==record.idmlSourceFileId ||
        article.targetStoryId!==entry.targetStoryId) throw new IssueError('ARTICLE_TARGET_CHANGED');
    return {position:article.position,sourceSha256:entry.sourceSha256,paragraphs:entry.paragraphs,omittedSpacers:entry.omittedSpacerPositions.length,
      firstOmittedPositions:entry.omittedSpacerPositions.slice(0,10),requiresSpacingReview:entry.requiresSpacingReview,
      orderedEvidenceSha256:entry.orderedEvidenceSha256,templateTypography:entry.reviewedTemplateTypography,
      lineBreakConversions:entry.evidence.filter(b=>b.lineBreakConversion).length,
      sourceRuns:entry.evidence.reduce((n,b)=>n+b.sourceRuns,0)};
  });
  const target=plan.articles.find(a=>a.position===input.position);
  const evidence=target && ledger.articles.find(a=>a.articleId===target.articleId)?.evidence;
  if (input.position!==undefined && !evidence) throw new IssueError('ARTICLE_POSITION_UNKNOWN');
  const details:unknown[]=evidence??rows;
  return {...windowOf(details,input,[plan,report.sha256,ledger.outputSha256,rows,input.position??null],8),
    scope:'compiled-word-paragraphs-to-structural-idml',validationStatus:ledger.validationStatus,
    outputSha256:ledger.outputSha256,articles:rows.length,paragraphs:ledger.paragraphs,sourceRuns:ledger.sourceRuns,
    view:evidence?'paragraphs':'articles',position:input.position,proofOfVisibleText:false,nativeLayoutVerified:false,
    overset:'not-measured',publicationApproved:false};
}
