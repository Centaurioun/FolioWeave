import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile, mkdir, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardStagedLinks } from '../packages/native-bridge/src/staged-link-guard.ts';
import { stageImages, imageName, ImageInstruction } from '../packages/native-bridge/src/issue-images.ts';

async function staged(t:TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'fw-stage-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bytes=Buffer.from('approved image');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const row=ImageInstruction.parse({frameRef:'a'.repeat(64),sha256,ext:'jpg',fit:'cover',
    pageIndex:0,originalName:'a.jpg',rect:[0,0,6,6]});
  const images={instructions:[row,{...row,frameRef:'b'.repeat(64)}],assets:new Map([[sha256,bytes]])};
  await stageImages(root,images);
  const file=join(root,'Links',imageName(row));
  const guard=await guardStagedLinks(root,images);
  return {root,file,guard,bytes,original:(await stat(file)).mtimeMs};
}

test('duplicate placements share one restored file and timestamp before reopen',async t=>{
  const {file,guard,bytes,original}=await staged(t);
  await utimes(file,1,1);
  await assert.rejects(guard.verify(),/IMAGE_CHANGED/);
  assert.deepEqual(await guard.beforeReopen(),{restored:0,datesReset:1});
  assert.equal((await stat(file)).mtimeMs,original);
  await rm(file);
  await assert.rejects(guard.verify());
  assert.deepEqual(await guard.beforeReopen(),{restored:1,datesReset:0});
  assert.equal((await stat(file)).mtimeMs,original);
  assert.deepEqual(await readFile(file),bytes);
  assert.deepEqual(await guard.beforeReopen(),{restored:0,datesReset:0});
});

test('a moved Links directory is never redirected to or recreated',async t=>{
  const {root,guard}=await staged(t);
  const dir=join(root,'Links');
  await rename(dir,join(root,'old'));
  await mkdir(dir,{mode:0o700});
  await assert.rejects(guard.beforeReopen(),/IMAGE_DIRECTORY_REPLACED/);
  await rm(dir,{recursive:true});
  await symlink(join(root,'old'),dir);
  await assert.rejects(guard.beforeReopen(),/UNSAFE_IMAGE_DIRECTORY/);
});

test('substituted files, aliases and changed in-memory sources cannot repair a link',async t=>{
  const {root,file,guard,bytes}=await staged(t);
  const old=join(root,'old.jpg');
  await rename(file,old);
  await writeFile(file,bytes,{mode:0o400});
  await assert.rejects(guard.beforeReopen(),/IMAGE_REPLACED/);
  await rm(file);
  await writeFile(file,Buffer.alloc(bytes.length),{mode:0o400});
  await assert.rejects(guard.beforeReopen(),/IMAGE_BYTES_CHANGED/);
  await rm(file);
  await symlink(old,file);
  await assert.rejects(guard.beforeReopen());
  await rm(file);
  await link(old,file);
  await assert.rejects(guard.beforeReopen(),/IMAGE_CHANGED/);
  await rm(file);
  bytes.fill(0);
  await assert.rejects(guard.beforeReopen(),/IMAGE_BYTES_CHANGED/);
  await assert.rejects(stat(file));
  assert.equal((await readFile(old)).toString(),'approved image');
});

import { produceEditableInddDerivative } from '../packages/native-bridge/src/indd-derivative-service.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

async function roundtrip(t:TestContext, fault: 'missing'|'date'|'wrong-root'|'modified'|'changed') {
  const {root,file,guard,bytes,original}=await staged(t);
  const host=createMockExtendScriptHost();
  t.after(()=>host.cleanup());
  const doc=host.app.documents.add();
  doc.save({fsName:join(root,'working.indd')});
  const destination=join(root,'copy.indd');
  const calls:string[]=[];
  const result=produceEditableInddDerivative({
    runDir:root, allowedFolder:root, destinationInddPath:destination,
    targetDocument:{nativeDocumentId:doc.id,filePath:doc.fullName.fsName},
    verifyReopen:true, stagedLinks:guard,
    runner:async input=>{
      calls.push(input.stepName);
      if(input.stepName==='reopen-indd-derivative'){
        assert.deepEqual(await readFile(file),bytes);
        assert.equal((await stat(file)).mtimeMs,original);
      }
      const reply=await host.runDispatch(input);
      if(input.stepName==='close-before-reopen-indd'){
        if(fault==='missing') await rm(file);
        if(fault==='date') await utimes(file,1,1);
        if(fault==='changed'){
          await rm(file);
          await writeFile(file,Buffer.alloc(bytes.length),{mode:0o400});
        }
      }
      if(input.stepName==='reopen-indd-derivative'){
        if(fault==='wrong-root') reply.parsedResult.filePath=join(root,'old','copy.indd');
        if(fault==='modified') reply.parsedResult.modified=true;
      }
      return reply;
    },
  });
  if(fault==='changed'){
    await assert.rejects(result,/IMAGE_BYTES_CHANGED/);
    assert.ok(!calls.includes('reopen-indd-derivative'));
  } else if(fault==='wrong-root'||fault==='modified') {
    await assert.rejects(result,/identity or saved state/);
  } else {
    const receipt=await result;
    assert.deepEqual(receipt.linkRepairs,{restored:Number(fault==='missing'),datesReset:Number(fault==='date')});
    assert.equal(receipt.reopenedFilePath,destination);
    assert.equal(receipt.reopenVerified,true);
  }
}

for(const fault of ['missing','date','wrong-root','modified','changed'] as const){
  test('derivative VM close and reopen boundary: '+fault,t=>roundtrip(t,fault));
}
