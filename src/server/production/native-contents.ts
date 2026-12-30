import { createHash } from 'node:crypto';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/index.ts';
import type { ProjectRepository } from '../repository.ts';
import type { readNativeDelivery } from '../native-issue-delivery.ts';
import { sourceForPlan } from '../agent-layout.ts';
import { rtfHeader,rtfText } from './editable-word.ts';

export function nativeContents(repo:ProjectRepository,compositionId:string,
  receipt:Awaited<ReturnType<typeof readNativeDelivery>>['receipt']) {
  const record=repo.getIssueComposition(compositionId);
  if (!isIssueCompositionRecordComplete(record) || record.derivativeSha256!==receipt.composed)
    throw new Error('CONTENTS_OUTPUT_CHANGED');
  const plan=repo.getIssuePlan(record.planId);
  const labels=receipt.pageLabels;
  if (!plan || plan.version!==record.planVersion || plan.projectId!==record.projectId || plan.isSampleData ||
    !labels || labels.length!==receipt.pages || plan.articles.length!==receipt.articles.length ||
    record.articles.length!==plan.articles.length) throw new Error('CONTENTS_SCOPE_CHANGED');
  const entries=[...plan.articles].sort((a,b)=>a.position-b.position).map(item=>{
    const {file,article}=sourceForPlan(repo,plan.projectId,item.articleId);
    const match=record.articles.filter(a=>a.articleId===item.articleId && a.docxSha256===file.sha256 &&
      a.docxFileId===file.fileId && a.targetStoryId===item.targetStoryId);
    const measurements=receipt.articles.filter(a=>a.position===item.position);
    const page=measurements[0]?.firstComposedPageIndex;
    if (match.length!==1 || measurements.length!==1 || page==null || measurements[0].unmeasuredFrameCount)
      throw new Error('CONTENTS_PAGE_UNKNOWN');
    const label=labels[page];
    if (!label?.trim() || labels.filter(l=>l===label).length!==1 || !article.title?.trim() ||
      [label,article.title].some(s=>/[\u0000-\u001f\u007f\u2028\u2029]/u.test(s))) throw new Error('CONTENTS_REVIEW');
    return {position:item.position,page:page+1,label,title:article.title};
  });
  const data=rtfHeader+entries.map(row=>'\\pard\\tqr\\tldot\\tx8400 '+rtfText(row.title)+'\\tab '+rtfText(row.label)+'\\par ').join('')+'}';
  const bytes=Buffer.from(data,'ascii');
  return {bytes,sha256:createHash('sha256').update(bytes).digest('hex'),pdfSha256:receipt.pdf.sha256};
}
