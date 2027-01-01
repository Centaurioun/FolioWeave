import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPageGeometries } from './extractor/geometry.ts';
import { extractGridStructure } from './extractor/grids.ts';
import { extractStoryThreading } from './extractor/threading.ts';
import { extractTypographyHierarchy } from './extractor/typography.ts';
import { extractPublicationLayoutFeatures } from './extractor/index.ts';
import { partitionDesignEras } from './eras/change-point.ts';
import { extractImageOccupancy } from './extractor/occupancy.ts';
import { extractWhitespaceMetrics } from './extractor/whitespace.ts';
import { extractTitlePlacementZones } from './extractor/zones.ts';
import { deriveArchetypeFromSpread } from './archetypes/derivation.ts';
import { toOfflinePlanningArchetype } from './planning-compat.ts';
import { synthesizeDesignRules } from './archetypes/rules.ts';
import { scoreCandidateArchetype } from './retrieval/scoring.ts';
import { evaluateHardConstraints } from './retrieval/filters.ts';
import type { ExtractedPublicationFeatures } from './extractor/types.ts';
import { LayoutProvenanceSchema, SCHEMA_VERSION } from '../../contracts/src/index.ts';

const baseSpread = {
  spreadId: 'spread-1', filePath: 'Spreads/Spread_1.xml', spreadType: 'document-spread' as const,
  pageCount: 1, pages: [{ pageId: 'page-1', name: 'unnumbered', appliedMaster: null, geometricBounds: null }],
  textFrameIds: [], imageFrameIds: [],
};

test('unknown page bounds stay unknown instead of becoming A4', () => {
  const [page] = extractPageGeometries(baseSpread as never, [], []);
  assert.equal(page.widthPt, null);
  assert.equal(page.heightPt, null);
  assert.equal(page.marginsPt, null);
});

test('invalid page bounds are rejected instead of clamped to one point', () => {
  const [page] = extractPageGeometries({
    ...baseSpread,
    pages: [{ ...baseSpread.pages[0], geometricBounds: { top: 0, left: 20, bottom: 0, right: 10 } }],
  } as never, [], []);
  assert.equal(page.widthPt, null);
  assert.equal(page.heightPt, null);
});

test('spread-world page offsets are preserved and rotated polygons are not treated as rectangular measurements',()=>{
  const bounds={top:20,left:600,bottom:120,right:700};
  const polygon=[{x:600,y:20},{x:700,y:20},{x:700,y:120},{x:600,y:120}];
  const [page]=extractPageGeometries({...baseSpread,pages:[{...baseSpread.pages[0],coordinateFrame:'raw-object',worldBounds:bounds,polygon}]} as never,[],[]);
  assert.equal(page.pageBounds?.left,600);
  assert.equal(page.widthPt,100);
  const rotated={frameId:'rotated',spreadId:'spread-1',spreadType:'document-spread',isVisible:true,pageName:'unnumbered',linkedResourceUri:null,bounds,worldBounds:{top:10,left:590,bottom:130,right:710},geometry:{version:'1.0.0',coordinateFrame:'raw-object',geometryResolution:'resolved',polygon:[{x:650,y:10},{x:710,y:70},{x:650,y:130},{x:590,y:70}],pageAssignment:{status:'resolved',candidatePageIds:['page-1']}}} as never;
  assert.equal(extractImageOccupancy([rotated],[page]).imageOccupancyRatio,null);
});

test('no applied typography observations produce explicit unknowns', () => {
  const result = extractTypographyHierarchy([], [], []);
  assert.equal(result.primaryBodyFontFamily, null);
  assert.equal(result.primaryBodyPointSizePt, null);
  assert.equal(result.primaryBodyLeadingPt, null);
  assert.equal(result.primaryHeadingPointSizePt, null);
  assert.deepEqual(result.appliedParagraphStyles, []);
});

test('era partitioning requires explicit unique chronology', () => {
  const pub = (issueId: string, fileName: string) => ({
    issueId, fileName, sha256: 'a'.repeat(64), documentFingerprint: issueId, spreads: [],
    aggregateBaselineGeometry: { trimWidthMm: null, trimHeightMm: null, defaultColumns: null, defaultMarginsMm: null },
    aggregateBaselineTypography: { primaryBodyFontFamily: null, primaryBodySizePt: null, primaryLeadingPt: null, primaryHeadlineFontFamily: null },
  });
  assert.deepEqual(partitionDesignEras([pub('issue-a', '2024-anniversary.idml'), pub('issue-b', '2023-special.idml')] as never), []);
  const measured=(issueId:string,width:number)=>({...pub(issueId,`year-202${issueId}.idml`),aggregateBaselineGeometry:{trimWidthMm:width,trimHeightMm:297,defaultColumns:2,defaultMarginsMm:{top:10,bottom:10,inside:12,outside:10}},aggregateBaselineTypography:{primaryBodyFontFamily:'Serif',primaryBodySizePt:10,primaryLeadingPt:14,primaryHeadlineFontFamily:'Sans'}});
  const old=measured('old',210),recent=measured('recent',190);
  const eras=partitionDesignEras([recent,old] as never,'Example',{old:1,recent:2});
  assert.equal(eras.length,2);
  assert.equal(eras[0].startIssueNumber,1);
  assert.equal(eras[1].startIssueNumber,2);
  assert.deepEqual(partitionDesignEras([recent,old] as never,'Example',{old:1,recent:1}),[]);
});

test('overlapping image frames are clipped and unioned once within their page', () => {
  const [page] = extractPageGeometries({
    ...baseSpread,
    pages: [{ ...baseSpread.pages[0], geometricBounds: { top: 0, left: 0, bottom: 100, right: 100 } }],
  } as never, [], []);
  const frame = (frameId: string, bounds: {top:number;left:number;bottom:number;right:number}) => ({ frameId, spreadId:'spread-1', spreadType:'document-spread', isVisible:true, pageName:'unnumbered', linkedResourceUri:null, bounds });
  const images = [frame('a',{top:0,left:0,bottom:60,right:60}),frame('b',{top:40,left:40,bottom:110,right:110})] as never;
  const occupancy = extractImageOccupancy(images,[page]);
  assert.equal(occupancy.totalImageAreaPt2,6800);
  assert.equal(occupancy.imageOccupancyRatio,0.68);
  const whitespace = extractWhitespaceMetrics([page],[],images);
  assert.equal(whitespace.contentAreaPt2,6800);
  assert.equal(whitespace.totalWhitespaceRatio,0.32);
});

