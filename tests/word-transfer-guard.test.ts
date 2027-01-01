import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {buildSyntheticDocxBuffer} from '../packages/fixtures/src/index.ts';
import {parseDocxBuffer} from '../packages/docx-core/src/index.ts';
import {compileArticleForComposition} from '../src/server/compiled-manuscript-composition.ts';
import {reviewWordTransfer} from '../src/server/word-template-transfer.ts';

const point='<w:bookmarkStart w:id="2" w:name="_GoBack"/><w:bookmarkEnd w:id="2"/>';
async function review(props:string, before='', after=''){
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${before}<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve"> Şiir İğüş </w:t></w:r>${after}</w:p></w:body></w:document>`);
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'source.docx',articleId:'a',sourceFileId:'f'});
  const c=await compileArticleForComposition({article,sourceDocxBytes:bytes});
  const result=await reviewWordTransfer(article,bytes,c.compilation,c.lossReportDigest,null,true);
  const b=c.compilation.ir.blocks[0];
  assert.ok(b.kind==='paragraph');
  assert.equal(b.text,' Şiir İğüş ');
  return {result,format:b.runs[0].formatting};
}
test('retain authored emphasis and account for matching script toggles and Word cursor',async()=>{
  const {result,format}=await review('<w:b/><w:bCs/><w:i/><w:iCs/>',point);
  assert.equal(format.bold,true);
  assert.equal(format.italic,true);
  assert.ok(result.properties.includes('metadata/GoBack'));
});
test('never authorize ambiguous script formatting or semantic bookmarks as cursor metadata',async()=>{
  for(const props of ['<w:bCs/>','<w:b/><w:bCs w:val="0"/>','<w:b/><w:bCs/><w:bCs/>','<w:i/><w:iCs w:val="bad"/>'])
    await assert.rejects(review(props),/WORD_TEMPLATE_TRANSFER/);
  for(const mark of [point.replace('_GoBack','chapter'),point.replace('End w:id="2"','End w:id="3"'),point+point])
    await assert.rejects(review('',mark),/WORD_TEMPLATE_TRANSFER/);
  const selection = await review('',point.split('/>')[0]+'/>','<w:bookmarkEnd w:id="2"/>');
  assert.ok(selection.result.properties.includes('metadata/GoBack'));
  await assert.rejects(review('',point.split('/>')[0]+'/>'),/WORD_TEMPLATE_TRANSFER/);
  const crossParagraphSelection = await review('',point.split('/>')[0]+'/>','</w:p><w:p><w:bookmarkEnd w:id="2"/>');
  assert.ok(crossParagraphSelection.result.properties.includes('metadata/GoBack'));
});

