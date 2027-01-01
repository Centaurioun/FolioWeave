import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, lstat, realpath, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ReadBindingSchema, ReadId } from './read-contract.ts';
import {
  READ_IPC_VERSION, READ_IPC_HANDSHAKE_MS, READ_IPC_MAX_CONNECTIONS,
  READ_IPC_MAX_REVALIDATION_LOOKUPS,
  ReadIpcClientConfigSchema, ReadIpcSecret,
  type ReadIpcClientConfig, type ReadIpcFrameChannel, type ReadIpcHostOptions, type ReadIpcSession,
} from './read-ipc-contract.ts';
import { createReadIpcFrameChannel, createReadIpcRpcTransport } from './read-ipc-frames.ts';
import { createReadOnlyMcpHostSession } from './read-host.ts';
import { createReadSourceWorkGroup } from './read-service.ts';

const Token = z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine(s =>
  Buffer.from(s, 'base64url').length === 32 && Buffer.from(s, 'base64url').toString('base64url') === s);
const Hello = z.object({ type: z.literal('hello'), version: z.literal(READ_IPC_VERSION),
  binding: ReadBindingSchema, sessionId: ReadId, clientNonce: Token }).strict();
const Challenge = z.object({ type: z.literal('challenge'), serverNonce: Token, proof: Token }).strict();
const Proof = z.object({ type: z.literal('proof'), proof: Token }).strict();
const Ready = z.object({ type: z.literal('ready'), proof: Token }).strict();

export class ReadIpcLookupUnavailableError extends Error {
  constructor(message = 'Read IPC session lookup unavailable') {
    super(message);
    this.name = 'ReadIpcLookupUnavailableError';
  }
}

function fail(): never { throw new Error('Read IPC authentication failed'); }
function proof(secret: string, role: 'server' | 'client' | 'ready',
  binding: z.infer<typeof ReadBindingSchema>, sessionId: string, clientNonce: string, serverNonce: string) {
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(JSON.stringify(['fw-read-ipc-v1', role, binding, sessionId, clientNonce, serverNonce])).digest('base64url');
}
function equal(a: string, b: string) {
  const x = Buffer.from(a, 'base64url'), y = Buffer.from(b, 'base64url');
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

async function privateDirectory(socketPath: string) {
  if (typeof process.getuid !== 'function' || !path.isAbsolute(socketPath) ||
      path.normalize(socketPath) !== socketPath || socketPath.includes('\0') ||
      Buffer.byteLength(socketPath) > 100) fail();
  const dir = path.dirname(socketPath);
  if (await realpath(dir) !== dir) fail();
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) fail();
}