test('visible image with missing geometry makes occupancy and whitespace unknown',()=>{
  const [page]=extractPageGeometries({...baseSpread,pages:[{...baseSpread.pages[0],geometricBounds:{top:0,left:0,bottom:100,right:100}}]} as never,[],[]);
  const frame=(frameId:string,bounds:{top:number;left:number;bottom:number;right:number}|null)=>({frameId,spreadId:'spread-1',spreadType:'document-spread',isVisible:true,pageName:'unnumbered',linkedResourceUri:null,bounds});
  const images=[frame('measured',{top:10,left:10,bottom:30,right:30}),frame('unmeasured',null)] as never;
  const occupancy=extractImageOccupancy(images,[page]);
  assert.equal(occupancy.imageOccupancyRatio,null);
  assert.equal(occupancy.totalImageAreaPt2,null);
  const whitespace=extractWhitespaceMetrics([page],[],images);
  assert.equal(whitespace.totalWhitespaceRatio,null);
  assert.equal(whitespace.contentAreaPt2,null);
});

test('title crossing a page boundary remains review-required, not spread-guessed',()=>{
  const pages=extractPageGeometries({...baseSpread,pages:[
    {pageId:'left',name:'left',appliedMaster:null,geometricBounds:{top:5,left:20,bottom:105,right:120}},
    {pageId:'right',name:'right',appliedMaster:null,geometricBounds:{top:15,left:140,bottom:115,right:240}},
  ]} as never,[],[]);
  const title={frameId:'wide-title',spreadId:'spread-1',spreadType:'document-spread',isVisible:true,parentStoryId:null,parentStoryResolved:null,previousFrameId:null,nextFrameId:null,bounds:{top:20,left:110,bottom:40,right:160},objectStyle:'Headline',geometry:{version:'1.0.0',coordinateFrame:'spread-world',geometryResolution:'resolved',pageAssignment:{status:'resolved',candidatePageIds:['right']}}};
  assert.equal(extractTitlePlacementZones([title] as never,pages).availability,'unknown');
});

test('visible title-style frame without geometry is unknown rather than absent',()=>{
  const frame={frameId:'missing-title-geometry',spreadId:'spread-1',spreadType:'document-spread',isVisible:true,bounds:null,objectStyle:'Headline'};
  const page=extractPageGeometries({...baseSpread,pages:[{...baseSpread.pages[0],geometricBounds:{top:0,left:0,bottom:100,right:100}}]} as never,[],[]);
  assert.equal(extractTitlePlacementZones([frame] as never,page).availability,'unknown');
});

test('right-page archetype slots use page-local coordinates with explicit space identity',()=>{
  const pages=[
    {pageId:'left',pageName:'left',pageIndex:0,widthPt:100,heightPt:100,widthMm:null,heightMm:null,aspectRatio:1,parity:'verso' as const,pageBounds:{top:5,left:20,bottom:105,right:120},marginsPt:null,marginsMm:null,liveAreaBounds:null,liveAreaPt2:null,totalAreaPt2:10000},
    {pageId:'right',pageName:'right',pageIndex:1,widthPt:100,heightPt:100,widthMm:null,heightMm:null,aspectRatio:1,parity:'recto' as const,pageBounds:{top:15,left:140,bottom:115,right:240},marginsPt:null,marginsMm:null,liveAreaBounds:null,liveAreaPt2:null,totalAreaPt2:10000},
  ];
  const spread={spreadId:'spread-1',spreadIndex:0,spreadType:'document-spread',pageCount:2,pages,grid:{columnCount:null,columnWidthPt:null,gutterWidthPt:null,baselineGridPt:null,baselineGridConformance:null,isAsymmetric:null},whitespace:{totalWhitespaceRatio:null,internalLiveAreaWhitespaceRatio:null,marginWhitespaceRatio:null,contentAreaPt2:null},typography:{primaryBodyFontFamily:null,primaryBodyPointSizePt:null,primaryBodyLeadingPt:null,primaryHeadingFontFamily:null,primaryHeadingPointSizePt:null,headlineToBodyRatio:null,bodyLeadingRatio:null,detectedRoles:[],appliedParagraphStyles:[],appliedCharacterStyles:[]},occupancy:{imageCount:1,totalImageAreaPt2:400,imageOccupancyRatio:0.004,hasHeroImage:true,frames:[{frameId:'right-image',pageId:'right',bounds:{top:25,left:150,bottom:45,right:170},widthPt:20,heightPt:20,aspectRatio:1,orientation:'square',isHero:true}]},titleZone:{hasTitle:false,availability:'no-candidate',titleFrameId:null,pageId:null,verticalZone:null,horizontalZone:null,normalizedCentroid:null,normalizedBounds:null},threads:[]};
  const result=deriveArchetypeFromSpread(spread as never,'issue-1','issue-1.idml','a'.repeat(64),'era-1',0)!;
  const slot=result.slots.find(item=>item.targetFrameId==='right-image')!;
  assert.equal(slot.pageId,'right');
  assert.equal(slot.coordinateSpace,'page');
  assert.equal(slot.relativeBounds?.left,0.1);
  assert.equal(slot.relativeBounds?.right,0.3);
  const planningInput=toOfflinePlanningArchetype(result)!;
  assert.equal('status' in planningInput,false);
  assert.equal(planningInput.provenance.reviewLifecycleStatus,'inferred');
  assert.equal(toOfflinePlanningArchetype({...result,status:'rejected'}),null,'rejection cannot be stripped while provenance disagrees');
});

test('styles without active-story application do not contribute typography', () => {
  const style = {styleId:'p1',name:'Body',kind:'paragraph',basedOn:null,fontFamily:'Minion Pro',pointSize:10,leading:'14pt'};
  const result = extractTypographyHierarchy([], [style] as never, []);
  assert.equal(result.primaryBodyFontFamily,null);
  assert.deepEqual(result.appliedParagraphStyles,[]);
});

