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
