#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPSTREAM_COMMIT, UPSTREAM_VERSION, gate, refusal, labelTools } from './guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
function checkedUpstream() {
  if (process.platform !== 'darwin') throw Error('Local JXA integration requires macOS');
  const location = process.env.FOLIOWEAVE_NUTRIA_ROOT;
  if (!location || !path.isAbsolute(location)) throw Error('Absolute upstream checkout path required');
  const root = realpathSync(location);
  const git = args => execFileSync('git', args, {cwd:root, encoding:'utf8', timeout:10000}).trim();
  if (git(['rev-parse','HEAD']) !== UPSTREAM_COMMIT ||
      git(['status','--porcelain','--untracked-files=no']) !== '') throw Error('Pinned upstream checkout mismatch or modified tracked files');
  const pkg = JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));
  if (pkg.name !== 'indesign-nutria-mcp' || pkg.version !== UPSTREAM_VERSION) throw Error('Upstream package identity mismatch');
  const entry = path.join(root,'dist/index.js');
  if (!statSync(entry).isFile()) throw Error('Pinned upstream must be built before starting');
  return {root,entry};
}
function lines(stream,max,callback,fail) {
  let pending = Buffer.alloc(0);
  stream.on('data',chunk => {
    pending = Buffer.concat([pending,chunk]);
    let i;
    while ((i=pending.indexOf(10)) >= 0) {
      const bytes=pending.subarray(0,i);
      pending=pending.subarray(i+1);
      if (bytes.length>max) {fail();return;}
      callback(bytes.toString('utf8'));
    }
    if (pending.length>max) fail();
  });
}
export function main() {
  if (process.env.FOLIOWEAVE_ENABLE_NUTRIA_MCP !== '1') throw Error('Gateway disabled by default');
  const {root,entry}=checkedUpstream();
  const child=spawn(process.execPath,[entry,path.join(HERE,'upstream-config.json')],{
    cwd:root,shell:false,stdio:['pipe','pipe','pipe'],
    env:{...process.env,HTTP_BRIDGE_ENABLED:'false',BRIDGE_HOST:'127.0.0.1',
      BRIDGE_PORT:'8120',SERVER_TRANSPORT:'stdio',COM_BRIDGE_ENABLED:'false',
      LOG_LEVEL:'warn',LOG_LEVEL_OVERRIDE:'warn'}
  });
  let stopped=false;
  const pending=new Map();
  function stop(message) {
    if(stopped) return;
    stopped=true;
    if(message){process.stderr.write('[FolioWeave MCP] '+message+'\n');process.exitCode=1;}
    child.kill('SIGTERM');
  }
  const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
  lines(process.stdin,1048576,line=>{
    let request;
    try {request=JSON.parse(line);} catch {stop('Invalid host request');return;}
    const decision=gate(request);
    if(decision==='drop') return;
    if(decision==='refuse') {send(refusal(request.id));return;}
    if(Object.prototype.hasOwnProperty.call(request,'id')) {
      const key=JSON.stringify(request.id);
      if(pending.has(key)){send(refusal(request.id));return;}
      pending.set(key,request.method);
    }
    child.stdin.write(line+'\n');
  },()=>stop('Oversized host message'));
  lines(child.stdout,8388608,line=>{
    let response;
    try {response=JSON.parse(line);} catch {stop('Invalid upstream response');return;}
    const key=JSON.stringify(response?.id);
    const method=pending.get(key);
    if(!method) return;
    pending.delete(key);
    send(method==='tools/list'?labelTools(response):response);
  },()=>stop('Oversized upstream response'));
  child.stderr.on('data',()=>undefined);
  child.on('error',()=>stop('Upstream launch failed'));
  child.on('exit',code=>{if(!stopped){process.stderr.write('[FolioWeave MCP] Upstream exited '+String(code)+'\n');process.exitCode=1;}stopped=true;});
  process.stdin.on('end',()=>stop());
  process.on('SIGTERM',()=>stop());
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {main();} catch(error) {process.stderr.write('[FolioWeave MCP] '+String(error instanceof Error?error.message:'Startup failed')+'\n');process.exitCode=1;}
}
