import { createServer, createConnection, type Socket } from 'node:net';
import { chmod, lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { fingerprint } from '../agent-proposal-store.ts';

export const ProofGrant = z.string().regex(/^[a-f0-9]{48}$/);
export const ProofQuery = z.object({
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
  planId: z.string().min(1).max(200), expectedVersion: z.number().int().positive(),
  compositionId: z.string().min(1).max(200), derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['summary','page','package','review','spreads','pagination','status']), page: z.number().int().positive().max(10000).optional(),
  minimumPpi:z.number().int().min(1).max(2400).optional(),
  offset: z.number().int().min(0).max(100000).default(0),
}).strict();
type Query = z.infer<typeof ProofQuery>;
const maxResponse = 4 * 1024 * 1024;
const envelope=z.object({nonce:z.string().regex(/^[a-f0-9]{32}$/),mac:z.string().regex(/^[a-f0-9]{64}$/),
  payload:z.string().max(maxResponse)}).strict();
function sign(grant:string,domain:'request'|'response',nonce:string,data:unknown) {
  const payload=JSON.stringify(data);
  const mac=createHmac('sha256',grant).update(JSON.stringify(['fw-proof-v1',domain,nonce,payload])).digest('hex');
  return {nonce,mac,payload};
}
function authenticate(grant:string,domain:'request'|'response',message:unknown) {
  const {nonce,mac,payload}=envelope.parse(message);
  const expected=createHmac('sha256',grant).update(JSON.stringify(['fw-proof-v1',domain,nonce,payload])).digest();
  if (!timingSafeEqual(expected,Buffer.from(mac,'hex'))) throw new Error('UNAUTHENTICATED_PROOF_CHANNEL');
  return {nonce,data:JSON.parse(payload) as unknown};
}
const active = new Map<string,{ actor:string; stop:()=>void }>();
const dir = (grant:string) => '/tmp/fw-proof-' + fingerprint(ProofGrant.parse(grant)).slice(0,48);

function receive(socket:Socket, limit:number):Promise<unknown> {
  return new Promise((resolve,reject) => {
    let total = 0;
    const chunks:Buffer[] = [];
    const fail = () => { socket.destroy(); reject(new Error('PROOF_CHANNEL_UNAVAILABLE')); };
    socket.setTimeout(30000,fail);
    socket.once('error',fail);
    socket.once('close',()=>reject(new Error('PROOF_CHANNEL_CLOSED')));
    socket.on('data',(chunk:Buffer)=>{
      total += chunk.length;
      if (total > limit) return fail();
      chunks.push(chunk);
    });
    socket.once('end',()=>{
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { fail(); }
    });
  });
}

// A paired browser gives one local agent temporary access to one verified output.
// No credentials, workspace paths or user-provided filenames cross this channel.
export async function shareProof(root:string, actor:string, allowPages:boolean,
  valid:()=>boolean, load:(query:Query)=>Promise<unknown>) {
  if (active.size >= 8 || !valid()) throw new Error('PROOF_SHARE_UNAVAILABLE');
  const grant = randomBytes(24).toString('hex');
  const folder = dir(grant);
  const workspace = fingerprint(await realpath(root));
  const expiresAt = Date.now()+600000;
  let busy = false, remaining = 120, revoked = false;
  const sockets = new Set<Socket>();
  const used = new Set<string>();
  const allowed = () => !revoked && Date.now()<expiresAt && valid();
  const server = createServer({allowHalfOpen:true},socket=>{
    socket.on('error',()=>socket.destroy());
    if (busy || !remaining || !allowed()) return socket.destroy();
    busy = true;
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    void (async()=>{
      try {
        const {nonce,data:request}=authenticate(grant,'request',await receive(socket,8192));
        if (used.has(nonce)) throw new Error('EXPIRED_QUERY');
        const query = ProofQuery.parse(request);
        if (!allowed() || query.workspace!==workspace || (query.action==='page' && !allowPages)) throw new Error();
        used.add(nonce);
        remaining--;
        const data = await load(query);
        const bytes = Buffer.from(JSON.stringify(sign(grant,'response',nonce,{data,expiresAt,allowPages})));
        if (!allowed() || bytes.length>maxResponse) throw new Error();
        socket.end(bytes);
      } catch { socket.destroy(); }
      finally { busy = false; }
    })();
  });
  const stop = () => {
    if (revoked) return;
    revoked = true;
    active.delete(grant);
    for (const socket of sockets) socket.destroy();
    server.close(()=>void rmdir(folder).catch(()=>{}));
  };
  await mkdir(folder,{mode:0o700});
  try {
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject);
      server.listen(folder+'/p',()=>resolve());
    });
    server.on('error',stop);
    await chmod(folder+'/p',0o600);
    if (!allowed()) throw new Error();
    server.unref();
    active.set(grant,{actor,stop});
    setTimeout(stop,600000).unref();
    return { grant,expiresAt,allowPages };
  } catch (e) { stop(); throw e; }
}

export function revokeProof(actor:string,grant:string) {
  const entry = active.get(grant);
  if (entry?.actor===actor) entry.stop();
}

export async function requestProof(root:string, grant:string, request:Omit<Query,'workspace'>) {
  const folder = dir(grant);
  const stat = await lstat(folder);
  const endpoint = await lstat(folder+'/p');
  if (!stat.isDirectory() || !endpoint.isSocket() || stat.uid!==process.getuid?.() ||
      endpoint.uid!==stat.uid || (stat.mode & 0o077) || (endpoint.mode & 0o077)) throw new Error();
  const query = ProofQuery.parse({...request,workspace:fingerprint(await realpath(root))});
  const socket = createConnection({path:folder+'/p',allowHalfOpen:true});
  try {
    const response = receive(socket,maxResponse);
    const nonce=randomBytes(16).toString('hex');
    socket.end(JSON.stringify(sign(grant,'request',nonce,query)));
    const verified=authenticate(grant,'response',await response);
    if (verified.nonce!==nonce) throw new Error('UNEXPECTED_RESPONSE');
    const reply=z.object({data:z.unknown(),expiresAt:z.number().int().positive(),allowPages:z.boolean()}).strict().parse(verified.data);
    if (reply.expiresAt<=Date.now()) throw new Error('PROOF_GRANT_EXPIRED');
    return reply;
  } finally { socket.destroy(); }
}