test('typography tokens include only styles explicitly applied to active visible stories',()=>{
  const styles=[
    {styleId:'p-body',name:'Body',kind:'paragraph',basedOn:null,fontFamily:'Source Serif 4',pointSize:10,leading:'14pt'},
    {styleId:'p-title',name:'Title',kind:'paragraph',basedOn:null,fontFamily:'Display Face',pointSize:30,leading:null},
  ];
  const stories=[{storyId:'story-1',filePath:'Stories/Story_1.xml',characterCount:100,wordCount:20,paragraphCount:1,sampleExcerpt:'',appliedParagraphStyles:['p-body'],appliedCharacterStyles:[],referencedByFrameIds:['frame-1'],referencedOnSpreadIds:['spread-1'],isActive:true,storyContext:'document-active',unsupportedConstructs:[]}];
  const frames=[{frameId:'frame-1',spreadId:'spread-1',spreadType:'document-spread',isVisible:true,parentStoryId:'story-1',parentStoryResolved:true,previousFrameId:null,nextFrameId:null,bounds:{top:0,left:0,bottom:10,right:10}}];
  const result=extractTypographyHierarchy(stories as never,styles as never,frames as never);
  assert.equal(result.primaryBodyFontFamily,'Source Serif 4');
  assert.equal(result.primaryBodyPointSizePt,10);
  assert.equal(result.primaryHeadingFontFamily,null);
  assert.deepEqual(result.appliedParagraphStyles,['Body']);
});

test('rule synthesis emits no unsupported rules or fabricated source anchors', () => {
  const empty={issueId:'i1',fileName:'i1.idml',sha256:'a'.repeat(64),documentFingerprint:'i1',spreads:[],aggregateBaselineGeometry:{trimWidthMm:null,trimHeightMm:null,defaultColumns:null,defaultMarginsMm:null},aggregateBaselineTypography:{primaryBodyFontFamily:null,primaryBodySizePt:null,primaryLeadingPt:null,primaryHeadlineFontFamily:null}} as unknown as ExtractedPublicationFeatures;
  const era=(...hashes:string[])=>({eraId:'era-1',contributingIssueHashes:hashes});
  assert.deepEqual(synthesizeDesignRules([empty],era('a'.repeat(64))),[]);
  const observed={...empty,spreads:[{spreadId:'spread-real',spreadIndex:0,spreadType:'document-spread',pageCount:1,pages:[{pageId:'page-real',pageName:'x',pageIndex:0}],grid:{},whitespace:{},typography:{primaryHeadingPointSizePt:null},occupancy:{},titleZone:{},threads:[]}],aggregateBaselineGeometry:{trimWidthMm:null,trimHeightMm:null,defaultColumns:2,defaultMarginsMm:null}} as unknown as ExtractedPublicationFeatures;
  const [rule]=synthesizeDesignRules([observed],era('a'.repeat(64)));
  assert.equal(rule.provenance.spreadId,'spread-real');
  assert.deepEqual(rule.provenance.frameIds,[]);
  assert.equal(rule.confidence,undefined);
  assert.equal(rule.confidenceAvailability,'uncalibrated');
  assert.equal(rule.supportCount,1);
  assert.equal(rule.supportingSources?.[0].sourceFileHash,'a'.repeat(64));
  const second={...observed,issueId:'i2',sha256:'b'.repeat(64)} as ExtractedPublicationFeatures;
  const supported=synthesizeDesignRules([observed,second],era('a'.repeat(64),'b'.repeat(64)));
  assert.ok(supported.every((item)=>item.supportCount===2&&item.supportingSources?.length===2));
  const contradictory={...second,aggregateBaselineGeometry:{...second.aggregateBaselineGeometry,defaultColumns:3}} as ExtractedPublicationFeatures;
  assert.deepEqual(synthesizeDesignRules([observed,contradictory],era('a'.repeat(64),'b'.repeat(64))),[]);
  assert.deepEqual(synthesizeDesignRules([observed,second],era('a'.repeat(64))),[],'out-of-era source must not contribute support or be silently ignored');
});

test('schema widening remains compatible with legacy fully populated provenance',()=>{
  const legacy=LayoutProvenanceSchema.parse({issueId:'issue-1',issueFileName:'issue-1.idml',sourceSha256:'a'.repeat(64),spreadId:'spread-1',pageId:'page-1',pageNumber:1,frameIds:['frame-1'],measurementConfidence:0.95,extractedAt:'2026-01-01T00:00:00.000Z',reviewLifecycleStatus:'inferred'});
  assert.equal(legacy.pageId,'page-1');
  assert.equal(legacy.measurementConfidence,0.95);
});

test('ambiguous or missing image page ownership does not fall back to a different page',()=>{
  const pages=extractPageGeometries({...baseSpread,pages:[{pageId:'left',name:'same',appliedMaster:null,geometricBounds:{top:0,left:0,bottom:100,right:100}},{pageId:'right',name:'same',appliedMaster:null,geometricBounds:{top:0,left:110,bottom:100,right:210}}]} as never,[],[]);
  const image={frameId:'unassigned',spreadId:'spread-1',spreadType:'document-spread',isVisible:true,pageName:'unknown',linkedResourceUri:null,bounds:{top:10,left:10,bottom:20,right:20}} as never;
  assert.equal(extractImageOccupancy([image],pages).imageOccupancyRatio,null);
});

function crossSpreadReport(withBodyStyle = false) {
  return {
    fileId: 'issue-cross-spread',
    fileName: 'cross-spread.idml',
    sha256: 'c'.repeat(64),
    documentFingerprint: 'fp-cross-spread',
    spreads: [
      {
        spreadId: 'spread-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          { pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 800, right: 600 } },
          { pageId: 'p2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 600, bottom: 800, right: 1200 } },
        ],
        textFrameIds: ['tf-1', 'tf-2'],
        imageFrameIds: [],
      },
      {
        spreadId: 'spread-2',
        filePath: 'Spreads/Spread_2.xml',
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [
          { pageId: 'p3', name: '3', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 800, right: 600 } },
        ],
        textFrameIds: ['tf-3'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        storyId: 'story-feature',
        filePath: 'Stories/Story_feature.xml',
        characterCount: 1500,
        wordCount: 250,
        paragraphCount: 5,
        sampleExcerpt: 'Feature lead',
        appliedParagraphStyles: withBodyStyle ? ['p-body'] : [],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['tf-1', 'tf-2', 'tf-3'],
        referencedOnSpreadIds: ['spread-1', 'spread-2'],
        isActive: true,
        storyContext: 'document-active',
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf-1',
        spreadId: 'spread-1',
        spreadType: 'document-spread',
        pageId: 'p1',
        pageName: '1',
        isVisible: true,
        parentStoryId: 'story-feature',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: 'tf-2',
        bounds: { top: 0, left: 0, bottom: 500, right: 200 },
      },
      {
        frameId: 'tf-2',
        spreadId: 'spread-1',
        spreadType: 'document-spread',
        pageId: 'p2',
        pageName: '2',
        isVisible: true,
        parentStoryId: 'story-feature',
        parentStoryResolved: true,
        previousFrameId: 'tf-1',
        nextFrameId: 'tf-3',
        bounds: { top: 0, left: 600, bottom: 500, right: 800 },
      },
      {
        frameId: 'tf-3',
        spreadId: 'spread-2',
        spreadType: 'document-spread',
        pageId: 'p3',
        pageName: '3',
        isVisible: true,
        parentStoryId: 'story-feature',
        parentStoryResolved: true,
        previousFrameId: 'tf-2',
        nextFrameId: null,
        bounds: { top: 0, left: 0, bottom: 500, right: 200 },
      },
    ],
    imageFrames: [],
    styles: withBodyStyle ? [
      { styleId: 'p-body', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: 'Serif', pointSize: 10, leading: '14pt' },
    ] : [],
  };
}

