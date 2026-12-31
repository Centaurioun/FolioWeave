import test from 'node:test';
import assert from 'node:assert/strict';
import { alignStory, needsAlignment } from '../src/server/production/revision-alignment.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/index.ts';
import { recentStyleHistory } from '../src/server/production/style-consensus.ts';
import { overflowReview } from '../src/server/production/overflow-review.ts';
import { PagePolicy } from '../src/server/production/pages.ts';
import { controlledIssue } from '../tools/controlled-issue.ts';
import { reconcileEditableRtf } from '../src/server/production/w01-note-review/rtf-readback.ts';
import { rtfHeader } from '../src/server/production/editable-word.ts';

test('P17 compares actual RTF cell order, escaped characters and row boundaries', () => {
  const ir = {
    notes: { definitions: [] },
    blocks: [
      { id: 'table', kind: 'table', table: { rows: [{ cells: [{ text: 'İ{a}' }, { text: 'b\nc' }] }] } },
    ],
  } as unknown as Parameters<typeof reconcileEditableRtf>[0];
  const rtf =
    rtfHeader +
    String.raw`\trowd\trgaph60 \cellx4200 \cellx8400 \pard\intbl \u304?\{a\}\cell \pard\intbl b\par c\cell \row \pard }`;
  const readback = reconcileEditableRtf(ir, rtf);
  assert.equal(readback.cells, 2);
  assert.equal(readback.nativeVerified, false);
  for (const broken of [rtf.replace('304', '305'), rtf.replace('b', 'X'), rtf.slice(0, -1), rtf + 'x'])
    assert.throws(() => reconcileEditableRtf(ir, broken), /READBACK/);
});

test('P19 selects only latest independent plans from identical templates', () => {
  const rows = ['a', 'b', 'a', 'c', 'current', 'other'].map((planId, created) => ({
    planId,
    created,
    layoutSha256: planId === 'other' ? 'changed' : 'same',
    requestId: String(created),
  }));
  assert.deepEqual(recentStyleHistory(rows, 'current', 'same', 3), ['3', '2', '1']);
  assert.deepEqual(recentStyleHistory([...rows].reverse(), 'current', 'same', 2), ['3', '2']);
});

test('P20 no guessed overflow, retries or unlocked page additions', () => {
  const measurement = {
    state: 'unknown',
    failure: 'NATIVE_OVERSET_DETECTED',
    measuredOverset: { positions: [3], trackingRestored: true },
  };
  const check = (positions: number[], fixedStarts: unknown[] = []) =>
    overflowReview(measurement, positions, PagePolicy.parse({ fixedStarts }), 1);
  assert.equal(check([1, 3]).candidatePages, 1);
  assert.equal(check([1, 3]).requiresReconciliation, true);
  assert.equal(check([1, 3]).automaticRetry, false);
  assert.equal(check([3, 4]).candidatePages, 0);
  assert.equal(check([3], [{ position: 3, page: 5 }]).candidatePages, 0);
  assert.throws(() => check([1]), /SCOPE/);
  assert.throws(
    () => overflowReview({ ...measurement, state: 'succeeded' }, [3], PagePolicy.parse({}), 1),
    /MEASURED/,
  );
});

const paragraph = (text: string) => ({
  text,
  runs: [{ text, formatting: { bold: false } }],
  styleName: 'Body',
});
function revise(source: string[], previous: string[], next: string[]) {
  const xml =
    '<Story Self="s">' +
    source
      .map(
        (text, i) =>
          '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Base"><Content>' +
          text +
          '</Content>' +
          (i === source.length - 1 ? '' : '<Br/>') +
          '</CharacterStyleRange></ParagraphStyleRange>',
      )
      .join('') +
    '</Story>';
  const spans = [...xml.matchAll(/<ParagraphStyleRange[^>]*>[\s\S]*?<\/ParagraphStyleRange>/g)];
  const current = extractStoryParagraphsFromXml(xml);
  const result = alignStory({
    before: previous.map(paragraph),
    after: next.map(paragraph),
    xml,
    spans,
    current,
    position: 1,
    localReview: false,
    edits: [],
    preserved: [],
    reviewBytes: 0,
  });
  const actual = extractStoryParagraphsFromXml(result.xml);
  assert.deepEqual(
    actual.map((p) => p.text),
    result.expected.map((p) => p.text),
  );
  return actual.map((p) => p.text);
}
test('P21 keeps manual edits while moving, inserting or removing distinct paragraphs', () => {
  assert.equal(needsAlignment(['A', 'B'].map(paragraph), ['B', 'A'].map(paragraph)), true);
  assert.deepEqual(revise(['A!', 'B'], ['A', 'B'], ['B', 'İ & $&', 'A']), ['B', 'İ & $&', 'A!']);
  assert.deepEqual(revise(['A!', 'B'], ['A', 'B'], ['A']), ['A!']);
  assert.throws(() => revise(['A!', 'B'], ['A', 'B'], ['B']), /MANUAL_REVISION/);
  assert.throws(() => revise(['A', 'A'], ['A', 'A'], ['A']), /MANUAL_REVISION/);
});

