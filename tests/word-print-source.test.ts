import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import JSZip from 'jszip';
import {printSource} from '../src/server/production/word-print-source.ts';
import {wordPrint} from '../src/server/production/word-print.ts';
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

async function customDocx(bodyXml:string, relsXml:string) {
  const doc=new JSZip();
  doc.file('word/document.xml','<w:document><w:body>'+bodyXml+'</w:body></w:document>');
  doc.file('word/_rels/document.xml.rels','<Relationships>'+relsXml+'</Relationships>');
  doc.file('word/media/x.png','preview');
  doc.file('word/embeddings/x.bin','inert');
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

test('rejects case-varied TargetMode, absolute paths, and parent traversal in relationships',async()=>{
  const badRels=[
    '<Relationship Type="test/image" Id="r1" Target="media/x.png" TargetMode="external"/>',
    '<Relationship Type="test/image" Id="r1" Target="media/x.png" TargetMode="EXTERNAL"/>',
    '<Relationship Type="test/image" Id="r1" Target="media/x.png" TargetMode="Remote"/>',
    '<Relationship Type="test/image" Id="r1" Target="/word/media/x.png"/>',
    '<Relationship Type="test/image" Id="r1" Target="../word/media/x.png"/>',
    '<Relationship Type="test/image" Id="r1" Target="media/../media/x.png"/>',
  ];
  for(const rel of badRels) {
    const bytes=await customDocx('<w:p><w:r><w:t>ok</w:t></w:r></w:p>',rel);
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
  const internalRel='<Relationship Type="test/image" Id="r1" Target="media/x.png" TargetMode="INTERNAL"/>';
  const okBytes=await customDocx('<w:p><w:r><w:t>ok</w:t></w:r></w:p>',internalRel);
  const {audit}=await printSource(okBytes);
  assert.deepEqual(audit.text,['ok']);
});

test('rejects namespaced href, src, and link external reference attributes',async()=>{
  const bodies=[
    '<w:p><w:r><v:shape r:href="https://example.invalid/a"/></w:r></w:p>',
    '<w:p><w:r><v:shape o:href="https://example.invalid/b"/></w:r></w:p>',
    '<w:p><w:r><v:shape v:href="https://example.invalid/c"/></w:r></w:p>',
    '<w:p><w:r><v:shape xlink:href="https://example.invalid/d"/></w:r></w:p>',
    '<w:p><w:r><a:blip r:link="r1"/></w:r></w:p>',
    '<w:p><w:r><v:shape ns:SRC="https://example.invalid/e"/></w:r></w:p>',
  ];
  const rel='<Relationship Type="test/image" Id="r1" Target="media/x.png"/>';
  for(const body of bodies) {
    await assert.rejects(printSource(await customDocx(body,rel)),/WORD_PRINT_EXTERNAL_REFERENCE/);
  }
});

test('rejects standalone OLEObject outside w:object and held external-data elements',async()=>{
  const rel='<Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/>';
  const oleBodies=[
    '<w:p><w:r><w:pict><o:OLEObject Type="Embed" r:id="sheet"/></w:pict></w:r></w:p>',
    '<w:p><mc:AlternateContent><mc:Choice><o:OLEObject Type="Embed" r:id="sheet"/></mc:Choice></mc:AlternateContent></w:p>',
  ];
  for(const body of oleBodies) {
    await assert.rejects(printSource(await customDocx(body,rel)),/WORD_PRINT_OBJECT_REVIEW/);
  }
  const heldTags=[
    'w:attachedTemplate','w:mailMerge','w:dataSource','w:odso','w:sourceFileName','w:fldData','w:framePr',
  ];
  for(const tagName of heldTags) {
    const body='<w:p><'+tagName+'/></w:p>';
    await assert.rejects(printSource(await customDocx(body,'')),/WORD_PRINT_EDITOR_REVIEW/);
  }
});

test('strips embedded, package, template, mail-merge, and subdocument relationships',async()=>{
  const rels=[
    '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Id="r1" Target="media/x.png"/>',
    '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Id="r2" Target="media/x.png"/>',
    '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/mailMergeSource" Id="r3" Target="media/x.png"/>',
    '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/subDocument" Id="r4" Target="media/x.png"/>',
    '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/PACKAGE" Id="r5" Target="embeddings/x.bin"/>',
  ].join('');
  const {bytes}=await printSource(await customDocx('<w:p><w:r><w:t>ok</w:t></w:r></w:p>',rels));
  const outZip=await JSZip.loadAsync(bytes);
  const outRels=await outZip.file('word/_rels/document.xml.rels')!.async('string');
  assert.match(outRels,/relationships\/image/);
  assert.doesNotMatch(outRels,/attachedTemplate|mailMergeSource|subDocument|PACKAGE/i);
});

test('wordPrint rejects symlinked, writable, and workspace-overlapping outputDirectory before mkdtemp',async()=>{
  const base=await mkdtemp(join(tmpdir(),'fw-word-print-guard-'));
  const previousDataDir=process.env.FOLIOWEAVE_DATA_DIR;
  try {
    const sourceBytes=await fixture('PAGE');
    const sourcePath=join(base,'source.docx');
    await writeFile(sourcePath,sourceBytes,{mode:0o600});
    const sourceSha256=sha256Hex(sourceBytes);

    const realDir=join(base,'real-out');
    await mkdir(realDir,{mode:0o700});
    const linkDir=join(base,'link-out');
    await symlink(realDir,linkDir);

    const groupWritable=join(base,'group-writable');
    await mkdir(groupWritable,{mode:0o700});
    await chmod(groupWritable,0o775);

    const worldWritable=join(base,'world-writable');
    await mkdir(worldWritable,{mode:0o700});
    await chmod(worldWritable,0o777);

    const dataRoot=join(base,'workspace-data');
    await mkdir(dataRoot,{mode:0o700});
    const nestedInDataRoot=join(dataRoot,'nested');
    await mkdir(nestedInDataRoot,{mode:0o700});
    process.env.FOLIOWEAVE_DATA_DIR=dataRoot;

    const badDirs=[linkDir,groupWritable,worldWritable,dataRoot,nestedInDataRoot,base,join(base,'missing-dir')];
    for(const outputDirectory of badDirs) {
      await assert.rejects(
        wordPrint({path:sourcePath,sourceSha256,outputDirectory}),
        /WORD_PRINT_OUTPUT_DIRECTORY/,
      );
    }
    assert.deepEqual(await readdir(realDir),[]);
    assert.deepEqual(await readdir(groupWritable),[]);
    assert.deepEqual(await readdir(worldWritable),[]);
    assert.deepEqual(await readdir(nestedInDataRoot),[]);
  } finally {
    if(previousDataDir===undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR=previousDataDir;
    await rm(base,{recursive:true,force:true});
  }
});