test('two-spread threaded story preserves cross-spread continuation without double-counting spread capacity', () => {
  const features = extractPublicationLayoutFeatures(crossSpreadReport() as never);
  assert.equal(features.spreads.length, 2);

  const [spread1, spread2] = features.spreads;
  assert.equal(spread1.threads.length, 1);
  assert.equal(spread2.threads.length, 1);

  for (const thread of [spread1.threads[0], spread2.threads[0]]) {
    assert.equal(thread.continuationType, 'cross-spread');
    assert.deepEqual(thread.frameIdsOrdered, ['tf-1', 'tf-2', 'tf-3']);
    assert.equal(thread.frameCount, 3);
    assert.equal(thread.pageSpanCount, 3);
    assert.equal(thread.hasCycle, false);
    assert.equal(thread.isReciprocal, true);
    // 3 frames * (200 * 500 = 100,000 pt^2) * 0.0042 = 1260 words
    assert.equal(thread.estimatedWordCapacity, 1260);
    assert.equal(thread.estimatedCharacterCapacity, 7560);
  }

  // Spread-local capacities must not double-count cross-spread frames
  assert.equal(spread1.threads[0].spreadWordCapacity, 840);
  assert.equal(spread2.threads[0].spreadWordCapacity, 420);

  const arch1 = deriveArchetypeFromSpread(spread1, 'issue-cross-spread', 'cross-spread.idml', 'c'.repeat(64), 'era-1', 0)!;
  const arch2 = deriveArchetypeFromSpread(spread2, 'issue-cross-spread', 'cross-spread.idml', 'c'.repeat(64), 'era-1', 1)!;
  assert.equal(arch1.metrics.wordCapacityEstimate, 840);
  assert.equal(arch2.metrics.wordCapacityEstimate, 420);
  assert.equal(arch1.measurementAvailability?.wordCapacity, 'estimated');
  assert.equal(arch2.measurementAvailability?.wordCapacity, 'estimated');
});

test('cross-spread text slots and provenance use only visible local frames in story order', () => {
  const report = crossSpreadReport(true);
  // A continuation may start on the right page of the next spread.
  const continuation = report.spreads[1];
  continuation.pageCount = 2;
  continuation.pages.unshift({
    pageId: 'blank', name: 'blank', appliedMaster: null, geometricBounds: { top: 0, left: -600, bottom: 800, right: 0 },
  });
  report.textFrames.reverse();
  const [spread1, spread2] = extractPublicationLayoutFeatures(report as never).spreads;
  const arch1 = deriveArchetypeFromSpread(spread1, report.fileId, report.fileName, report.sha256, 'era-1', 0)!;
  const arch2 = deriveArchetypeFromSpread(spread2, report.fileId, report.fileName, report.sha256, 'era-1', 1)!;
  const body1 = arch1.slots.find((slot) => slot.role === 'body-flow');
  const body2 = arch2.slots.find((slot) => slot.role === 'body-flow');
  assert.deepEqual([body1?.targetFrameId, body1?.pageId], ['tf-1', 'p1']);
  assert.deepEqual([body2?.targetFrameId, body2?.pageId], ['tf-3', 'p3']);
  assert.deepEqual(arch1.provenance.frameIds, ['tf-1', 'tf-2']);
  assert.deepEqual(arch2.provenance.frameIds, ['tf-3']);
  assert.equal(arch2.provenance.pageId, 'p3');
});

test('a hidden thread head and an unresolved page do not supply text slot targets', () => {
  const report = crossSpreadReport(true);
  report.textFrames[0].isVisible = false;
  report.textFrames[1].pageId = 'not-on-this-spread';
  const [spread] = extractPublicationLayoutFeatures(report as never).spreads;
  const arch = deriveArchetypeFromSpread(spread, report.fileId, report.fileName, report.sha256, 'era-1', 0)!;
  const body = arch.slots.find((slot) => slot.role === 'body-flow');
  assert.equal(body?.targetFrameId, 'tf-2');
  assert.equal(body?.pageId, undefined);
  assert.deepEqual(arch.provenance.frameIds, ['tf-2']);
  assert.equal(arch.provenance.pageId, undefined);
});

test('missing frame bounds return null thread capacity, unknown archetype word capacity, and honest retrieval diagnostic', () => {
  const stories = [
    {
      storyId: 'story-unmeasured',
      filePath: 'Stories/Story_unmeasured.xml',
      characterCount: 600,
      wordCount: 100,
      paragraphCount: 2,
      sampleExcerpt: 'Unmeasured',
      appliedParagraphStyles: [],
      appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-unmeasured'],
      referencedOnSpreadIds: ['spread-1'],
      isActive: true,
      storyContext: 'document-active',
      unsupportedConstructs: [],
    },
  ];
  const textFrames = [
    {
      frameId: 'tf-unmeasured',
      spreadId: 'spread-1',
      spreadType: 'document-spread',
      pageId: 'p1',
      pageName: '1',
      isVisible: true,
      parentStoryId: 'story-unmeasured',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: null,
    },
  ];

  const [thread] = extractStoryThreading(stories as never, textFrames as never);
  assert.equal(thread.estimatedWordCapacity, null);
  assert.equal(thread.estimatedCharacterCapacity, null);

  const features = extractPublicationLayoutFeatures({
    fileId: 'issue-unmeasured',
    fileName: 'unmeasured.idml',
    sha256: 'd'.repeat(64),
    documentFingerprint: 'fp-unmeasured',
    spreads: [
      {
        spreadId: 'spread-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [{ pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 800, right: 600 } }],
        textFrameIds: ['tf-unmeasured'],
        imageFrameIds: [],
      },
    ],
    stories,
    textFrames,
    imageFrames: [],
    styles: [],
  } as never);

  const archetype = deriveArchetypeFromSpread(features.spreads[0], 'issue-unmeasured', 'unmeasured.idml', 'd'.repeat(64), 'era-1', 0)!;
  assert.equal(archetype.measurementAvailability?.wordCapacity, 'unknown');
  assert.equal(archetype.metrics.wordCapacityEstimate, undefined);
  assert.equal(archetype.hardConstraints.minWords, undefined);
  assert.equal(archetype.hardConstraints.maxWords, undefined);
  assert.equal(archetype.softConstraints.optimalWords, undefined);

  const approvedCandidate = {
    ...archetype,
    status: 'approved' as const,
    provenance: {
      ...archetype.provenance,
      measurementConfidence: 0.9,
      reviewLifecycleStatus: 'approved' as const,
    },
  };
  const retrievalEval = evaluateHardConstraints(approvedCandidate, {
    targetDesignEraId: 'era-1',
    manuscriptMetrics: {
      wordCount: 500,
      imageCount: 0,
      tableCount: 0,
      footnoteCount: 0,
    },
    editorialPreferences: {
      targetPageBudget: 1,
      allowPageBudgetFlexibility: false,
    },
  } as never);

  assert.equal(retrievalEval.passed, false);
  assert.equal(retrievalEval.reason?.code, 'HARD_CONSTRAINT_VIOLATION');
  assert.equal(retrievalEval.reason?.disqualificationDetail, 'word capacity unknown');
});