test('P23 disallowed stages never queue a proposal and existing pending IDs survive timeout', async () => {
  const selection = { projectId: 'project-1', runRef: 'a'.repeat(64) };
  const view = {
    ...selection,
    publicationApproved: false,
    readyToPropose: true,
    requiresPairedEditor: true,
    stage: 'compose_idml',
    expectedDigest: 'b'.repeat(64),
  };
  const invoke = async (data: unknown) =>
    controlledIssue(
      {
        async callTool({ name }: { name: string }) {
          assert.equal(name, 'resume_issue_run');
          return { content: [{ type: 'text', text: JSON.stringify(data) }] };
        },
      } as unknown as Parameters<typeof controlledIssue>[0],
      { ...selection, allowedStages: ['bind_stories'] },
    );
  const stopped = await invoke(view);
  assert.ok('stop' in stopped);
  assert.equal(stopped.stop, 'stage-not-permitted');
  const pending = { ...view, readyToPropose: false, reason: 'await-editor', requestId: 'c'.repeat(64) };
  const result = await invoke(pending);
  assert.ok('view' in result);
  assert.equal(result.view.requestId, pending.requestId);
  assert.equal(result.proposed, 0);
});

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { correctMeasuredOverset, MeasuredOverflow } from '../packages/native-bridge/src/controlled-fit.ts';

test('P20 actual host tracking handler rolls back the synthetic document before reporting overflow', async () => {
  const js = readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx', 'utf8');
  const handler = js.slice(
    js.indexOf('  function handleBoundedTracking('),
    js.indexOf('  function handleInspectComposedDocument('),
  );
  const style = { tracking: 0 };
  const story = {
    id: 12,
    overflows: true,
    texts: [style],
    contents: 'ABC',
    characters: { length: 3 },
    paragraphs: { length: 1 },
    textContainers: [{ id: 9, visible: true, locked: false, itemLayer: { locked: false, visible: true } }],
  };
  const history: number[] = [];
  const doc = {
    id: 10,
    saved: false,
    stories: [story],
    recompose() {
      history.push(style.tracking);
    },
  };
  const execute = runInNewContext(
    handler + '\nhandleBoundedTracking',
    {
      app: { documents: [doc] },
      findExactTargetDocument: () => doc,
      readUniformTracking: () => style.tracking,
      getModalState: () => false,
      isSafeInt: Number.isSafeInteger,
      numericId: String,
      readCollection: (items: unknown) => items,
    },
    { timeout: 1000 },
  );
  const input = {
    report: {
      recomposed: true,
      stories: [
        {
          id: '12',
          overset: true,
          context: 'document-active',
          uniformTracking: 0,
          contents: 'ABC',
          characterCount: 3,
          paragraphCount: 1,
          containerFrameIds: ['9'],
        },
      ],
      textFrames: [{ id: '9', storyId: '12', visible: true, pageId: '1' }],
    },
    source: { issueStories: [{ position: 2, blocks: [{ text: 'ABC' }], frameIds: ['9'] }] },
    consent: { mode: 'uniform-zero-tracking-v1', maximum: 10 },
    nativeDocumentId: 10,
    runDir: 'unused',
    runner: async ({ params }: { params: unknown }) => ({ parsedResult: execute(params) }),
  } as unknown as Parameters<typeof correctMeasuredOverset>[0];
  await assert.rejects(
    correctMeasuredOverset(input),
    (error) => error instanceof MeasuredOverflow && error.trackingRestored && error.positions.join(',') === '2',
  );
  assert.deepEqual(history, [-5, -10, 0]);
  assert.equal(story.contents, 'ABC');
  assert.equal(style.tracking, 0);
});

