import assert from 'node:assert/strict';
import test from 'node:test';
import {UPSTREAM_COMMIT,classify,gate,labelTools,refusal,validateGatewayConfig} from '../tools/indesign-mcp/guard.mjs';

test('pins upstream and denies arbitrary native execution',()=>{
  assert.equal(UPSTREAM_COMMIT,'26b01ad2876cfa00e2cfc88dad575a6c2ef95a78');
  assert.equal(classify('document_listOpen'),'read-only');
  assert.equal(classify('font_list'),'read-only');
  for(const name of ['script_run','export_executeScript','page_delete','document_save','recipe_flowTextStory'])
    assert.notEqual(classify(name),'read-only');
});
test('tool catalog remains complete but locked tools are visibly marked',()=>{
  const before={jsonrpc:'2.0',id:2,result:{tools:[{name:'document_listOpen'},{name:'document_save'},{name:'script_run'}]}};
  const after=labelTools(before);
  assert.equal(after.result.tools.length,3);
  assert.match(after.result.tools[0].description,/read-only/);
  assert.match(after.result.tools[1].description,/pending-approval/);
  assert.match(after.result.tools[2].description,/refused/);
});
test('only approved exact request may reach Adobe',()=>{
  const call=(name:string,args:unknown={})=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  assert.equal(gate(call('document_listOpen')),'forward');
  assert.equal(gate(call('font_list')),'forward');
  assert.equal(gate(call('font_list',{query:'Adobe'})),'refuse');
  assert.equal(gate(call('font_find',{query:'Adobe'})),'refuse');
  for(const name of ['document_getInfo','document_getState','page_listAll','text_getContent','font_missing_check','export_preflight','preview_document','list_restartNumbering'])
    assert.equal(gate(call(name)),'refuse',`${name} must not fall back to an implicit front document`);
  assert.equal(gate(call('document_listOpen'),{nativePending:true}),'refuse');
  assert.equal(gate(call('document_listOpen',{script:'x'})),'refuse');
  assert.equal(gate(call('script_run',{code:'app.documents.add()'})),'refuse');
  assert.equal(gate(call('document_save')),'refuse');
  assert.equal(gate({...call('document_listOpen'),params:{name:'document_listOpen',approval:'forged'}}),'refuse');
});
test('unknown RPC methods never pass through',()=>{
  assert.equal(gate({jsonrpc:'2.0',id:1,method:'initialize'}),'forward');
  assert.equal(gate({jsonrpc:'2.0',id:1,method:'tools/list'}),'forward');
  assert.equal(gate({jsonrpc:'2.0',method:'notifications/initialized'}),'forward');
  assert.equal(gate({jsonrpc:'2.0',id:1,method:'resources/read'}),'refuse');
  assert.equal(gate({jsonrpc:'2.0',id:1,method:'prompts/get'}),'refuse');
  assert.equal(gate({jsonrpc:'2.0',method:'tools/call',params:{name:'document_listOpen'}}),'drop');
  assert.equal(gate(null),'drop');
  assert.match(refusal(1).error.message,/No Adobe command dispatched/);
});
test('gateway configuration is restricted to numeric loopback, stdio and disabled alternate bridges',()=>{
  const config={bridge:{host:'127.0.0.1',port:8120,maxPayload:1048576,timeout:30000},httpBridge:{enabled:false},server:{transport:'stdio'},comBridge:{enabled:false}};
  assert.equal(validateGatewayConfig(config),true);
  for(const invalid of [
    {...config,bridge:{...config.bridge,host:'0.0.0.0'}},
    {...config,bridge:{...config.bridge,port:8121}},
    {...config,bridge:{...config.bridge,maxPayload:1048577}},
    {...config,bridge:{...config.bridge,timeout:30001}},
    {...config,httpBridge:{enabled:true}},
    {...config,server:{transport:'http'}},
    {...config,comBridge:{enabled:true}},
  ]) assert.equal(validateGatewayConfig(invalid),false);
});