test('Word tab stops are metadata but literal tabs and hidden text survive',async()=>{
  const {collectAllText,collectAcceptedText}=await import('../packages/docx-core/src/ooxml-traversal.ts');
  const stop={'w:tab':[],':@':{'@_w:pos':'720','@_w:val':'left'}};
  for(const extract of [collectAllText,collectAcceptedText]){
    assert.equal(extract([{'w:tabs':[stop]},{'w:r':[{'w:tab':[]}]}]),'\t');
    assert.equal(extract([{'w:tabs':[stop,{'w:t':[{'#text':'Ş'}]}]}]),'Ş');
  }
});
test('only an empty Word bibliography container is metadata',async()=>{
  const {editorialCoverage}=await import('../packages/docx-core/src/editorial-coverage.ts');
  const z=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  for(const content of ['','<b:Source/>','text']){
    z.file('customXml/item1.xml',`<b:Sources xmlns:b="http://schemas.openxmlformats.org/officeDocument/2006/bibliography">${content}</b:Sources>`);
    const result=await editorialCoverage(await z.generateAsync({type:'nodebuffer'}),[]);
    assert.equal(result.findings.some(f=>f.kind==='bibliography'),Boolean(content));
  }
});
test('tab stops do not create text and only supported presentation is reviewable',async()=>{
  const tabs='<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>';
  const shade='<w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>';
  const {result}=await review(shade,tabs);
  assert.ok(result.properties.includes('paragraph/left-tab-stops-twips/720'));
  assert.ok(result.properties.includes('run/white-background'));
  await assert.rejects(review(shade.replace('FFFFFF','FF0000')),/WORD_TEMPLATE_TRANSFER/);
  await assert.rejects(review('',tabs.replace('left','decimal')),/WORD_TEMPLATE_TRANSFER/);
  await assert.rejects(review('',tabs.replace('/>','><w:t>hidden</w:t></w:tab>')),/WORD_TEMPLATE_TRANSFER/);
});
test('import diagnostics separate literal quotes and nonbreaking spans from ordinary spaces',async()=>{
  const {wordImportRisks}=await import('../src/server/word-review-material.ts');
  assert.deepEqual(wordImportRisks("“Ş” 'a' \"b\" a\u00a0b\u202fc\tD"),{straightQuotes:4,maxNonbreakingSpan:5});
  assert.deepEqual(wordImportRisks('Ali’nin şiiri'),{straightQuotes:0,maxNonbreakingSpan:0});
});
test('note review retains escaped text and refuses unresolved or active content',async()=>{
  const {reviewedNoteRuns}=await import('../src/server/production/editable-word.ts');
  const {buildDocxContentLedger}=await import('../packages/docx-core/src/content-ledger.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  zip.file('word/document.xml',`<w:document xmlns:w="${ns}"><w:body><w:p><w:r><w:t>Test</w:t><w:footnoteReference w:id="2"/></w:r></w:p></w:body></w:document>`);
  zip.file('word/footnotes.xml',`<w:footnotes xmlns:w="${ns}"><w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Ş{a}</w:t></w:r></w:p></w:footnote></w:footnotes>`);
  const [note]=(await buildDocxContentLedger(await zip.generateAsync({type:'nodebuffer'}))).notes;
  assert.ok(reviewedNoteRuns(note,'Ş{a}')?.includes('\\i \\u350?\\{a\\}'));
  assert.equal(reviewedNoteRuns(note,'Ş'),null);
  assert.equal(reviewedNoteRuns({...note,referencedBy:[]},note.text),null);
  assert.equal(reviewedNoteRuns({...note,unsupportedConstructs:[...note.unsupportedConstructs,'complex-field-instruction']},note.text),null);
});

test('tracked formatting holds the source even without visible inserted or deleted text',async()=>{
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Özgün metin</w:t></w:r></w:p><w:sectPr><w:sectPrChange w:id="1"><w:sectPr/></w:sectPrChange></w:sectPr></w:body></w:document>');
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const a=await parseDocxBuffer(bytes,{fileName:'tracked.docx',articleId:'article-1',sourceFileId:'file-1'});
  const result=await inspectManuscriptSource('file-1',a.sourceSha256,a,bytes);
  assert.equal(result.status,'blocked');
  assert.ok(result.issues.some(i=>i.code==='revision'));
  assert.equal(a.segments[0].text,'Özgün metin');
});

test('a body bookmark label stays blocked without claiming lost prose or consuming literal labels',async()=>{
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  const literal='[Gömülü Nesne / Görsel Bloğu]';
  zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:bookmarkStart w:id="7" w:name="Name"/><w:r><w:t>İlk</w:t></w:r></w:p>
    <w:bookmarkEnd w:id="7"/><w:p><w:r><w:t>${literal}</w:t></w:r></w:p>
  </w:body></w:document>`);
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'test.docx',articleId:'a',sourceFileId:'f'});
  const inspect=()=>inspectManuscriptSource('f',article.sourceSha256,article,bytes);
  const report=await inspect();
  assert.equal(report.status,'blocked');
  assert.ok(report.issues.some(i=>i.code==='bookmark'));
  assert.ok(!report.issues.some(i=>i.code==='paragraph_alignment'));
  assert.equal(article.segments[2].text,literal);
  assert.equal(article.segments[2].charCount,literal.length);
  article.segments[1].charCount=1;
  assert.ok((await inspect()).issues.some(i=>i.code==='paragraph_alignment'));
});

test('conflicting Word alternatives remain blocked with the exact affected paragraph',async()=>{
  const {inspectManuscriptSource}=await import('../src/server/manuscript-readiness.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
    <w:p><w:r><w:t>Bir</w:t></w:r></w:p>
    <w:p><mc:AlternateContent><mc:Choice Requires="w"><w:r><w:t>A</w:t></w:r></mc:Choice>
      <mc:Fallback><w:r><w:t>B</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>
  </w:body></w:document>`);
  const bytes=await zip.generateAsync({type:'nodebuffer'});
  const article=await parseDocxBuffer(bytes,{fileName:'alt.docx',articleId:'a',sourceFileId:'f'});
  const report=await inspectManuscriptSource('f',article.sourceSha256,article,bytes);
  assert.equal(report.status,'blocked');
  assert.deepEqual(report.issues.find(i=>i.code==='alternate_content')?.firstSourcePositions,[2]);
  assert.ok(report.issues.some(i=>i.code==='paragraph_alignment'));
});

