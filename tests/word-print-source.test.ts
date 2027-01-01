import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {printSource} from '../src/server/production/word-print-source.ts';
import {sha256Hex} from '../src/server/production/delivery-files.ts';

async function fixture(field:string, preview='pic') {
  const doc=new JSZip();
  doc.file('word/document.xml','<w:document><w:body><w:p><m:oMath><m:f/></m:oMath><w:fldSimple w:instr="'+field+'"/>'+
    '<w:r><w:object><v:shape><v:imagedata r:id="'+preview+'"/></v:shape><o:OLEObject Type="Embed" r:id="sheet"/></w:object></w:r></w:p></w:body></w:document>');
  doc.file('word/_rels/document.xml.rels','<Relationships><Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/>'+
    '<Relationship Type="test/image" Id="pic" Target="media/x.png"/></Relationships>');
  doc.file('word/embeddings/x.bin','inert');
  doc.file('word/media/x.png','preview');
  return doc.generateAsync({type:'nodebuffer'});
}

test('snapshot retains equation and preview while excluding embedded executable payloads',async()=>{
  const input=await fixture('PAGE');
  const before=sha256Hex(input);
  const {audit,bytes}=await printSource(input);
  assert.equal(sha256Hex(input),before);
  assert.deepEqual(audit.fields,['PAGE']);
  assert.equal(audit.equations,1);
  assert.equal(audit.objects[0].source,sha256Hex(Buffer.from('inert')));
  const result=await JSZip.loadAsync(bytes);
  assert.equal(result.file('word/embeddings/x.bin'),null);
  const xml=await result.file('word/document.xml')!.async('string');
  assert.match(xml,/w:pict/);
  assert.doesNotMatch(xml,/OLEObject/);
  assert.doesNotMatch(await result.file('word/_rels/document.xml.rels')!.async('string'),/oleObject/);
});

test('missing previews and external field instructions stop before rendering',async()=>{
  await assert.rejects(printSource(await fixture('PAGE','missing')),/MEDIA_MISSING/);
  await assert.rejects(printSource(await fixture('INCLUDETEXT')),/FIELD_REVIEW/);
});

async function minimalDocx(options:{documentXml?:string;relsXml?:string;extraFiles?:Record<string,string>}) {
  const doc=new JSZip();
  doc.file('word/document.xml',options.documentXml ?? '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>');
  if(options.relsXml) doc.file('word/_rels/document.xml.rels',options.relsXml);
  for(const [name,content] of Object.entries(options.extraFiles ?? {})) doc.file(name,content);
  return doc.generateAsync({type:'nodebuffer'});
}

test('rejects case-varied External TargetMode and slash or parent-traversal relationship targets',async()=>{
  for(const mode of ['external','EXTERNAL','External',' External ']) {
    const bytes=await minimalDocx({
      relsXml:`<Relationships><Relationship Type="test/image" Id="r1" TargetMode="${mode}" Target="media/x.png"/></Relationships>`,
      extraFiles:{'word/media/x.png':'preview'},
    });
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
  for(const target of ['/word/media/x.png','../word/media/x.png','media/../media/x.png','..']) {
    const bytes=await minimalDocx({
      relsXml:`<Relationships><Relationship Type="test/image" Id="r1" Target="${target}"/></Relationships>`,
      extraFiles:{'word/media/x.png':'preview'},
    });
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
});

test('rejects namespaced external reference attributes across OOXML, VML, and DrawingML',async()=>{
  const attrs=['r:href="https://example.test"','o:href="https://example.test"','v:href="https://example.test"',
    'xlink:href="https://example.test"','r:src="https://example.test"','v:src="https://example.test"',
    'o:link="https://example.test"','w:link="https://example.test"'];
  for(const attr of attrs) {
    const bytes=await minimalDocx({
      documentXml:`<w:document><w:body><w:p><w:r><w:pict><v:shape ${attr}/></w:pict></w:r></w:p></w:body></w:document>`,
    });
    await assert.rejects(printSource(bytes),/WORD_PRINT_EXTERNAL_REFERENCE/);
  }
});

test('rejects o:OLEObject inside w:pict or outside valid w:object wrappers',async()=>{
  const inPict=await minimalDocx({
    documentXml:'<w:document><w:body><w:p><w:r><w:pict><o:OLEObject Type="Embed" r:id="sheet"/></w:pict></w:r></w:p></w:body></w:document>',
    relsXml:'<Relationships><Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/></Relationships>',
    extraFiles:{'word/embeddings/x.bin':'inert'},
  });
  await assert.rejects(printSource(inPict),/WORD_PRINT_OBJECT_REVIEW/);

  const standalone=await minimalDocx({
    documentXml:'<w:document><w:body><w:p><w:r><o:OLEObject Type="Link" r:id="sheet"/></w:r></w:p></w:body></w:document>',
    relsXml:'<Relationships><Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/></Relationships>',
    extraFiles:{'word/embeddings/x.bin':'inert'},
  });
  await assert.rejects(printSource(standalone),/WORD_PRINT_OBJECT_REVIEW/);
});

test('rejects external-data and template elements in held denylist',async()=>{
  for(const tagName of ['w:attachedTemplate','w:mailMerge','w:dataSource','w:odso','w:sourceFileName','w:fldData']) {
    const bytes=await minimalDocx({
      documentXml:`<w:document><w:body><w:p><${tagName}/></w:p></w:body></w:document>`,
    });
    await assert.rejects(printSource(bytes),/WORD_PRINT_EDITOR_REVIEW/);
  }
});

test('strips risky local relationships while preserving safe image relationships',async()=>{
  const bytes=await minimalDocx({
    relsXml:'<Relationships>'
      +'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Id="pic" Target="media/x.png"/>'
      +'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Id="lnk" Target="media/x.png"/>'
      +'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Id="tpl" Target="media/x.png"/>'
      +'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/subDocument" Id="sub" Target="media/x.png"/>'
      +'<Relationship Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Id="vba" Target="media/x.png"/>'
      +'</Relationships>',
    extraFiles:{'word/media/x.png':'preview'},
  });
  const result=await printSource(bytes);
  const archive=await JSZip.loadAsync(result.bytes);
  const rels=await archive.file('word/_rels/document.xml.rels')!.async('string');
  assert.match(rels,/Id="pic"/);
  assert.doesNotMatch(rels,/hyperlink|attachedTemplate|subDocument|vbaProject/);
});
