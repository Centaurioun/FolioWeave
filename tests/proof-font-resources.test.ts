import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectProofFonts, summarizePdfFonts } from '../packages/native-bridge/src/r05/pdf-inspector.ts';

const heading = 'name   type   encoding   emb sub uni object ID\n----- ---- --- --- --- --- -----\n';

test('PDF font evidence counts resources without exposing names or conflating embedding and Unicode',()=>{
  const report=summarizePdfFonts(heading+
    'ABCDEF+Private TrueType WinAnsi yes yes no 20 0\r\n'+
    'Private Font CID Type 0C Identity-H no no yes 22 0\n');
  assert.deepEqual(report,{state:'measured',total:2,embedded:1,notEmbedded:1,subset:1,
    withoutUnicodeMap:1,scope:'pdf-font-resources'});
  assert.equal(summarizePdfFonts(heading).total,0);
  assert.throws(()=>summarizePdfFonts(heading+'unknown line\n'),/UNKNOWN_FONT_ROW/);
  assert.throws(()=>summarizePdfFonts(''),/UNKNOWN_FONT_TABLE/);
});

test('unreadable input never yields a successful font inventory',async()=>{
  assert.deepEqual(await inspectProofFonts(Buffer.from('not a proof')),{state:'unavailable'});
  assert.deepEqual(await inspectProofFonts(Buffer.from('%PDF-invalid')),{state:'unavailable'});
});

test('only a declared subset prefix is removed for exact PostScript comparison',()=>{
  const result=summarizePdfFonts(heading+
    'ABCDEF+Test-Bold TrueType WinAnsi yes yes no 1 0\n'+
    'ABCDEF+Test-Bold TrueType WinAnsi yes no no 2 0\n'+
    'Test-BoldItalic TrueType WinAnsi yes no yes 3 0\n'+
    'Test-Bold TrueType WinAnsi no no yes 4 0','Test-Bold');
  assert.equal(result.matching,2);
  assert.equal(result.matchingEmbedded,1);
});

test('a family prefix or unavailable range cannot satisfy native font checks',async()=>{
  const {verifyComposedNativeTypographyAndFonts: verify}=await import('../packages/native-bridge/src/r12/typography-font-observation.ts');
  const font={name:null,fontFamily:null,postScriptName:'ExampleExtended-Regular',status:'installed',
    rangeUse:{installed:1,documentLocal:1,unavailable:0}};
  const report={stories:[{id:'s',overset:false,paragraphs:[]}],textFrames:[],fonts:[font],
    preflightSummary:{hasOverset:false,hasMissingFonts:false,missingFonts:[]}};
  const check=()=>verify({nativeReport:report as unknown as Parameters<typeof verify>[0]['nativeReport'],
    targetNativeStoryId:'s',expectedFontFamilies:['Example']});
  assert.throws(check,/Expected font family/);
  font.postScriptName='Example-Regular';
  assert.equal(check().verifiedFontFamilies[0],'Example');
  font.rangeUse.unavailable=1;
  assert.throws(check,/missing fonts/);
});