test('revision compares real compiled Word styles and refuses even a single changed indentation or style part',async()=>{
  const {revisionParagraphs}=await import('../src/server/production/retouched-layout.ts');
  const make=async(text:string,indent=240,extra=false)=>{
    const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
    if(extra) zip.file('word/styles.xml','<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>');
    zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:pPr><w:ind w:left="${indent}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
    const bytes=await zip.generateAsync({type:'nodebuffer'});
    const article=await parseDocxBuffer(bytes,{fileName:'revision.docx',articleId:'a',sourceFileId:'f'});
    const compiled=await compileArticleForComposition({article,sourceDocxBytes:bytes});
    return {article,bytes,compiled};
  };
  const old=await make('İlk dize');
  const compare=(next:typeof old)=>revisionParagraphs(old,next,old.compiled,next.compiled,1);
  const next=await make('İkinci dize');
  const [a,b]=await compare(next);
  assert.equal(a[0].text,'İlk dize');
  assert.equal(b[0].text,'İkinci dize');
  assert.ok(!old.compiled.compilation.ir.blocks[0].unsupportedConstructs.includes('paragraph-property:w:ind'));
  await assert.rejects(compare(await make('İkinci dize',480)),/MANUAL_REVISION_REQUIRED/);
  await assert.rejects(compare(await make('İkinci dize',240,true)),/MANUAL_REVISION_REQUIRED/);
});

test('template review records exact no-border and contextual ligature choices only', async () => {
  const border = '<w:bdr w:val="none" w:sz="0" w:space="0" w:color="auto" w:frame="1"/>';
  const ligatures = '<w14:ligatures w14:val="standardContextual"/>';
  const {result} = await review(border + ligatures);
  assert.ok(result.properties.includes('run/no-border'));
  assert.ok(result.properties.includes('run/ligatures-standard-contextual'));
  for (const props of [
    border.replace('none', 'single'), border.replace('sz="0"', 'sz="1"'),
    ligatures.replace('standardContextual', 'all'),
    ligatures.replace('/>', ' w:val="none"/>'),
    border.replace('/>', '><w:vanish/></w:bdr>'), '<w:rtl w:val="1"/>',
  ]) await assert.rejects(review(props), /WORD_TEMPLATE_TRANSFER/);
});

test('neutral Word run direction is accounted for without changing Latin text', async () => {
  const neutral = await review('<w:rtl w:val="0"/>');
  assert.ok(neutral.result.properties.includes('run/rtl/disabled-on-latin-text'));
  await assert.rejects(review('<w:rtl w:val="1"/>'), /WORD_TEMPLATE_TRANSFER/);
  await assert.rejects(review('<w:rtl w:val="0"/>', '<w:pPr><w:bidi/></w:pPr>'), /WORD_TEMPLATE_TRANSFER/);
});

test('a strictly matched body cursor end does not become an authored block', async () => {
  const { inspectInboxManuscript } = await import('../src/server/manuscript-readiness.ts');
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  const [start, end] = point.match(/<[^>]+>/g)!;
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p>' + start + '<w:r><w:t>İlk</w:t></w:r></w:p>' + end +
    '<w:p><w:r><w:t>İkinci</w:t></w:r></w:p></w:body></w:document>');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, { fileName: 'source.docx', articleId: 'a', sourceFileId: 'f' });
  const inspection = await inspectInboxManuscript('f', article.sourceSha256, article, bytes);
  assert.deepEqual(article.segments.map(segment => segment.text), ['İlk', 'İkinci']);
  assert.equal(inspection.sourceBlocks, 2);
  assert.equal(inspection.templatePreview.state, 'preview-only');

  zip.file('word/settings.xml', '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docVar w:name="reference" w:val="&#95;GoBack"/></w:settings>');
  const referencedBytes = await zip.generateAsync({ type: 'nodebuffer' });
  const referenced = await parseDocxBuffer(referencedBytes, { fileName: 'source.docx', articleId: 'a', sourceFileId: 'f' });
  const referencedInspection = await inspectInboxManuscript('f', referenced.sourceSha256, referenced, referencedBytes);
  assert.equal(referencedInspection.templatePreview.state, 'held');
});

test('only a referenced Word margin with no authored content can be ignored', async () => {
  const { inspectInboxManuscript } = await import('../src/server/manuscript-readiness.ts');
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('word/document.xml', '<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '">' +
    '<w:body><w:p><w:r><w:t>İçerik</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="rId9"/>' +
    '</w:sectPr></w:body></w:document>');
  zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId9" Type="' + rel + '/header" Target="header1.xml"/></Relationships>');
  async function preview(content: string) {
    zip.file('word/header1.xml', '<w:hdr xmlns:w="' + word + '">' + content + '</w:hdr>');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const article = await parseDocxBuffer(bytes, { fileName: 'source.docx', articleId: 'a', sourceFileId: 'f' });
    return inspectInboxManuscript('f', article.sourceSha256, article, bytes);
  }
  assert.equal((await preview('<w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr></w:p>')).templatePreview.state, 'preview-only');
  assert.equal((await preview('<w:p><w:r><w:t>Künye</w:t></w:r></w:p>')).templatePreview.state, 'held');
  assert.equal((await preview('<w:p><w:r><w:fldSimple w:instr="PAGE"/></w:r></w:p>')).templatePreview.state, 'held');
});