test('P23 concurrent step change never counts a submission or widens stage access', async () => {
  const selection = { projectId: 'project-1', runRef: 'a'.repeat(64) };
  const digest = 'c'.repeat(64);
  const calls: string[] = [];
  const client = {
    async callTool(request: { name: string; arguments: Record<string, unknown> }) {
      calls.push(request.name);
      if (request.name === 'run_controlled_issue') {
        assert.deepEqual(request.arguments.allowedStages, ['bind_stories']);
        assert.equal(request.arguments.expectedFirstDigest, digest);
        assert.equal(request.arguments.maxProposals, 1);
      }
      const view =
        request.name === 'resume_issue_run'
          ? { readyToPropose: true, stage: 'bind_stories', requiresPairedEditor: true, expectedDigest: digest }
          : { view: { reason: 'step-changed' } };
      return {
        content: [
          { type: 'text', text: JSON.stringify({ ...selection, ...view, publicationApproved: false }) },
        ],
      };
    },
  } as unknown as Parameters<typeof controlledIssue>[0];
  const result = await controlledIssue(client, { ...selection, allowedStages: ['bind_stories'] });
  assert.deepEqual(calls, ['resume_issue_run', 'run_controlled_issue']);
  assert.equal(result.proposed, 0);
  assert.ok('view' in result && result.view.reason === 'step-changed');
});

import { compareReturnedStory } from '../src/server/production/returned-word.ts';

test('P17 compares returned IDML by cell and note location, refuses unsupported objects', () => {
  const ir = {
    blocks: [
      { kind: 'paragraph', text: 'A&B', noteReferences: [{ kind: 'footnote', noteId: '1', anchorUtf16: 1 }] },
      {
        kind: 'table',
        table: {
          rows: [
            {
              cells: [
                {
                  gridStart: 0,
                  gridSpan: 1,
                  verticalMerge: 'none',
                  horizontalMerge: 'none',
                  nestedTables: [],
                  text: 'İç',
                },
              ],
            },
          ],
        },
      },
    ],
    notes: { definitions: [{ kind: 'footnote', id: '1', text: 'Not', resolution: 'linked' }], issues: [] },
  } as unknown as Parameters<typeof compareReturnedStory>[0];
  const para = (body: string) =>
    '<ParagraphStyleRange><CharacterStyleRange>' + body + '</CharacterStyleRange></ParagraphStyleRange>';
  const story =
    '<?xml version="1.0"?><idPkg:Story xmlns:idPkg="urn:test"><Story Self="s">' +
    para(
      '<Content>A</Content><Footnote>' +
        para('<Content>Not</Content>') +
        '</Footnote><Content>&amp;B</Content><Br/>',
    ) +
    para('<Table><Cell Name="0:0">' + para('<Content>İç</Content>') + '</Cell></Table>') +
    '</Story></idPkg:Story>';
  const check = (xml: string) => compareReturnedStory(ir, Buffer.from(xml), 's');
  assert.equal(check(story).textMatches, true);
  assert.deepEqual(check(story.replace('İç', 'Iç')).firstDifferences, [2]);
  assert.deepEqual(check(story.replace('Not', 'not')).firstDifferences, [1]);
  assert.throws(() => check(story.replace('<Footnote>', '<Rectangle/><Footnote>')));
  assert.throws(() => check('<!DOCTYPE root>' + story));
});

