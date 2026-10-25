#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPECTED_INDESIGN_BUNDLE_VERSION, UPSTREAM_BRIDGE_PATCHED_SHA256, UPSTREAM_COMMIT, UPSTREAM_FONT_LIST_HANDLER_SHA256, UPSTREAM_FONT_LIST_WRAPPED_SHA256, UPSTREAM_LIST_OPEN_COMPONENTS, UPSTREAM_LIST_OPEN_WRAPPED_SHA256, UPSTREAM_VERSION, gate, refusal, labelTools, validateGatewayConfig } from './guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_TOKEN_ENV = 'FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN';
const BRIDGE_MARKER = 'FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN';
const MAX_PENDING_RPC = 16;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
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
  const bridge = path.join(root,'dist/bridge/BridgeServer.js');
  const manifestPath = path.join(root,'dist/.folioweave-nutria-bridge-auth.json');
  if (!statSync(entry).isFile() || !statSync(bridge).isFile()) throw Error('Pinned upstream must be built before starting');
  const manifest = JSON.parse(readFileSync(manifestPath,'utf8'));
  const config = JSON.parse(readFileSync(path.join(HERE,'upstream-config.json'),'utf8'));
  if (manifest.format !== 1 || manifest.upstreamCommit !== UPSTREAM_COMMIT ||
      manifest.packageVersion !== UPSTREAM_VERSION || manifest.marker !== BRIDGE_MARKER ||
      manifest.entrySha256 !== sha256(readFileSync(entry)) ||
      manifest.patchedBridgeSha256 !== UPSTREAM_BRIDGE_PATCHED_SHA256 ||
      manifest.patchedBridgeSha256 !== sha256(readFileSync(bridge)) ||
      manifest.listOpenScriptSha256 !== UPSTREAM_LIST_OPEN_WRAPPED_SHA256 ||
      manifest.fontListScriptSha256 !== UPSTREAM_FONT_LIST_WRAPPED_SHA256 ||
      manifest.fontListHandlerSha256 !== UPSTREAM_FONT_LIST_HANDLER_SHA256 ||
      sha256(readFileSync(path.join(root,'dist/handlers/FontHandler.js'))) !== UPSTREAM_FONT_LIST_HANDLER_SHA256 ||
      !readFileSync(bridge,'utf8').includes(BRIDGE_MARKER) || !validateGatewayConfig(config)) {
    throw Error('Prepared authenticated upstream build is missing or changed');
  }
  for (const [relative, expected] of Object.entries(UPSTREAM_LIST_OPEN_COMPONENTS)) {
    if (manifest.listOpenComponents?.[relative] !== expected || sha256(readFileSync(path.join(root,relative))) !== expected) {
      throw Error('Prepared read-only native handler identity mismatch');
    }
  }
  return {root,entry};
}
function assertInDesignRunning() {
  const rows = execFileSync('ps',['-axo','pid=,comm='],{encoding:'utf8',timeout:10000}).split('\n');
  const expected = '/Applications/Adobe InDesign 2026/Adobe InDesign 2026.app/Contents/MacOS/Adobe InDesign 2026';
  if (!rows.some(row => row.trim().split(/\s+/).slice(1).join(' ') === expected)) {
    throw Error('Adobe InDesign 2026 is not already running; gateway will not launch it');
  }
  const version=execFileSync('osascript',['-e','tell application "Adobe InDesign 2026" to get version'],{encoding:'utf8',timeout:10000}).trim();
  if(version!==EXPECTED_INDESIGN_BUNDLE_VERSION) throw Error(`Unsupported running InDesign bundle version: ${version}`);
  const count=Number(execFileSync('osascript',['-l','JavaScript','-e','Application("Adobe InDesign 2026").documents.length'],{encoding:'utf8',timeout:10000}).trim());
  if(!Number.isInteger(count)||count!==0) throw Error('Gateway requires exactly zero open InDesign documents');
}
async function assertBridgePortFree() {
  await new Promise((resolve,reject) => {
    const probe=net.createServer();
    probe.once('error',()=>reject(Error('Loopback bridge port 8120 is already occupied')));
    probe.listen(8120,'127.0.0.1',()=>probe.close(error=>error?reject(error):resolve()));
  });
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
export async function main() {
  if (process.env.FOLIOWEAVE_ENABLE_NUTRIA_MCP !== '1') throw Error('Gateway disabled by default');
  const {root,entry}=checkedUpstream();
  assertInDesignRunning();
  await assertBridgePortFree();
  const token=randomBytes(32).toString('base64url');
  const env={...process.env,FOLIOWEAVE_NUTRIA_ROOT:root,[BRIDGE_TOKEN_ENV]:token,
    HTTP_BRIDGE_ENABLED:'false',BRIDGE_HOST:'127.0.0.1',BRIDGE_PORT:'8120',
    SERVER_TRANSPORT:'stdio',COM_BRIDGE_ENABLED:'false',LOG_LEVEL:'warn',LOG_LEVEL_OVERRIDE:'warn'};
  const child=spawn(process.execPath,[entry,path.join(HERE,'upstream-config.json')],{
    cwd:root,shell:false,stdio:['pipe','pipe','pipe'],env
  });
  const proxy=spawn(process.execPath,[path.join(HERE,'secure-jxa-proxy.mjs')],{
    cwd:HERE,shell:false,stdio:['ignore','ignore','ignore','ipc'],env
  });
  let stopped=false;
  let ready=false;
  let upstreamExited=false;
  let proxyExited=false;
  const pending=new Map();
  function stop(message) {
    if(stopped) return;
    stopped=true;
    if(message){process.stderr.write('[FolioWeave MCP] '+message+'\n');process.exitCode=1;}
    if(!child.killed) child.kill('SIGTERM');
    if(!proxy.killed) proxy.kill('SIGTERM');
  }
  const startup = new Promise((resolve,reject) => {
    const timer=setTimeout(()=>reject(Error('Authenticated JXA bridge did not connect within 15 seconds')),15000);
    proxy.on('message',message=>{
      if(message?.type==='bridge-connected' && !ready) {ready=true;clearTimeout(timer);resolve();}
    });
    proxy.once('error',()=>{clearTimeout(timer);reject(Error('JXA proxy launch failed'));});
    proxy.once('exit',code=>{if(!ready){clearTimeout(timer);reject(Error(`JXA proxy exited before connection (${String(code)})`));}});
    child.once('error',()=>{clearTimeout(timer);reject(Error('Pinned MCP server launch failed'));});
    child.once('exit',code=>{if(!ready){clearTimeout(timer);reject(Error(`Pinned MCP server exited before bridge connection (${String(code)})`));}});
  });
  const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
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
  child.on('exit',code=>{upstreamExited=true;if(!stopped){process.stderr.write('[FolioWeave MCP] Upstream exited '+String(code)+'\n');process.exitCode=1;stop();}});
  proxy.on('error',()=>stop('JXA proxy process failed'));
  proxy.on('exit',()=>{proxyExited=true;if(!stopped)stop('JXA proxy exited unexpectedly');});
  process.on('SIGTERM',()=>stop());
  process.on('SIGINT',()=>stop());
  process.stdin.on('end',()=>stop());
  void startup.then(()=>{
    if(stopped) return;
    lines(process.stdin,1048576,line=>{
    let request;
    try {request=JSON.parse(line);} catch {stop('Invalid host request');return;}
    const nativePending=[...pending.values()].includes('tools/call');
    const decision=gate(request,{nativePending});
    if(decision==='drop') return;
    if(decision==='refuse') {send(refusal(request.id));return;}
    if(Object.prototype.hasOwnProperty.call(request,'id')) {
      const key=JSON.stringify(request.id);
      if(pending.has(key)){send(refusal(request.id));return;}
      if(pending.size>=MAX_PENDING_RPC){send(refusal(request.id));return;}
      pending.set(key,request.method);
    }
    child.stdin.write(line+'\n');
    },()=>stop('Oversized host message'));
  }).catch(error=>stop(error instanceof Error?error.message:'Bridge startup failed'));
  // Keep references observable for graceful process shutdown and diagnostics.
  return { child, proxy, get ready(){return ready;}, get stopped(){return stopped;}, get exits(){return {upstreamExited,proxyExited};} };
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {await main();} catch(error) {process.stderr.write('[FolioWeave MCP] '+String(error instanceof Error?error.message:'Startup failed')+'\n');process.exitCode=1;}
}
