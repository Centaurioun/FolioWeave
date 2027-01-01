import test from 'node:test';
import assert from 'node:assert/strict';
import { PagePolicy, planPages } from '../src/server/production/pages.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/index.ts';

function plan() {
  return {
    targetPageBudget: 8,
    articles:['a','b'].map((sectionId,i)=>({sectionId, position:i+1,estimatedPages:{min:1,max:4}})),
    sectionConstraints:[{sectionId:'a',orderIndex:0},{sectionId:'b',orderIndex:2,startPageParity:'recto'}],
  } as VersionedIssuePlan;
}

test('alternative costs count reserved pages once and keep unplaced costs unknown',()=>{
  const policy=PagePolicy.parse({reservedPages:[2,8],fixedStarts:[{position:2,page:5}]});
  const compact=planPages(plan(),{...policy,scenario:'compact'});
  assert.equal(compact.complete,true);
  assert.deepEqual(compact.cost,{articleDemand:2,minimumShortfall:0,unassignedNonReserved:4,gapsBeforeLastArticle:2});
  const conservative=planPages(plan(),policy);
  assert.equal(conservative.complete,false);
  assert.equal(conservative.cost.minimumShortfall,2);
  assert.equal(conservative.cost.unassignedNonReserved,null);
});

test('section order, duplicated identities and reversed estimates are held before placement',()=>{
  const policy=PagePolicy.parse({});
  const p=plan();
  p.sectionConstraints![0].orderIndex=3;
  assert.equal(planPages(p,policy).conflicts[0].code,'SECTION_ORDER_CONFLICT');
  p.sectionConstraints![0].sectionId='b';
  assert.equal(planPages(p,policy).conflicts[0].code,'DUPLICATE_SECTION_ID');
  const reversed=plan();
  reversed.articles[0].estimatedPages.min=9;
  assert.equal(planPages(reversed,policy).complete,false);
});

import { measuredPagePlan } from '../src/server/production/native-pages.ts';
import { proofReview } from '../src/server/production/proof-review.ts';

test('native spans cannot conceal missing reserved endpoints or reversal across articles',()=>{
  const proof={pdfSha256:'a'.repeat(64),pages:8,imagePageIndices:[],articles:[
    {position:1,firstComposedPageIndex:0,lastComposedPageIndex:4,occupiedPageIndices:[0,1],unmeasuredFrameCount:0},
    {position:2,firstComposedPageIndex:2,lastComposedPageIndex:2,occupiedPageIndices:[2],unmeasuredFrameCount:0},
  ]};
  const {rows}=measuredPagePlan(plan(),PagePolicy.parse({reservedPages:[5]}),proof);
  assert.ok(rows[0].findings.includes('OCCUPANCY_RANGE_MISMATCH'));
  assert.ok(rows[0].findings.includes('RESERVED_PAGE_USED'));
  assert.ok(rows[1].findings.includes('CHECK_READING_ORDER'));
});

test('proof findings expose root problems, uncertain pages and unsuccessful flow adjustments',()=>{
  const receipt={pages:8,articles:[],pdf:{sha256:'a'.repeat(64)},reopenedLinkRoots:{inside:1,outside:2,unresolved:3},
    flowAdjustments:{rolledBack:true},graphicReview:{total:1,measured:1,lowestResolutions:[{pageIndex:null,minimumPpi:400}]}
  } as unknown as Parameters<typeof proofReview>[0];
  const report=proofReview(receipt,0,300);
  assert.deepEqual(report.items.map(i=>i.code),['EXTERNAL_LINK_TARGETS','UNRESOLVED_LINK_TARGETS','PARAGRAPH_FLOW_ROLLED_BACK','GRAPHIC_PAGE_UNKNOWN']);
  assert.equal(report.printReady,false);
  receipt.graphicReview!.lowestResolutions[0].pageIndex=8;
  assert.throws(()=>proofReview(receipt,0,300),/PAGE_OUTSIDE_PROOF/);
  receipt.graphicReview!.measured=2;
  assert.throws(()=>proofReview(receipt,0,300),/INCONSISTENT_GRAPHIC/);
});

test('fixed PDF assets must target distinct reserved physical pages', () => {
  const cover = { page: 2, fileId: 'cover-pdf', sourceSha256: 'a'.repeat(64), role: 'cover' };
  const valid = PagePolicy.parse({ reservedPages: [2], fixedPageAssets: [cover], scenario: 'compact' });
  const scheduled = planPages(plan(), valid);
  assert.equal(scheduled.complete, true);
  assert.ok(scheduled.placements.every(({ start, end }) => end < 2 || start > 2));

  for (const fixedPageAssets of [[{ ...cover, page: 3 }], [cover, cover]]) {
    const invalid = PagePolicy.parse({ ...valid, fixedPageAssets });
    assert.equal(planPages(plan(), invalid).conflicts[0]?.code, 'INVALID_RESERVATIONS_OR_PLAN');
  }
});