test('Turkish typography styles classify accurately, unmatched styles become unclassified, and eras/rules stay populated', () => {
  const styles = [
    { styleId: 'p-baslik', name: 'Başlık', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 28, leading: '32pt' },
    { styleId: 'p-alt', name: 'Alt Başlık', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 15, leading: '19pt' },
    { styleId: 'p-ara', name: 'Ara Başlık', kind: 'paragraph', basedOn: null, fontFamily: 'Sans Bold', pointSize: 13, leading: '16pt' },
    { styleId: 'p-resim', name: 'Resim Altı', kind: 'paragraph', basedOn: null, fontFamily: 'Sans Regular', pointSize: 8.5, leading: '11pt' },
    { styleId: 'p-alinti', name: 'Alıntı', kind: 'paragraph', basedOn: null, fontFamily: 'Serif Italic', pointSize: 13, leading: '17pt' },
    { styleId: 'p-imza', name: 'İmza', kind: 'paragraph', basedOn: null, fontFamily: 'Sans Medium', pointSize: 9, leading: '12pt' },
    { styleId: 'p-dipnot', name: 'Dipnot', kind: 'paragraph', basedOn: null, fontFamily: 'Body Serif', pointSize: 7.5, leading: '9.5pt' },
    { styleId: 'p-govde', name: 'Gövde Metni', kind: 'paragraph', basedOn: null, fontFamily: 'Body Serif', pointSize: 10, leading: '14pt' },
    { styleId: 'p-kutu', name: 'Kutu Notu', kind: 'paragraph', basedOn: null, fontFamily: 'Sans Regular', pointSize: 9.5, leading: '12.5pt' },
  ];
  const stories = [{
    storyId: 'story-tr',
    filePath: 'Stories/Story_tr.xml',
    characterCount: 500,
    wordCount: 90,
    paragraphCount: 9,
    sampleExcerpt: '',
    appliedParagraphStyles: styles.map((s) => s.styleId),
    appliedCharacterStyles: [],
    referencedByFrameIds: ['frame-tr'],
    referencedOnSpreadIds: ['spread-1'],
    isActive: true,
    storyContext: 'document-active',
    unsupportedConstructs: [],
  }];
  const frames = [{
    frameId: 'frame-tr',
    spreadId: 'spread-1',
    spreadType: 'document-spread',
    isVisible: true,
    parentStoryId: 'story-tr',
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    bounds: { top: 0, left: 0, bottom: 100, right: 100 },
  }];

  const result = extractTypographyHierarchy(stories as never, styles as never, frames as never);
  const roleByStyle = new Map(result.detectedRoles.map((r) => [r.styleName, r.role]));

  assert.equal(roleByStyle.get('Başlık'), 'headline');
  assert.equal(roleByStyle.get('Alt Başlık'), 'subtitle');
  assert.equal(roleByStyle.get('Ara Başlık'), 'heading');
  assert.equal(roleByStyle.get('Resim Altı'), 'caption');
  assert.equal(roleByStyle.get('Alıntı'), 'pullquote');
  assert.equal(roleByStyle.get('İmza'), 'byline');
  assert.equal(roleByStyle.get('Dipnot'), 'footnote');
  assert.equal(roleByStyle.get('Gövde Metni'), 'body');
  assert.equal(roleByStyle.get('Kutu Notu'), 'unclassified');

  assert.equal(result.primaryBodyFontFamily, 'Body Serif');
  assert.equal(result.primaryBodyPointSizePt, 10);
  assert.equal(result.primaryBodyLeadingPt, 14);
  assert.equal(result.primaryHeadingFontFamily, 'Display Serif');
  assert.equal(result.primaryHeadingPointSizePt, 28);

  const pub: ExtractedPublicationFeatures = {
    issueId: 'issue-tr-1',
    fileName: 'sayi-1.idml',
    sha256: 'c'.repeat(64),
    documentFingerprint: 'fp-tr-1',
    spreads: [{
      spreadId: 'spread-1',
      spreadIndex: 0,
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [{ pageId: 'page-1', pageName: '1', pageIndex: 0, widthPt: 595, heightPt: 842, widthMm: 210, heightMm: 297, aspectRatio: 0.71, parity: 'recto', pageBounds: { top: 0, left: 0, bottom: 842, right: 595 }, marginsPt: { top: 36, bottom: 36, inside: 42, outside: 36 }, marginsMm: { top: 12.7, bottom: 12.7, inside: 14.8, outside: 12.7 }, liveAreaBounds: { top: 36, left: 42, bottom: 806, right: 559 }, liveAreaPt2: 398090, totalAreaPt2: 500990 }],
      grid: { columnCount: 2, columnWidthPt: 250, gutterWidthPt: 17, baselineGridPt: 14, baselineGridConformance: 1, isAsymmetric: false },
      whitespace: { totalWhitespaceRatio: 0.3, internalLiveAreaWhitespaceRatio: 0.2, marginWhitespaceRatio: 0.2, contentAreaPt2: 350000 },
      typography: result,
      occupancy: { imageCount: 0, totalImageAreaPt2: 0, imageOccupancyRatio: 0, hasHeroImage: false, frames: [] },
      titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
      threads: [],
    }],
    aggregateBaselineGeometry: {
      trimWidthMm: 210,
      trimHeightMm: 297,
      defaultColumns: 2,
      defaultMarginsMm: { top: 12.7, bottom: 12.7, inside: 14.8, outside: 12.7 },
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: result.primaryBodyFontFamily,
      primaryBodySizePt: result.primaryBodyPointSizePt,
      primaryLeadingPt: result.primaryBodyLeadingPt,
      primaryHeadlineFontFamily: result.primaryHeadingFontFamily,
    },
  };

  const eras = partitionDesignEras([pub], 'Türkçe Dergi', { 'issue-tr-1': 1 });
  assert.ok(eras.length > 0, 'partitionDesignEras must emit an era when primary body typography tokens are populated');
  const rules = synthesizeDesignRules([pub], { eraId: eras[0].eraId, contributingIssueHashes: [pub.sha256] });
  assert.ok(rules.some((rule) => rule.predicate.metricName === 'primaryBodyPointSizePt'), 'synthesizeDesignRules must emit body typography rule');
});

