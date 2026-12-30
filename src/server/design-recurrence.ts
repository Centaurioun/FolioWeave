import {bodyLibrary,bodySamples} from './body-layouts.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { designSignals } from './issue-template-ranking.ts';
import { openingEvidence } from './recurring-openings.ts';
import type { ProjectRepository } from './repository.ts';

export const RecurrenceRequest = z.object({
  projectId: ProposalId,
  references: z.array(z.object({ issue: z.number().int().positive().max(999999),
    fileId: ProposalId, sourceSha256: ProposalHash }).strict()).min(2).max(6),
  view: z.enum(['body','rules','openings','exceptions']).default('openings'),
  offset: z.number().int().min(0).max(100000).default(0),
  expectedSnapshot: ProposalHash.optional(),
}).strict();

export function designDraft(inputs: {issue:number; report:IdmlInspectionReport}[]) {
  const rows = [...inputs].sort((a,b) => a.issue-b.issue);
  if (rows.length < 2 || new Set(rows.map(r=>r.issue)).size !== rows.length ||
      new Set(rows.map(r=>r.report.sha256)).size !== rows.length ||
      rows.some(r=>r.report.status !== 'parsed' || r.report.isSampleData)) throw Error('DISTINCT_INTERIORS_REQUIRED');
  const references = rows.map(({issue,report})=>({issue,sha256:report.sha256,pages:report.counts.pages}));
  const groups = new Map<string,{reference:string;kind:string;untrustedLabel:string;issues:number[]}>();
  for (const {issue, report} of rows) {
    for (const [reference,{kind,untrustedLabel}] of designSignals(report)) {
      const group = groups.get(reference) ?? {reference,kind,untrustedLabel,issues:[] as number[]};
      group.issues.push(issue);
      groups.set(reference,group);
    }
  }
  const layouts = openingEvidence(rows.map(r=>r.report)).map(({sources,examples,...geometry})=>({
    ...geometry, issues:sources.map(i=>rows[i-1].issue),
    evidence:sources.map(i=>{
      const e=examples.find(x=>x.referenceIndex===i)!;
      return {issue:rows[i-1].issue,pageId:e.pageId,frameId:e.frameId,storyRef:e.storyRef};
    })
  }));
  const signals = [...groups.values()].sort((a,b)=>b.issues.length-a.issues.length || a.reference.localeCompare(b.reference));
  const body=bodyLibrary(rows.flatMap(r=>bodySamples(r.issue,r.report)));
  const draft = {version:2, validationStatus:'unapproved', evidence:'approximate-structural-idml',
    settings:{bodyUnit:"pt",bodyGroupingPt:1,minWidthFraction:0.2,minHeightFraction:0.4,minimumIssues:2,boxResolutionPercent:1,pageResolutionPt:1},references,
    body:body.filter(r=>r.issues.length>=2),rules:signals.filter(row=>row.issues.length>=2), openings:layouts.filter(row=>row.issues.length>=2),
    exceptions:[...signals,...layouts,...body].filter(row=>row.issues.length===1)};
  return {...draft,snapshot:fingerprint(draft)};
}

export function inspectRecurrence(repo:ProjectRepository,input:z.infer<typeof RecurrenceRequest>) {
  const draft=designDraft(input.references.map(({issue,fileId,sourceSha256})=>{
    const file=repo.getFile(fileId), report=repo.getIdmlReport(fileId), bytes=repo.getFileBuffer(fileId);
    if (!file || file.projectId!==input.projectId || file.isSampleData || file.kind!=='idml' ||
        file.status!=='parsed' || file.sha256!==sourceSha256 || !report || report.fileId!==fileId ||
        report.sha256!==sourceSha256 || !bytes || bytes.length!==file.sizeBytes ||
        createHash('sha256').update(bytes).digest('hex')!==sourceSha256) throw Error('STALE_REFERENCE');
    return {issue,report};
  }));
  const {snapshot,references,validationStatus,evidence,settings}=draft;
  if ((input.offset || input.expectedSnapshot) && input.expectedSnapshot!==snapshot) throw Error('STALE_SNAPSHOT');
  const rows=draft[input.view], end=input.offset+4;
  const result={snapshot,references,validationStatus,evidence,settings,total:rows.length,
    items:rows.slice(input.offset,end),nextOffset:end<rows.length?end:null};
  if (Buffer.byteLength(JSON.stringify(result))>24000) throw Error('OVERSIZE');
  return result;
}