test('paragraph flow cannot report rollback if the host silently refused a property restore',()=>{
  const js=readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx','utf8');
  const handler=js.slice(js.indexOf('function handleParagraphFlow('),js.indexOf('function handleBoundedTracking('));
  let balanced=false;
  const prefs={textColumnCount:2,get verticalBalanceColumns(){return balanced;},
    set verticalBalanceColumns(value:boolean){if (value) balanced=true;}};
  const frame={id:5,visible:true,locked:false,itemLayer:{visible:true,locked:false},textFramePreferences:prefs};
  const story={id:4,contents:'Unaffected',overflows:false,textContainers:[frame],paragraphs:{length:1,item:()=>({lines:[]})}};
  let attempts=0;
  const doc={id:1,isValid:true,saved:false,stories:[story],recompose(){story.overflows=++attempts===1;}};
  const execute=runInNewContext(handler+'\nhandleParagraphFlow',{app:{documents:[doc]},
    findExactTargetDocument:()=>doc,isSafeInt:Number.isSafeInteger,numericId:String,
    readCollection:(items:unknown)=>items,getModalState:()=>false},{timeout:1000});
  assert.throws(()=>execute({expectedNativeDocumentId:1,targets:[{storyId:'4',frameIds:['5'],paragraphs:1,headings:[]}]}),
    /flow-property-restore-failed/);
  assert.equal(story.contents,'Unaffected');
});

test('P38 preserves anchored stanza breaks on insertion and refuses ambiguous spacer changes',()=>{
  const before=['A','','B','C','','D'];
  const after=['Intro',...before];
  assert.deepEqual(revise(['A!','','B','C','','D'],before,after),['Intro','A!','','B','C','','D']);
  assert.throws(()=>revise(before,before,['Intro','A','B','C','','D']),/MANUAL_REVISION/);
  assert.throws(()=>revise(before,before,['A','','C','B','','D']),/MANUAL_REVISION/);
  assert.throws(()=>revise(['A','manual','B','C','','D'],before,after),/MANUAL_REVISION/);
});

test('Word run splitting preserves an independent retouch and refuses overlapping style or prose edits',async()=>{
  const {patchStoryParagraphs}=await import('../src/server/production/neon106/retouched-layout-helpers.ts');
  const block=(parts:string[])=>{
    const text=parts.join('');
    return {kind:'paragraph',text,styleName:'Body',codePointCount:Array.from(text).length,
      revisions:[],fieldReferences:[],hyperlinks:[],media:[],noteReferences:[],unsupportedConstructs:[],
      runs:parts.map(text=>({text,formatting:{bold:false}}))};
  };
  const beforeBlocks=[block(['Baş','lık']),block(['Dize 😃'])];
  const afterBlocks=[block(['Başlık']),block(['Dize ','& yeni 😃'])];
  const original=structuredClone(beforeBlocks);
  const xml='<Story Self="s">'+['Elle düzeltildi','Dize 😃'].map((text,i)=>
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Base"><Content>'+
    text+'</Content>'+(i?'':'<Br/>')+'</CharacterStyleRange></ParagraphStyleRange>').join('')+'</Story>';
  const apply=(source=xml)=>{
    const params:Parameters<typeof patchStoryParagraphs>[0]={
      xml:source,beforeBlocks,afterBlocks,position:1,edits:[],preserved:[],localReview:false,reviewBytes:0,
      spans:[...source.matchAll(/<ParagraphStyleRange[^>]*>[\s\S]*?<\/ParagraphStyleRange>/g)],
      current:extractStoryParagraphsFromXml(source)};
    const result=patchStoryParagraphs(params);
    assert.deepEqual(params.preserved,[{position:1,paragraph:1}]);
    assert.deepEqual(params.edits,[{position:1,paragraph:2,before:6,after:13}]);
    return result.xml;
  };
  assert.equal(apply(),xml.replace('Dize 😃','Dize &amp; yeni 😃'));
  assert.deepEqual(beforeBlocks,original);
  assert.throws(()=>apply(xml.replace('Dize 😃','Rötuş')),/MANUAL_REVISION_REQUIRED_1_2/);
  afterBlocks[1].runs[1].formatting.bold=true;
  assert.throws(()=>apply(),/MANUAL_REVISION_REQUIRED_1_2/);
  afterBlocks[1].runs[1].formatting.bold=false;
  afterBlocks[1].runs[0].text='tutarsız';
  assert.throws(()=>apply(),/MANUAL_REVISION_REQUIRED_1_2/);
});