test('extractTitlePlacementZones recognizes Turkish title object styles and deriveArchetypeFromSpread emits a headline slot', () => {
  const pages = extractPageGeometries({
    ...baseSpread,
    pages: [{ pageId: 'page-tr', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 200, right: 150 } }],
  } as never, [], []);

  for (const objectStyle of ['Başlık', 'Ana Başlık', 'ANA BAŞLIK', 'ANA BAS\u0327LIK', 'ANA BAŞLİK', 'Ana bas\u0327l\u0131k']) {
    const titleFrame = {
      frameId: `title-${objectStyle}`,
      spreadId: 'spread-1',
      spreadType: 'document-spread',
      isVisible: true,
      pageId: 'page-tr',
      parentStoryId: null,
      parentStoryResolved: false,
      previousFrameId: null,
      nextFrameId: null,
      objectStyle,
      bounds: { top: 10, left: 15, bottom: 40, right: 135 },
    };

    const titleZone = extractTitlePlacementZones([titleFrame] as never, pages);
    assert.equal(titleZone.availability, 'observed', `Expected observed titleZone for objectStyle "${objectStyle}"`);
    assert.equal(titleZone.hasTitle, true);
    assert.equal(titleZone.titleFrameId, titleFrame.frameId);

    const spread = {
      spreadId: 'spread-1',
      spreadIndex: 0,
      spreadType: 'document-spread',
      pageCount: 1,
      pages,
      grid: { columnCount: 2, columnWidthPt: 60, gutterWidthPt: 10, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
      whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
      typography: { primaryBodyFontFamily: null, primaryBodyPointSizePt: null, primaryBodyLeadingPt: null, primaryHeadingFontFamily: null, primaryHeadingPointSizePt: null, headlineToBodyRatio: null, bodyLeadingRatio: null, detectedRoles: [], appliedParagraphStyles: [], appliedCharacterStyles: [] },
      occupancy: { imageCount: 0, totalImageAreaPt2: null, imageOccupancyRatio: null, hasHeroImage: false, frames: [] },
      titleZone,
      threads: [],
    };
    const archetype = deriveArchetypeFromSpread(spread as never, 'issue-tr', 'issue-tr.idml', 'd'.repeat(64), 'era-1', 0);
    assert.ok(archetype, 'Expected archetype derivation to succeed');
    assert.ok(archetype.slots.some((slot) => slot.role === 'headline'), `Expected headline slot for objectStyle "${objectStyle}"`);
  }
});

test('extractTypographyHierarchy classifies ANA BAŞLIK variants (precomposed/decomposed ş and dotted/dotless I) as headline', () => {
  const styles = [
    { styleId: 'p-ana-upper', name: 'ANA BAŞLIK', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 11, leading: '14pt' },
    { styleId: 'p-ana-decomposed', name: 'ANA BAS\u0327LIK', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 11, leading: '14pt' },
    { styleId: 'p-ana-dotted', name: 'ANA BAŞLİK', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 11, leading: '14pt' },
    { styleId: 'p-ana-dotless', name: 'Ana bas\u0327l\u0131k', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 11, leading: '14pt' },
  ];
  const stories = [{
    storyId: 'story-ana',
    filePath: 'Stories/Story_ana.xml',
    characterCount: 120,
    wordCount: 20,
    paragraphCount: 4,
    sampleExcerpt: '',
    appliedParagraphStyles: styles.map((s) => s.styleId),
    appliedCharacterStyles: [],
    referencedByFrameIds: ['frame-ana'],
    referencedOnSpreadIds: ['spread-1'],
    isActive: true,
    storyContext: 'document-active',
    unsupportedConstructs: [],
  }];
  const frames = [{
    frameId: 'frame-ana',
    spreadId: 'spread-1',
    spreadType: 'document-spread',
    isVisible: true,
    parentStoryId: 'story-ana',
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    bounds: { top: 0, left: 0, bottom: 100, right: 100 },
  }];

  const result = extractTypographyHierarchy(stories as never, styles as never, frames as never);
  const roleByStyle = new Map(result.detectedRoles.map((r) => [r.styleName, r.role]));
  for (const style of styles) {
    assert.equal(roleByStyle.get(style.name), 'headline', `Expected headline role for IDML paragraph style "${style.name}"`);
  }
});

