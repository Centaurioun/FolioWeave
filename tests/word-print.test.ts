import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  assertRegularFile,
  assertSafeOutputDirectory,
  buildLibreOfficeArgs,
  buildLibreOfficeRegistryXcu,
  seedLibreOfficeProfile,
  wordPrint,
} from '../src/server/production/word-print.ts';
import {sha256Hex} from '../src/server/production/delivery-files.ts';

async function withTempWorkspace(run:(base:string)=>Promise<void>) {
  const base=await mkdtemp(join(tmpdir(),'fw-word-print-'));
  try {
    await run(base);
  } finally {
    await rm(base,{recursive:true,force:true});
  }
}

test('assertSafeOutputDirectory accepts private non-overlapping directory and returns canonical path',async()=>{
  await withTempWorkspace(async base=>{
    const outDir=join(base,'out');
    const dataDir=join(base,'data');
    await mkdir(outDir,{mode:0o700});
    await mkdir(dataDir,{mode:0o700});
    const canonical=await assertSafeOutputDirectory(outDir,{FOLIOWEAVE_DATA_DIR:dataDir});
    assert.equal(canonical,await realpath(outDir));
  });
});

test('assertSafeOutputDirectory rejects symlinks, non-directories, and group/world-writable directories',async()=>{
  await withTempWorkspace(async base=>{
    const dataDir=join(base,'data');
    const realOut=join(base,'real-out');
    const linkOut=join(base,'link-out');
    const filePath=join(base,'file.txt');
    const groupWritable=join(base,'group-w');
    const worldWritable=join(base,'world-w');
    await mkdir(dataDir,{mode:0o700});
    await mkdir(realOut,{mode:0o700});
    await symlink(realOut,linkOut);
    await writeFile(filePath,'x',{mode:0o600});
    await mkdir(groupWritable,{mode:0o700});
    await chmod(groupWritable,0o770);
    await mkdir(worldWritable,{mode:0o700});
    await chmod(worldWritable,0o777);

    const env={FOLIOWEAVE_DATA_DIR:dataDir};
    await assert.rejects(assertSafeOutputDirectory(linkOut,env),/WORD_PRINT_OUTPUT_DIR_UNSAFE/);
    await assert.rejects(assertSafeOutputDirectory(filePath,env),/WORD_PRINT_OUTPUT_DIR_UNSAFE/);
    await assert.rejects(assertSafeOutputDirectory(groupWritable,env),/WORD_PRINT_OUTPUT_DIR_UNSAFE/);
    await assert.rejects(assertSafeOutputDirectory(worldWritable,env),/WORD_PRINT_OUTPUT_DIR_UNSAFE/);
  });
});

test('assertSafeOutputDirectory rejects FOLIOWEAVE_DATA_DIR overlap while allowing sibling prefixes',async()=>{
  await withTempWorkspace(async base=>{
    const dataDir=join(base,'data');
    const nestedDir=join(dataDir,'exports');
    const siblingDir=join(base,'data-exports');
    await mkdir(nestedDir,{recursive:true,mode:0o700});
    await mkdir(siblingDir,{mode:0o700});
    const env={FOLIOWEAVE_DATA_DIR:dataDir};

    await assert.rejects(assertSafeOutputDirectory(dataDir,env),/WORD_PRINT_OUTPUT_DIR_OVERLAP/);
    await assert.rejects(assertSafeOutputDirectory(nestedDir,env),/WORD_PRINT_OUTPUT_DIR_OVERLAP/);
    await assert.rejects(assertSafeOutputDirectory(base,env),/WORD_PRINT_OUTPUT_DIR_OVERLAP/);

    const allowed=await assertSafeOutputDirectory(siblingDir,env);
    assert.equal(allowed,await realpath(siblingDir));
  });
});

test('wordPrint rejects unsafe outputDirectory before reading source or spawning soffice',async()=>{
  await withTempWorkspace(async base=>{
    const realOut=join(base,'real-out');
    const linkOut=join(base,'link-out');
    await mkdir(realOut,{mode:0o700});
    await symlink(realOut,linkOut);
    await assert.rejects(
      wordPrint({
        path:join(base,'nonexistent.docx'),
        sourceSha256:sha256Hex(Buffer.from('placeholder')),
        outputDirectory:linkOut,
      }),
      /WORD_PRINT_OUTPUT_DIR_UNSAFE/,
    );
  });
});

test('buildLibreOfficeArgs includes hardened non-interactive flags and profile URL',()=>{
  const args=buildLibreOfficeArgs({
    profileUrl:'file:///tmp/render/profile',
    outDir:'/tmp/render',
    inputFile:'/tmp/render/source.docx',
  });
  assert.deepEqual(args,[
    '-env:UserInstallation=file:///tmp/render/profile',
    '--headless',
    '--norestore',
    '--nofirststartwizard',
    '--nologo',
    '--nodefault',
    '--nolockcheck',
    '--convert-to',
    'pdf:writer_pdf_Export',
    '--outdir',
    '/tmp/render',
    '/tmp/render/source.docx',
  ]);
});

test('seedLibreOfficeProfile writes hardened registrymodifications.xcu disabling macros and link updates',async()=>{
  await withTempWorkspace(async base=>{
    const profileUrl=await seedLibreOfficeProfile(base);
    assert.ok(profileUrl.startsWith('file://'));
    assert.ok(profileUrl.endsWith('/profile'));
    const xcuPath=join(base,'profile','user','registrymodifications.xcu');
    const stat=await lstat(xcuPath);
    assert.equal(stat.mode & 0o077,0);
    const content=await readFile(xcuPath,'utf8');
    assert.equal(content,buildLibreOfficeRegistryXcu());
    assert.match(content,/DisableMacrosExecution.*<value>true<\/value>/);
    assert.match(content,/MacroSecurityLevel.*<value>3<\/value>/);
    assert.match(content,/BlockUntrustedRefererLinks.*<value>true<\/value>/);
    assert.match(content,/\/org\.openoffice\.Office\.Writer\/Content\/Update/);
    assert.match(content,/oor:name="Link".*<value>0<\/value>/);
  });
});

test('assertRegularFile accepts regular files and rejects symlinks or directories',async()=>{
  await withTempWorkspace(async base=>{
    const regular=join(base,'source.pdf');
    const link=join(base,'page-1.pdf');
    const subDir=join(base,'dir.pdf');
    await writeFile(regular,'%PDF-1.4\n',{mode:0o600});
    await symlink(regular,link);
    await mkdir(subDir,{mode:0o700});

    await assertRegularFile(regular);
    await assert.rejects(assertRegularFile(link),/WORD_PRINT_UNSAFE_ARTIFACT/);
    await assert.rejects(assertRegularFile(subDir),/WORD_PRINT_UNSAFE_ARTIFACT/);
  });
});
