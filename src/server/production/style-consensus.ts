import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProposalHash, LayoutSelection } from '../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete, type IdmlInspectionReport } from '../../../packages/contracts/src/index.ts';
import { fingerprint, loadProposal, proposalStatus } from '../agent-proposal-store.ts';
import { loadLayout, styleRef } from '../agent-layout.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import { AutomaticStyles } from './drafts.ts';

export const StyleHistory=z.array(ProposalHash).min(1).max(6);
type Style=IdmlInspectionReport['styles'][number];
type Mapping={kind:'paragraph'|'character'|'emphasis';key:string;target:string|null;support:number;reason:string};
function signature(s:Style) {
  return fingerprint([s.kind,s.name,s.basedOn,s.fontFamily,s.pointSize,s.leading]);
}

// Count independent issues, never successive exports of the same plan.
export async function styleConsensus(root:string,repo:ProjectRepository,selection:z.infer<typeof LayoutSelection>,
  history:string[],manual?:z.infer<typeof AutomaticStyles>['overrides']) {
  const layout=loadLayout(repo,selection);
  const current=new Map<string,string[]>();
  for (const s of layout.report.styles) {
    const key=signature(s);
    current.set(key,[...(current.get(key)??[]),styleRef(layout.report,s)]);
  }
  const plans=new Set<string>();
  const evidence=new Map<string,(string|null)[]>();
  for (const id of history) {
    const receipt=await proposalStatus(root,id);
    if (receipt.state!=='applied' || receipt.projectId!==selection.projectId || !receipt.compositionId)
      throw new IssueError('APPLIED_STYLE_HISTORY_REQUIRED');
    const {action}=await loadProposal(root,id);
    const record=repo.getIssueComposition(receipt.compositionId);
    if (action.kind!=='compose_idml' || action.projectId!==selection.projectId || action.planId===selection.planId ||
        plans.has(action.planId) || !isIssueCompositionRecordComplete(record) ||
        record.requestDigest!==action.digest || record.planId!==action.planId || record.planVersion!==action.expectedVersion ||
        record.projectId!==selection.projectId || record.derivativeSha256!==receipt.derivativeSha256 ||
        record.idmlSourceFileId!==action.layoutFileId || record.idmlSourceSha256!==action.layoutSha256)
      throw new IssueError('INDEPENDENT_COMPOSITIONS_REQUIRED');
    plans.add(action.planId);
    const file=repo.getFile(action.layoutFileId);
    const report=repo.getIdmlReport(action.layoutFileId);
    const bytes=repo.getFileBuffer(action.layoutFileId);
    if (!report || report.status!=='parsed' || report.isSampleData || report.sha256!==action.layoutSha256 ||
        !file || file.isSampleData || file.projectId!==selection.projectId || file.kind!=='idml' ||
        report.fileId!==file.fileId || file.sha256!==report.sha256 || !bytes || file.sizeBytes!==bytes.length ||
        createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw new IssueError('STYLE_HISTORY_CHANGED');
    const styles=new Map<string,Style|null>();
    for (const s of report.styles) {
      const ref=styleRef(report,s);
      styles.set(ref,styles.has(ref)?null:s);
    }
    const used=new Set<string>();
    function vote(kind:Mapping['kind'],key:string,ref:string) {
      const row=kind+'/'+key;
      if (used.has(row)) throw new IssueError('AMBIGUOUS_PRIOR_MAPPING');
      used.add(row);
      const prior=styles.get(ref);
      const matches=prior && prior.kind===(kind==='paragraph'?'paragraph':'character')?current.get(signature(prior)):null;
      evidence.set(row,[...(evidence.get(row)??[]),matches?.length===1?matches[0]:null]);
    }
    for (const row of action.styles) vote('paragraph',row.sourceRef,row.paragraphRef);
    for (const row of action.characterStyles??[]) vote('character',row.sourceRef,row.characterRef);
    for (const [key,ref] of Object.entries(action.emphasis??{})) if (ref) vote('emphasis',key,ref);
  }
  const rows=new Map<string,Mapping>();
  function resolve(kind:Mapping['kind'],key:string,explicit?:string,exact?:string|null) {
    const id=kind+'/'+key;
    if (rows.has(id)) return;
    const votes=evidence.get(id)??[];
    const unanimous=votes.length>0 && new Set(votes).size===1?votes[0]:null;
    const collision=!!exact && !!unanimous && exact!==unanimous;
    const target=explicit??(votes.length?(collision?null:unanimous):exact??null);
    const reason=explicit?'manual':collision?'current-name-conflict':!votes.length?
      (exact?'unique-name':'no-history'):unanimous?'consistent-history':'unresolved-history';
    rows.set(id,{kind,key,target,support:votes.length,reason});
  }
  for (const article of layout.plan.articles) {
    const transfer=await previewTransfer(repo,selection,article.position,manual?.templateTypography?.spacerParagraphRef,layout);
    for (const row of transfer.styles) {
      const explicit=row.kind==='paragraph'?manual?.styles?.find(m=>m.sourceRef===row.sourceRef)?.paragraphRef:
        manual?.characterStyles?.find(m=>m.sourceRef===row.sourceRef)?.characterRef;
      resolve(row.kind,row.sourceRef,explicit,row.reference);
    }
    for (const key of transfer.emphasis) {
      const explicit=Object.entries(manual?.emphasis??{}).find(([k])=>k===key)?.[1];
      resolve('emphasis',key,explicit);
    }
  }
  const items=[...rows.values()];
  const unresolved=items.filter(row=>!row.target);
  const overrides=unresolved.length?null:AutomaticStyles.shape.overrides.parse({
    styles:items.flatMap(r=>r.kind==='paragraph'?[{sourceRef:r.key,paragraphRef:r.target}]:[]),
    characterStyles:items.flatMap(r=>r.kind==='character'?[{sourceRef:r.key,characterRef:r.target}]:[]),
    emphasis:Object.fromEntries(items.filter(r=>r.kind==='emphasis').map(r=>[r.key,r.target])),
    templateTypography:manual?.templateTypography,
  });
  return {items,unresolved,overrides,snapshot:fingerprint([selection,history,items,manual??null])};
}
