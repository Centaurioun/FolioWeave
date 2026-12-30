import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { chmod, lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { fingerprint } from '../agent-proposal-store.ts';

export const ProofGrant = z.string().regex(/^[a-f0-9]{48}$/);
export const ProofQuery = z.object({
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
  planId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(),
  compositionId: z.string().min(1).max(200),
  derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['summary', 'page', 'package', 'review', 'spreads', 'pagination', 'status']),
  page: z.number().int().positive().max(10000).optional(),
  minimumPpi: z.number().int().min(1).max(2400).optional(),
  offset: z.number().int().min(0).max(100000).default(0),
}).strict();
type Query = z.infer<typeof ProofQuery>;
const maxResponse = 4 * 1024 * 1024;
const envelope = z.object({
  nonce: z.string().regex(/^[a-f0-9]{32}$/),
  mac: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.string().max(maxResponse),
}).strict();
const ProofReplySchema = z.object({
  data: z.unknown(),
  expiresAt: z.number().int().positive(),
  allowPages: z.boolean(),
}).strict();

function sign(grant: string, domain: 'request' | 'response', nonce: string, data: unknown) {
  const payload = JSON.stringify(data);
  const mac = createHmac('sha256', grant)
    .update(JSON.stringify(['fw-proof-v1', domain, nonce, payload]))
    .digest('hex');
  return { nonce, mac, payload };
}

function authenticate(grant: string, domain: 'request' | 'response', message: unknown) {
  const { nonce, mac, payload } = envelope.parse(message);
  const expected = createHmac('sha256', grant)
    .update(JSON.stringify(['fw-proof-v1', domain, nonce, payload]))
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(mac, 'hex'))) throw new Error('UNAUTHENTICATED_PROOF_CHANNEL');
  return { nonce, data: JSON.parse(payload) as unknown };
}

const active = new Map<string, { actor: string; stop: () => void }>();
const dir = (grant: string) => '/tmp/fw-proof-' + fingerprint(ProofGrant.parse(grant)).slice(0, 48);

function receive(socket: Socket, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    const fail = () => { socket.destroy(); reject(new Error('PROOF_CHANNEL_UNAVAILABLE')); };
    socket.setTimeout(30000, fail);
    socket.once('error', fail);
    socket.once('close', () => reject(new Error('PROOF_CHANNEL_CLOSED')));
    socket.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) return fail();
      chunks.push(chunk);
    });
    socket.once('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { fail(); }
    });
  });
}

interface ProofSessionContext {
  readonly grant: string;
  readonly workspace: string;
  readonly allowPages: boolean;
  readonly expiresAt: number;
  readonly used: Set<string>;
  readonly allowed: () => boolean;
  readonly load: (query: Query) => Promise<unknown>;
  readonly consumeRequest: () => void;
}

function assertAuthorizedProofQuery(options: {
  readonly query: Query;
  readonly workspace: string;
  readonly allowPages: boolean;
  readonly allowed: () => boolean;
}): void {
  if (!options.allowed()) throw new Error();
  if (options.query.workspace !== options.workspace) throw new Error();
  if (options.query.action === 'page' && !options.allowPages) throw new Error();
}

async function handleProofConnection(socket: Socket, session: ProofSessionContext): Promise<void> {
  const { nonce, data: request } = authenticate(session.grant, 'request', await receive(socket, 8192));
  if (session.used.has(nonce)) throw new Error('EXPIRED_QUERY');
  const query = ProofQuery.parse(request);
  assertAuthorizedProofQuery({
    query,
    workspace: session.workspace,
    allowPages: session.allowPages,
    allowed: session.allowed,
  });
  session.used.add(nonce);
  session.consumeRequest();
  const data = await session.load(query);
  const signed = sign(session.grant, 'response', nonce, {
    data,
    expiresAt: session.expiresAt,
    allowPages: session.allowPages,
  });
  const bytes = Buffer.from(JSON.stringify(signed));
  if (!session.allowed() || bytes.length > maxResponse) throw new Error();
  socket.end(bytes);
}