test('multi-style body and headline typography deterministically selects primary styles by usage and canonical priority', () => {
  const styles = [
    { styleId: 'p-body-first', name: 'Body First', kind: 'paragraph', basedOn: 'p-body-main', fontFamily: 'Source Serif 4', pointSize: 10.5, leading: '14.5pt' },
    { styleId: 'p-body-main', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: 'Minion Pro', pointSize: 10, leading: '14pt' },
    { styleId: 'p-head-kicker', name: 'Headline Small', kind: 'paragraph', basedOn: 'p-head-main', fontFamily: 'Display Sans', pointSize: 20, leading: '24pt' },
    { styleId: 'p-head-main', name: 'Headline', kind: 'paragraph', basedOn: null, fontFamily: 'Display Serif', pointSize: 32, leading: '36pt' },
  ];
  const stories = [
    {
      storyId: 'story-1', filePath: 'Stories/Story_1.xml', characterCount: 800, wordCount: 140, paragraphCount: 5, sampleExcerpt: '',
      appliedParagraphStyles: ['p-head-main', 'p-body-main', 'p-body-first'], appliedCharacterStyles: [],
      referencedByFrameIds: ['frame-1'], referencedOnSpreadIds: ['spread-1'], isActive: true, storyContext: 'document-active', unsupportedConstructs: [],
    },
    {
      storyId: 'story-2', filePath: 'Stories/Story_2.xml', characterCount: 1200, wordCount: 220, paragraphCount: 8, sampleExcerpt: '',
      appliedParagraphStyles: ['p-head-kicker', 'p-body-main'], appliedCharacterStyles: [],
      referencedByFrameIds: ['frame-2'], referencedOnSpreadIds: ['spread-1'], isActive: true, storyContext: 'document-active', unsupportedConstructs: [],
    },
  ];
  const frames = [
    { frameId: 'frame-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: 'story-1', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: { top: 50, left: 50, bottom: 300, right: 300 } },
    { frameId: 'frame-2', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: 'story-2', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: { top: 320, left: 50, bottom: 700, right: 500 } },
  ];

  const result = extractTypographyHierarchy(stories as never, styles as never, frames as never);
  assert.equal(result.primaryBodyFontFamily, 'Minion Pro');
  assert.equal(result.primaryBodyPointSizePt, 10);
  assert.equal(result.primaryBodyLeadingPt, 14);
  assert.equal(result.primaryHeadingFontFamily, 'Display Serif');
  assert.equal(result.primaryHeadingPointSizePt, 32);
  assert.equal(result.headlineToBodyRatio, 3.2);
  assert.equal(result.bodyLeadingRatio, 1.4);
});

test('mixed-column spreads compute area-weighted dominant columnCount, per-column width, and asymmetry', () => {
  const pages = extractPageGeometries({
    ...baseSpread,
    pages: [{ pageId: 'page-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
  } as never, [], []);

  const uniformFrames = [
    { frameId: 'f-body-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', columnCount: 2, bounds: { top: 130, left: 50, bottom: 450, right: 545 } },
    { frameId: 'f-body-2', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', columnCount: 2, bounds: { top: 460, left: 50, bottom: 780, right: 545 } },
  ];
  const uniformGrid = extractGridStructure(uniformFrames as never, [], pages);
  assert.equal(uniformGrid.columnCount, 2);
  assert.equal(uniformGrid.columnWidthPt, 247.5);
  assert.equal(uniformGrid.isAsymmetric, false);

  const mixedFrames = [
    { frameId: 'f-head', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', columnCount: 1, bounds: { top: 50, left: 50, bottom: 110, right: 545 } },
    ...uniformFrames,
  ];
  const mixedGrid = extractGridStructure(mixedFrames as never, [], pages);
  assert.equal(mixedGrid.columnCount, 2);
  assert.equal(mixedGrid.columnWidthPt, 247.5);
  assert.equal(mixedGrid.isAsymmetric, true);

  const asymmetricFrames = [
    { frameId: 'f-main', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', columnCount: 2, bounds: { top: 100, left: 50, bottom: 750, right: 450 } },
    { frameId: 'f-side', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'page-1', columnCount: 2, bounds: { top: 100, left: 460, bottom: 750, right: 560 } },
  ];
  const asymGrid = extractGridStructure(asymmetricFrames as never, [], pages);
  assert.equal(asymGrid.columnCount, 2);
  assert.equal(asymGrid.columnWidthPt, 170);
  assert.equal(asymGrid.isAsymmetric, true);
});

test('threading uses usableFrameBounds, removes 50-word floor on null/zero bounds, and scales with body typography', () => {
  const story = {
    storyId: 'st-1', filePath: 'Stories/Story_1.xml', characterCount: 100, wordCount: 20, paragraphCount: 1, sampleExcerpt: '',
    appliedParagraphStyles: [], appliedCharacterStyles: [], referencedByFrameIds: ['f-1'], referencedOnSpreadIds: ['spread-1'],
    isActive: true, storyContext: 'document-active', unsupportedConstructs: [],
  };

  const nullBoundFrames = [
    { frameId: 'f-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: 'st-1', bounds: null },
  ];
  const [nullThread] = extractStoryThreading([story] as never, nullBoundFrames as never);
  assert.equal(nullThread.estimatedWordCapacity, null);
  assert.equal(nullThread.estimatedCharacterCapacity, null);

  const ambiguousFrames = [
    { frameId: 'f-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: 'st-1', resolutionConfidence: 'ambiguous', bounds: { top: 0, left: 0, bottom: 500, right: 500 } },
  ];
  const [ambiguousThread] = extractStoryThreading([story] as never, ambiguousFrames as never);
  assert.equal(ambiguousThread.estimatedWordCapacity, null);

  const validFrames = [
    { frameId: 'f-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, parentStoryId: 'st-1', bounds: { top: 0, left: 0, bottom: 500, right: 200 } },
  ];
  const [baselineThread] = extractStoryThreading([story] as never, validFrames as never);
  const [denseThread] = extractStoryThreading([story] as never, validFrames as never, { primaryBodyPointSizePt: 8, primaryBodyLeadingPt: 10 });
  const [largeThread] = extractStoryThreading([story] as never, validFrames as never, { primaryBodyPointSizePt: 14, primaryBodyLeadingPt: 20 });
  assert.equal(baselineThread.estimatedWordCapacity, 420);
  assert.ok(denseThread.estimatedWordCapacity !== null && baselineThread.estimatedWordCapacity !== null && denseThread.estimatedWordCapacity > baselineThread.estimatedWordCapacity);
  assert.ok(largeThread.estimatedWordCapacity !== null && baselineThread.estimatedWordCapacity !== null && largeThread.estimatedWordCapacity < baselineThread.estimatedWordCapacity);
});

test('frame-envelope margin inference excludes full-bleed frames, tags provenance, and unblocks partitionDesignEras', () => {
  const spread = {
    spreadId: 'spread-1', filePath: 'Spreads/Spread_1.xml', spreadType: 'document-spread' as const, pageCount: 2,
    pages: [
      { pageId: 'p-left', name: '10', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
      { pageId: 'p-right', name: '11', appliedMaster: null, geometricBounds: { top: 0, left: 595, bottom: 842, right: 1190 } },
    ],
    textFrameIds: ['tf-left'], imageFrameIds: ['img-bleed-left', 'img-bleed-right'],
  };
  const textFrames = [
    { frameId: 'tf-left', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'p-left', parentStoryId: 'st-1', columnCount: 2, bounds: { top: 60, left: 50, bottom: 782, right: 535 } },
  ];
  const imageFrames = [
    // Full-bleed frame on left page must be excluded so margins stay 60/60/60/50 instead of collapsing to 0
    { frameId: 'img-bleed-left', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'p-left', linkedResourceUri: null, bounds: { top: -9, left: -9, bottom: 851, right: 604 } },
    // Full-bleed-only frame on right page leaves right page with null margins
    { frameId: 'img-bleed-right', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: 'p-right', linkedResourceUri: null, bounds: { top: 0, left: 595, bottom: 842, right: 1190 } },
  ];

  const [leftPage, rightPage] = extractPageGeometries(spread as never, textFrames as never, imageFrames as never);
  assert.equal(leftPage.marginsSource, 'frame-envelope-inferred');
  assert.deepEqual(leftPage.marginsPt, { top: 60, bottom: 60, inside: 60, outside: 50 });
  assert.deepEqual(leftPage.liveAreaBounds, { top: 60, left: 50, bottom: 782, right: 535 });
  assert.equal(rightPage.marginsPt, null);
  assert.equal(rightPage.marginsSource, 'unknown');

  const report = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'issue-10',
    fileName: 'issue-10.idml',
    sha256: 'e'.repeat(64),
    documentFingerprint: 'fp-10',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '19.0',
    status: 'parsed' as const,
    previewMode: 'approximate-structural-idml' as const,
    counts: { zipEntries: 1, totalUncompressedBytes: 100, spreads: 1, masterSpreads: 0, pages: 2, storiesTotal: 1, storiesActive: 1, storiesOrphan: 0, storiesMasterOnly: 0, textFrames: 1, imageFrames: 2, nestedGroupFrames: 0, paragraphStyles: 2, characterStyles: 0, objectStyles: 0, swatches: 0 },
    zipManifest: [],
    spreads: [spread],
    stories: [{
      storyId: 'st-1', filePath: 'Stories/Story_1.xml', characterCount: 600, wordCount: 100, paragraphCount: 5, sampleExcerpt: '',
      appliedParagraphStyles: ['p-head', 'p-body', 'p-sub', 'p-byline', 'p-quote', 'p-fn', 'p-tbl'], appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-left'], referencedOnSpreadIds: ['spread-1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [],
      isActive: true, storyContext: 'document-active' as const, editSafety: 'safe-editable' as const, unsupportedConstructs: [],
    }],
    textFrames,
    imageFrames,
    styles: [
      { styleId: 'p-head', name: 'Başlık', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Display Serif', pointSize: 28, leading: '32pt' },
      { styleId: 'p-body', name: 'Gövde Metni', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Minion Pro', pointSize: 10, leading: '14pt' },
      { styleId: 'p-sub', name: 'Alt Başlık', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Display Serif', pointSize: 15, leading: '18pt' },
      { styleId: 'p-byline', name: 'Yazar', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Sans', pointSize: 9, leading: '12pt' },
      { styleId: 'p-quote', name: 'Alıntı', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Serif Italic', pointSize: 13, leading: '16pt' },
      { styleId: 'p-fn', name: 'Dipnot', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Minion Pro', pointSize: 8, leading: '10pt' },
      { styleId: 'p-tbl', name: 'Tablo', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Sans', pointSize: 9, leading: '11pt' },
    ],
    swatches: [],
    fonts: [],
    findings: [],
    isSampleData: false,
  };

  const features = extractPublicationLayoutFeatures(report as never);
  assert.equal(features.aggregateBaselineGeometry.marginsSource, 'frame-envelope-inferred');
  assert.ok(features.aggregateBaselineGeometry.defaultMarginsMm !== null);

  const eras = partitionDesignEras([features], 'Test Magazine', { 'issue-10': 10 });
  assert.equal(eras.length, 1);
  assert.equal(eras[0].baselineGeometry.defaultColumns, 2);

  const archetype = deriveArchetypeFromSpread(features.spreads[0], features.issueId, features.fileName, features.sha256, eras[0].eraId, 0)!;
  assert.equal(archetype.measurementAvailability?.margins, 'inferred-envelope');
  assert.equal(archetype.grid.marginsSource, 'frame-envelope-inferred');
  // Both pages have full-bleed background images (imageOccupancyRatio = 1.0 >= 0.45) -> photo-essay
  assert.equal(archetype.contentRole, 'photo-essay');
  assert.equal(archetype.hardConstraints.supportsTables, true);
  assert.equal(archetype.hardConstraints.supportsFootnotes, true);

  const slotRoles = new Set(archetype.slots.map((s) => s.role));
  for (const expectedRole of ['headline', 'body-flow', 'subtitle', 'byline', 'pullquote', 'footnote-zone', 'table-zone']) {
    assert.ok(slotRoles.has(expectedRole as never), `Expected derived archetype to include slot role "${expectedRole}"`);
  }

  // Verify retrieval filters and scoring accept the derived archetype once approved
  const approvedArchetype = {
    ...archetype,
    status: 'approved' as const,
    provenance: { ...archetype.provenance, reviewLifecycleStatus: 'approved' as const, measurementConfidence: 0.9 },
  };
  const retrievalRequest = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    targetDesignEraId: eras[0].eraId,
    editorialContentRole: 'photo-essay' as const,
    manuscriptMetrics: {
      wordCount: approvedArchetype.softConstraints.optimalWords ?? 1000,
      characterCount: 6000,
      imageCount: 2,
      tableCount: 1,
      footnoteCount: 2,
      pullquoteCount: 1,
      hasSubtitle: true,
      hasByline: true,
    },
    editorialPreferences: { targetPageBudget: 2, allowPageBudgetFlexibility: false },
  };
  const filterResult = evaluateHardConstraints(approvedArchetype, retrievalRequest as never);
  assert.equal(filterResult.passed, true, `Expected hard constraints to pass, got: ${JSON.stringify(filterResult.reason)}`);
  const scored = scoreCandidateArchetype(approvedArchetype, retrievalRequest as never);
  assert.equal(scored.factorBreakdown.structuralFit.score, 1);

  // Verify 2-thread hero spread without interview styles is classified as essay, not interview
  const twoThreadHeroSpread = {
    ...features.spreads[0],
    occupancy: {
      ...features.spreads[0].occupancy,
      imageCount: 1,
      imageOccupancyRatio: 0.25,
      hasHeroImage: true,
      frames: features.spreads[0].occupancy.frames.slice(0, 1),
    },
    threads: [
      features.spreads[0].threads[0],
      { ...features.spreads[0].threads[0], storyId: 'st-2', frameIdsOrdered: ['tf-right'] },
    ],
  };
  const heroArchetype = deriveArchetypeFromSpread(twoThreadHeroSpread, features.issueId, features.fileName, features.sha256, eras[0].eraId, 0)!;
  assert.equal(heroArchetype.contentRole, 'essay');
});
