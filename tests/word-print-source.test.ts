import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import JSZip from 'jszip';
import {ALLOWED_RELATIONSHIP_TYPES,printSource} from '../src/server/production/word-print-source.ts';
import {validateOutputDirectory,wordPrint} from '../src/server/production/word-print.ts';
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

async function docxWithXml(documentXml:string, relsXml?:string, extraFiles?:Record<string,string>) {
  const doc=new JSZip();
  doc.file('word/document.xml',documentXml);
  if(relsXml!==undefined) doc.file('word/_rels/document.xml.rels',relsXml);
  for(const [name,content] of Object.entries(extraFiles??{})) doc.file(name,content);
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

test('standard OOXML allowlisted relationships and XML namespaces pass cleanly',async()=>{
  const base='http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  assert.ok(ALLOWED_RELATIONSHIP_TYPES.has(base+'officeDocument'));
  assert.ok(ALLOWED_RELATIONSHIP_TYPES.has(base+'styles'));
  assert.ok(ALLOWED_RELATIONSHIP_TYPES.has(base+'image'));
  assert.ok(!ALLOWED_RELATIONSHIP_TYPES.has(base+'hyperlink'));
  const doc=new JSZip();
  doc.file('_rels/.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`+
    `<Relationship Id="rId1" Type="${base}officeDocument" Target="word/document.xml" TargetMode="internal"/></Relationships>`);
  doc.file('word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'+
    '<w:body><w:p><w:r><w:t>Merhaba</w:t></w:r></w:p></w:body></w:document>');
  doc.file('word/_rels/document.xml.rels',
    `<Relationships><Relationship Id="rId1" Type="${base}styles" Target="styles.xml" TargetMode="Internal"/>`+
    `<Relationship Id="rId2" Type="${base}image" Target="media/fig.png"/></Relationships>`);
  doc.file('word/styles.xml','<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>');
  doc.file('word/media/fig.png','png-bytes');
  const {audit}=await printSource(await doc.generateAsync({type:'nodebuffer'}));
  assert.deepEqual(audit.text,['Merhaba']);
});

test('unknown relationship types, non-internal TargetMode, and unsafe targets fail closed',async()=>{
  const base='http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const badTypes=[base+'hyperlink',base+'attachedTemplate',base+'frame',base+'package','http://evil.example/image'];
  for(const relType of badTypes) {
    const bytes=await docxWithXml(
      '<w:document><w:body/></w:document>',
      `<Relationships><Relationship Id="r1" Type="${relType}" Target="styles.xml"/></Relationships>`,
      {'word/styles.xml':'<w:styles/>'},
    );
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
  for(const mode of ['External','external','EXTERNAL','remote']) {
    const bytes=await docxWithXml(
      '<w:document><w:body/></w:document>',
      `<Relationships><Relationship Id="r1" Type="${base}styles" Target="styles.xml" TargetMode="${mode}"/></Relationships>`,
      {'word/styles.xml':'<w:styles/>'},
    );
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
  const badTargets=['/word/styles.xml','../word/styles.xml','media/../../etc/passwd','https://evil.example/a.png','styles.xml?x=1','styles.xml#frag'];
  for(const target of badTargets) {
    const bytes=await docxWithXml(
      '<w:document><w:body/></w:document>',
      `<Relationships><Relationship Id="r1" Type="${base}styles" Target="${target}"/></Relationships>`,
      {'word/styles.xml':'<w:styles/>'},
    );
    await assert.rejects(printSource(bytes),/WORD_PRINT_RELATIONSHIP_REVIEW/);
  }
});

test('namespaced reference attributes and external URI attribute values fail closed',async()=>{
  const badAttrs=[
    '<v:shape r:href="https://evil.example/x"/>',
    '<v:shape o:href="doc.docx"/>',
    '<v:shape v:href="doc.docx"/>',
    '<v:shape xlink:href="doc.docx"/>',
    '<v:shape HREF="doc.docx"/>',
    '<w:p w:src="local"/>',
    '<a:blip a:link="rId1"/>',
    '<w:p w:target="other"/>',
    '<a:ext uri="{05A4C25C-085E-4340-85A3-A5531E510DB2}"/>',
  ];
  for(const snippet of badAttrs) {
    const bytes=await docxWithXml(`<w:document><w:body>${snippet}</w:body></w:document>`);
    await assert.rejects(printSource(bytes),/WORD_PRINT_EXTERNAL_REFERENCE/);
  }
  const badValues=[
    'http://evil.example/a',
    'https://evil.example/a',
    'file:///etc/passwd',
    'ftp://evil.example/a',
    'smb://evil.example/share',
    '\\\\evil.example\\share\\x',
  ];
  for(const value of badValues) {
    const bytes=await docxWithXml(`<w:document><w:body><w:p w:val="${value}"/></w:body></w:document>`);
    await assert.rejects(printSource(bytes),/WORD_PRINT_EXTERNAL_REFERENCE/);
  }
});

test('standalone o:OLEObject and external-data elements fail closed',async()=>{
  const pictOle=await docxWithXml(
    '<w:document><w:body><w:p><w:r><w:pict><o:OLEObject Type="Embed" r:id="sheet"/></w:pict></w:r></w:p></w:body></w:document>',
    '<Relationships><Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/></Relationships>',
    {'word/embeddings/x.bin':'inert'},
  );
  await assert.rejects(printSource(pictOle),/WORD_PRINT_OBJECT_REVIEW/);

  const oleWithHref=await docxWithXml(
    '<w:document><w:body><w:p><w:r><w:object><v:shape><v:imagedata r:id="pic"/></v:shape>'+
    '<o:OLEObject Type="Embed" r:id="sheet" o:href="https://evil.example/x"/></w:object></w:r></w:p></w:body></w:document>',
    '<Relationships><Relationship Type="test/oleObject" Id="sheet" Target="embeddings/x.bin"/>'+
    '<Relationship Type="test/image" Id="pic" Target="media/x.png"/></Relationships>',
    {'word/embeddings/x.bin':'inert','word/media/x.png':'preview'},
  );
  await assert.rejects(printSource(oleWithHref),/WORD_PRINT_EXTERNAL_REFERENCE/);

  const heldTags=['w:attachedTemplate','w:mailMerge','w:dataSource','w:odso','w:sourceFileName','w:fldData','w:objectEmbed'];
  for(const tagName of heldTags) {
    const bytes=await docxWithXml(`<w:document><w:body><${tagName}/></w:body></w:document>`);
    await assert.rejects(printSource(bytes),/WORD_PRINT_EDITOR_REVIEW/);
  }
});

test('wordPrint fails closed before mkdtemp on unsafe outputDirectory paths',async()=>{
  const sandbox=await mkdtemp(join(tmpdir(),'fw-word-print-dir-'));
  const previousDataDir=process.env.FOLIOWEAVE_DATA_DIR;
  try {
    const dataRoot=join(sandbox,'workspace-data');
    const dataChild=join(dataRoot,'nested');
    const safeOut=join(sandbox,'safe-out');
    const writableOut=join(sandbox,'writable-out');
    const symlinkOut=join(sandbox,'symlink-out');
    const sourcePath=join(sandbox,'sample.docx');
    const sourceBytes=await fixture('PAGE');
    await mkdir(dataChild,{recursive:true,mode:0o700});
    await mkdir(safeOut,{mode:0o700});
    await mkdir(writableOut,{mode:0o700});
    await chmod(writableOut,0o775);
    await symlink(safeOut,symlinkOut);
    await writeFile(sourcePath,sourceBytes,{mode:0o600});
    process.env.FOLIOWEAVE_DATA_DIR=dataRoot;

    assert.equal(await validateOutputDirectory(safeOut),await validateOutputDirectory(safeOut));

    const unsafeDirs=[symlinkOut,writableOut,dataRoot,dataChild,sandbox,join(sandbox,'missing-dir')];
    for(const outputDirectory of unsafeDirs) {
      await assert.rejects(
        wordPrint({path:sourcePath,sourceSha256:sha256Hex(sourceBytes),outputDirectory}),
        /WORD_PRINT_OUTPUT_DIRECTORY_UNSAFE/,
      );
    }
    const safeEntries=await readdir(safeOut);
    assert.deepEqual(safeEntries,[]);
  } finally {
    if(previousDataDir===undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR=previousDataDir;
    await rm(sandbox,{recursive:true,force:true});
  }
});