async function deadline<T>(socket: Socket, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { socket.destroy(); reject(new Error('Read IPC handshake timed out')); }, READ_IPC_HANDSHAKE_MS);
  });
  try { return await Promise.race([work(), timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

export async function connectReadIpc(input: ReadIpcClientConfig): Promise<ReadIpcFrameChannel> {
  const config = ReadIpcClientConfigSchema.parse(input);
  ReadIpcSecret.parse(config.secret);
  await privateDirectory(config.socketPath);
  const socket = createConnection(config.socketPath);
  // Keep socket errors contained even during the connection and handshake.
  socket.on('error', () => {});
  const channel = createReadIpcFrameChannel(socket);
  try {
    await deadline(socket, async () => {
      const clientNonce = randomBytes(32).toString('base64url');
      await channel.send({ type: 'hello', version: READ_IPC_VERSION, binding: config.binding,
        sessionId: config.sessionId, clientNonce });
      const challenge = Challenge.parse(await channel.receive());
      const args = [config.binding, config.sessionId, clientNonce, challenge.serverNonce] as const;
      if (!equal(challenge.proof, proof(config.secret, 'server', ...args))) fail();
      await channel.send({ type: 'proof', proof: proof(config.secret, 'client', ...args) });
      const ready = Ready.parse(await channel.receive());
      if (!equal(ready.proof, proof(config.secret, 'ready', ...args))) fail();
    });
    return channel;
  } catch { channel.close(); socket.destroy(); return fail(); }
}

export async function listenReadIpc(options: ReadIpcHostOptions): Promise<{ close(): Promise<void> }> {
  const binding = ReadBindingSchema.parse(options.binding);
  await privateDirectory(options.socketPath);
  // Never remove an existing path, even if it appears to be a stale socket.
  try { await lstat(options.socketPath); fail(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  const sockets = new Set<Socket>();
  const sessions = new Set<{ close(): Promise<void> }>();
  const sourceWork = createReadSourceWorkGroup();
  // A disconnected socket cannot cancel an arbitrary host resolver. Keep each
  // lookup charged until it settles, while isolating authenticated per-RPC
  // revalidation from unauthenticated handshakes.
  const handshakeLookups = new Set<Promise<unknown>>();
  const revalidationLookups = new Set<Promise<unknown>>();
  let closing = false;
  function resolveInPool(
    pool: Set<Promise<unknown>>,
    limit: number,
    id: string,
  ): Promise<ReadIpcSession | null> {
    if (closing || pool.size >= limit) return Promise.reject(new ReadIpcLookupUnavailableError());
    const work = Promise.resolve().then(() => options.resolveSession(id));
    pool.add(work);
    const release = () => { pool.delete(work); };
    void work.then(release, release);
    return work;
  }
  function resolveHandshake(id: string): Promise<ReadIpcSession | null> {
    return resolveInPool(handshakeLookups, READ_IPC_MAX_CONNECTIONS, id);
  }
  function resolveRevalidation(id: string): Promise<ReadIpcSession | null> {
    return resolveInPool(revalidationLookups, READ_IPC_MAX_REVALIDATION_LOOKUPS, id);
  }
  const server = createServer(socket => {
    socket.on('error', () => {});
    if (closing || sockets.size >= READ_IPC_MAX_CONNECTIONS) { socket.destroy(); return; }
    sockets.add(socket);
    let session: { close(): Promise<void> } | undefined;
    socket.once('close', () => {
      sockets.delete(socket);
      if (session) { sessions.delete(session); void session.close().catch(() => {}); }
    });
    const channel = createReadIpcFrameChannel(socket);
    void (async () => {
      let credential: string | undefined;
      let secret: string | undefined;
      let sessionId: string | undefined;
      await deadline(socket, async () => {
        const hello = Hello.parse(await channel.receive());
        if (!isDeepStrictEqual(hello.binding, binding)) fail();
        sessionId = hello.sessionId;
        const resolved = await resolveHandshake(sessionId);
        if (socket.destroyed || closing) fail();
        if (!resolved || !Token.safeParse(resolved.secret).success) fail();
        const identity = await options.authority.channel(resolved.readCredential).resolveIdentity();
        if (!identity || !isDeepStrictEqual(identity.binding, binding)) fail();
        credential = resolved.readCredential;
        secret = resolved.secret;
        const serverNonce = randomBytes(32).toString('base64url');
        const args = [binding, sessionId, hello.clientNonce, serverNonce] as const;
        await channel.send({ type: 'challenge', serverNonce, proof: proof(secret, 'server', ...args) });
        const response = Proof.parse(await channel.receive());
        if (!equal(response.proof, proof(secret, 'client', ...args))) fail();
        await channel.send({ type: 'ready', proof: proof(secret, 'ready', ...args) });
      });
      if (socket.destroyed || closing || !credential || !secret || !sessionId) fail();
      const initialCredential = credential, initialSecret = secret, initialId = sessionId;
      let inFlightRevalidation: Promise<ReadIpcSession | null> | undefined;
      function revalidateSession(): Promise<ReadIpcSession | null> {
        if (closing) return Promise.reject(new ReadIpcLookupUnavailableError());
        if (inFlightRevalidation) return inFlightRevalidation;
        if (revalidationLookups.size >= READ_IPC_MAX_REVALIDATION_LOOKUPS) {
          return Promise.reject(new ReadIpcLookupUnavailableError());
        }
        const work = resolveRevalidation(initialId);
        inFlightRevalidation = work;
        const clear = () => { if (inFlightRevalidation === work) inFlightRevalidation = undefined; };
        void work.then(clear, clear);
        return work;
      }
      const authority = {
        ...options.authority,
        channel: (provided: string) => ({
          async resolveIdentity() {
            if (provided !== initialCredential) return null;
            const current = await revalidateSession();
            if (!current || current.readCredential !== initialCredential ||
              !equal(current.secret, initialSecret)) return null;
            return options.authority.channel(initialCredential).resolveIdentity();
          },
        }),
      };
      const host = await createReadOnlyMcpHostSession({ authority, credential: initialCredential,
        binding, source: options.source, work: sourceWork, transport: createReadIpcRpcTransport(channel) });
      if (socket.destroyed || closing) { await host.close(); return; }
      session = host;
      sessions.add(host);
    })().catch(() => { channel.close(); socket.destroy(); });
  });
  // Bind under an unpredictable private name. Publish with a hard link, which
  // fails if the destination exists. Node automatically unlinks its bind name
  // on close; it must never own the public name, which could be replaced.
  const bindPath = path.join(path.dirname(options.socketPath), `.${randomBytes(8).toString('hex')}`);
  if (Buffer.byteLength(bindPath) > 100) fail();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPath, () => { server.off('error', reject); resolve(); });
  });
  server.on('error', () => {});
  let own: Awaited<ReturnType<typeof lstat>>;
  try {
    own = await lstat(bindPath);
    await link(bindPath, options.socketPath);
    await unlink(bindPath);
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  let closePromise: Promise<void> | undefined;
  return { close() {
    return closePromise ??= (async () => {
      closing = true;
      // Close admission immediately. Capture rejection while socket and
      // listener cleanup proceeds so an unresolved source stays charged.
      const sourceDrain = sourceWork.close().then(() => null, error => error as Error);
      for (const socket of sockets) socket.destroy();
      await Promise.allSettled([...sessions].map(s => s.close()));
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      try {
        const current = await lstat(options.socketPath);
        if (current.dev === own.dev && current.ino === own.ino && current.isSocket()) await unlink(options.socketPath);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const sourceError = await sourceDrain;
      if (sourceError) throw sourceError;
      const pendingLookups = [...handshakeLookups, ...revalidationLookups];
      if (pendingLookups.length) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.allSettled(pendingLookups),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Read IPC shutdown has unresolved session work')), READ_IPC_HANDSHAKE_MS);
            }),
          ]);
        } finally { if (timer) clearTimeout(timer); }
      }
    })();
  } };
}