async function listenAndSecureProofServer(
  server: Server,
  folder: string,
  stop: () => void,
  allowed: () => boolean,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(folder + '/p', () => resolve());
  });
  server.on('error', stop);
  await chmod(folder + '/p', 0o600);
  if (!allowed()) throw new Error();
  server.unref();
}

// A paired browser gives one local agent temporary access to one verified output.
// No credentials, workspace paths or user-provided filenames cross this channel.
export async function shareProof(
  root: string,
  actor: string,
  allowPages: boolean,
  valid: () => boolean,
  load: (query: Query) => Promise<unknown>,
) {
  if (active.size >= 8 || !valid()) throw new Error('PROOF_SHARE_UNAVAILABLE');
  const grant = randomBytes(24).toString('hex');
  const folder = dir(grant);
  const workspace = fingerprint(await realpath(root));
  const expiresAt = Date.now() + 600000;
  let busy = false;
  let remaining = 120;
  let revoked = false;
  const sockets = new Set<Socket>();
  const used = new Set<string>();
  const allowed = () => {
    if (revoked || Date.now() >= expiresAt) return false;
    return valid();
  };
  const canAccept = () => {
    if (busy || remaining <= 0) return false;
    return allowed();
  };
  const session: ProofSessionContext = {
    grant,
    workspace,
    allowPages,
    expiresAt,
    used,
    allowed,
    load,
    consumeRequest: () => { remaining--; },
  };
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    if (!canAccept()) return socket.destroy();
    busy = true;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void (async () => {
      try {
        await handleProofConnection(socket, session);
      } catch {
        socket.destroy();
      } finally {
        busy = false;
      }
    })();
  });
  const stop = () => {
    if (revoked) return;
    revoked = true;
    active.delete(grant);
    for (const socket of sockets) socket.destroy();
    server.close(() => void rmdir(folder).catch(() => {}));
  };
  await mkdir(folder, { mode: 0o700 });
  try {
    await listenAndSecureProofServer(server, folder, stop, allowed);
    active.set(grant, { actor, stop });
    setTimeout(stop, 600000).unref();
    return { grant, expiresAt, allowPages };
  } catch (e) {
    stop();
    throw e;
  }
}

export function revokeProof(actor: string, grant: string) {
  const entry = active.get(grant);
  if (entry?.actor === actor) entry.stop();
}

async function assertSecureProofEndpoint(folder: string): Promise<void> {
  const stat = await lstat(folder);
  const endpoint = await lstat(folder + '/p');
  if (!stat.isDirectory() || !endpoint.isSocket()) throw new Error();
  const uid = process.getuid?.();
  if (stat.uid !== uid || endpoint.uid !== stat.uid) throw new Error();
  if ((stat.mode & 0o077) || (endpoint.mode & 0o077)) throw new Error();
}

function parseVerifiedProofReply(grant: string, expectedNonce: string, rawResponse: unknown) {
  const verified = authenticate(grant, 'response', rawResponse);
  if (verified.nonce !== expectedNonce) throw new Error('UNEXPECTED_RESPONSE');
  const reply = ProofReplySchema.parse(verified.data);
  if (reply.expiresAt <= Date.now()) throw new Error('PROOF_GRANT_EXPIRED');
  return reply;
}

export async function requestProof(root: string, grant: string, request: Omit<Query, 'workspace'>) {
  const folder = dir(grant);
  await assertSecureProofEndpoint(folder);
  const query = ProofQuery.parse({ ...request, workspace: fingerprint(await realpath(root)) });
  const socket = createConnection({ path: folder + '/p', allowHalfOpen: true });
  try {
    const response = receive(socket, maxResponse);
    const nonce = randomBytes(16).toString('hex');
    socket.end(JSON.stringify(sign(grant, 'request', nonce, query)));
    return parseVerifiedProofReply(grant, nonce, await response);
  } finally {
    socket.destroy();
  }
}
