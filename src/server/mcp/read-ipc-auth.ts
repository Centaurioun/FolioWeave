import { randomBytes } from 'node:crypto';
import { link, lstat, unlink } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ReadBindingSchema } from './read-contract.ts';
import {
  READ_IPC_HANDSHAKE_MS,
  READ_IPC_MAX_CONNECTIONS,
  type ReadIpcHostOptions,
} from './read-ipc-contract.ts';
import {
  assertPrivateReadIpcDirectory as privateDirectory,
  computeReadIpcProof as proof,
  connectReadIpc,
  equalReadIpcProof as equal,
  failReadIpcAuth as fail,
  ReadIpcHelloSchema as Hello,
  ReadIpcProofSchema as Proof,
  ReadIpcTokenSchema as Token,
  withReadIpcDeadline as deadline,
} from './read-ipc-client.ts';
import { createReadIpcFrameChannel, createReadIpcRpcTransport } from './read-ipc-frames.ts';
import { createReadOnlyMcpHostSession } from './read-host.ts';
import { createReadSourceWorkGroup } from './read-service.ts';

export { connectReadIpc };

export async function listenReadIpc(options: ReadIpcHostOptions): Promise<{ close(): Promise<void> }> {
  const binding = ReadBindingSchema.parse(options.binding);
  await privateDirectory(options.socketPath);
  // Never remove an existing path, even if it appears to be a stale socket.
  try { await lstat(options.socketPath); fail(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  const sockets = new Set<Socket>();
  const sessions = new Set<{ close(): Promise<void> }>();
  const sourceWork = createReadSourceWorkGroup();
  // A disconnected socket cannot cancel an arbitrary host resolver. Keep its
  // slot until it settles, including lookups made during read revalidation.
  const lookups = new Set<Promise<unknown>>();
  let closing = false;
  function resolveSession(id: string) {
    if (closing || lookups.size >= READ_IPC_MAX_CONNECTIONS) return Promise.resolve(null);
    const work = Promise.resolve().then(() => options.resolveSession(id));
    lookups.add(work);
    void work.then(() => lookups.delete(work), () => lookups.delete(work));
    return work;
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
        const resolved = await resolveSession(sessionId);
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
      const authority = {
        ...options.authority,
        channel: (provided: string) => ({
          async resolveIdentity() {
            if (provided !== initialCredential) return null;
            const current = await resolveSession(initialId);
            if (!current || current.readCredential !== initialCredential ||
              !equal(current.secret, initialSecret)) return null;
            return options.authority.channel(initialCredential).resolveIdentity();
          },
        }),
      };
      const transport = createReadIpcRpcTransport(channel);
      const host = options.createSession
        ? await options.createSession({ authority, credential: initialCredential, binding, transport })
        : await createReadOnlyMcpHostSession({ authority, credential: initialCredential,
          binding, source: options.source, work: sourceWork, transport });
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
      if (lookups.size) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.allSettled([...lookups]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Read IPC shutdown has unresolved session work')), READ_IPC_HANDSHAKE_MS);
            }),
          ]);
        } finally { if (timer) clearTimeout(timer); }
      }
    })();
  } };
}
