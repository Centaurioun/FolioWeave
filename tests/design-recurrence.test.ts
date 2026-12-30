import test from 'node:test';
import assert from 'node:assert/strict';
import {bodyLibrary,calibrateBody} from '../src/server/body-layouts.ts';

const sample=(issue:number,x:number)=>({issue,pageId:'p',frameId:'f',size:[500,700],box:[x,40,440,630],columns:1});
test('repetition within a single issue cannot qualify a body slot',()=>{
  const library=bodyLibrary([sample(1,50),sample(1,50)]);
  assert.equal(calibrateBody([sample(2,50)],library,0).missing,1);
});
test('calibration isolates issues and preserves competing candidates',()=>{
  const library=bodyLibrary([1,2].flatMap(i=>[sample(i,50),sample(i,51)]));
  assert.throws(()=>calibrateBody([sample(2,50)],library,1));
  assert.equal(calibrateBody([sample(3,50)],library,0).unique,1);
  assert.equal(calibrateBody([sample(3,50)],library,1).ambiguous,1);
  assert.equal(calibrateBody([{...sample(3,50),columns:2}],library,1).missing,1);
});
