import assert from 'node:assert/strict';
import test from 'node:test';
import {buildSyntheticIdmlBuffer} from '../packages/fixtures/src/index.ts';
import {fingerprint,PrepareReference,prepareLayout} from '../src/server/production/reference-template.ts';
import {plannedExtension,printImageType,printDimensions,validPrintSignature} from '../src/server/print-images.ts';

test('template preparation accounts for active text and only writes the derivative',async()=>{
  const data=await buildSyntheticIdmlBuffer('minimal-valid');
  const original=fingerprint(data);
  const inspect=PrepareReference.parse({snapshot:original,reference:original,mode:'inspect'});
  const inventory=await prepareLayout(data,inspect);
  const id=inventory.summary.stories![0].id;
  const edit={...inspect,mode:'template' as const,expectedSha256:original,articles:[id]};
  await assert.rejects(prepareLayout(data,{...edit,retain:[id]}),/ACCOUNT_FOR_ALL/);
  await assert.rejects(prepareLayout(data,{...edit,articles:['0'.repeat(64)]}),/ACCOUNT_FOR_ALL/);
  const template=await prepareLayout(data,edit);
  assert.equal(fingerprint(data),original);
  assert.ok(template.output);
  assert.notEqual(fingerprint(template.output),original);
  assert.equal((await prepareLayout(template.output,inspect)).summary.stories![0].position,1);
});

test('print links preserve formats and reject mismatched signatures',()=>{
  const eps=Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n');
  assert.equal(validPrintSignature(printImageType('a.eps'),eps),true);
  assert.equal(validPrintSignature(printImageType('a.ai'),eps),false);
  for(const ext of ['ai','tif','psd','eps']){
    const mime=printImageType('x.'+ext)!;
    assert.equal(plannedExtension(mime),ext);
    assert.equal(validPrintSignature(mime,Buffer.from('test')),false);
  }
  const tiff=Buffer.from('49492a0008000000020000010400010000005802000001010400010000009001000000000000','hex');
  assert.deepEqual(printDimensions(tiff),{width:600,height:400});
  assert.equal(printDimensions(tiff.subarray(0,16)),null);
  tiff.writeUInt32LE(64,tiff.length-4);
  assert.equal(printDimensions(tiff),null);
});
