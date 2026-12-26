import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntrypoint } from '../../src/server/direct-entrypoint.js';
import { localApiTokenHeader } from './local-api-token.ts';

export type CoordinatorAction = 'execute' | 'status' | 'retire' | 'recover-reservation' | 'revoke-approval' | 'expire-approval' | 'recovery-binding' | 'pre-intent-recovery';
export type CoordinatorInput = {
  action: CoordinatorAction;
  origin: string;
  sessionFile: string;
  runId: string;
  admissionId?: string;
  approvalId?: string;
  reservationId?: string;
  /** Test-only isolated data root; normal CLI use follows FOLIOWEAVE_DATA_DIR. */
  dataRoot?: string;
};

type RequestBody = Record<string, string>;
type Transport = (origin: string, action: CoordinatorAction, cookie: string, body: RequestBody, dataRoot?: string) => Promise<unknown>;

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
}

/** Require an explicit IPv4 loopback address and port, with no URL decorations. */
export function validateCoordinatorOrigin(origin: string): number {
  const match = typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  const port = match ? Number(match[1]) : 0;
  if (!port || port > 65535) throw new Error('Origin must be http://127.0.0.1:<port>.');
  return port;
}

/** Only identifiers are sent. No caller-supplied identity or arbitrary fields are accepted. */
export function coordinatorBody(input: CoordinatorInput): RequestBody {
  if (!['execute', 'status', 'retire', 'recover-reservation', 'revoke-approval', 'expire-approval', 'recovery-binding', 'pre-intent-recovery'].includes(input.action) || !validId(input.runId)) {
    throw new Error('Invalid coordinator action or run ID.');
  }
  const needsAdmission = input.action === 'execute' || input.action === 'retire';
  const needsReservation = input.action === 'recover-reservation' || input.action === 'recovery-binding' || input.action === 'pre-intent-recovery';
  const needsApproval = input.action === 'revoke-approval' || input.action === 'expire-approval';
  if ((needsAdmission ? !validId(input.admissionId) : input.admissionId !== undefined) ||
      (needsReservation ? !validId(input.reservationId) : input.reservationId !== undefined) ||
      (needsApproval ? !validId(input.approvalId) : input.approvalId !== undefined)) {
    throw new Error('Invalid or unexpected admission/reservation ID for this action.');
  }
  return {
    runId: input.runId,
    ...(needsAdmission ? { admissionId: input.admissionId! } : {}),
    ...(needsReservation ? { reservationId: input.reservationId! } : {}),
    ...(needsApproval ? { approvalId: input.approvalId! } : {}),
  };
}

/** Read an explicitly supplied private regular file without following symlinks. */
export async function readCoordinatorCookie(sessionFile: string): Promise<string> {
  if (typeof sessionFile !== 'string' || !sessionFile) throw new Error('A private session file is required.');
  let file;
  try {
    file = await open(sessionFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 4096 ||
        (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw new Error('unsafe');
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw new Error('oversize');
    const data: unknown = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    const cookie = data && typeof data === 'object' && 'cookie' in data ? data.cookie : undefined;
    if (typeof cookie !== 'string' || !/^folio_local_session=[A-Za-z0-9_%.-]{16,512}$/.test(cookie)) throw new Error('invalid');
    return cookie;
  } catch {
    throw new Error('Cannot read a valid private paired-session file.');
  } finally {
    await file?.close();
  }
}

/** Native HTTP to the exact address avoids proxy configuration and redirect following. */
export const postCoordinatorRequest: Transport = async (origin, action, cookie, body, dataRoot) => {
  const port = validateCoordinatorOrigin(origin);
  if (!['execute', 'status', 'retire', 'recover-reservation', 'revoke-approval', 'expire-approval', 'recovery-binding', 'pre-intent-recovery'].includes(action) ||
      !/^folio_local_session=[A-Za-z0-9_%.-]{16,512}$/.test(cookie)) throw new Error('Invalid coordinator request.');
  if (!body || Object.keys(body).some((key) => !['runId', 'admissionId', 'reservationId', 'approvalId'].includes(key))) {
    throw new Error('Invalid coordinator request body.');
  }
  const tokenHeader = await localApiTokenHeader(dataRoot);
  const payload = JSON.stringify(coordinatorBody({ action, origin, sessionFile: '', ...body } as CoordinatorInput));
  return new Promise((resolveResponse, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method: 'POST',
      path: `/api/operations/execution-authority/${action}`,
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...tokenHeader },
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 1024 * 1024) {
          req.destroy();
          reject(new Error('Coordinator response exceeded the size limit; reconcile status before retrying.'));
        } else chunks.push(chunk);
      });
      res.on('error', () => reject(new Error('Coordinator response interrupted; reconcile status before retrying.')));
      res.on('end', () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`Coordinator returned HTTP ${res.statusCode ?? 'unknown'}; inspect status before retrying.`));
          return;
        }
        try { resolveResponse(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown); }
        catch { reject(new Error('Invalid coordinator response; reconcile status before retrying.')); }
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('Coordinator request timed out; reconcile status before retrying.'));
    }, 30_000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => reject(new Error('Coordinator request failed; reconcile status before retrying.')));
    req.end(payload);
  });
};

export async function runCoordinatorClient(input: CoordinatorInput, transport: Transport = postCoordinatorRequest): Promise<unknown> {
  validateCoordinatorOrigin(input.origin);
  const body = coordinatorBody(input);
  const cookie = await readCoordinatorCookie(input.sessionFile);
  return transport(input.origin, input.action, cookie, body, input.dataRoot);
}

export function parseCoordinatorArgs(args: string[]): CoordinatorInput {
  const [action, ...rest] = args;
  if (!['execute', 'status', 'retire', 'recover-reservation', 'revoke-approval', 'expire-approval', 'recovery-binding', 'pre-intent-recovery'].includes(action) || rest.length % 2 !== 0) {
    throw new Error('Usage: <execute|status|retire|recover-reservation> --origin URL --session-file PATH --run-id ID [--admission-id ID|--reservation-id ID].');
  }
  const options = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!['--origin', '--session-file', '--run-id', '--admission-id', '--reservation-id', '--approval-id'].includes(key) ||
        options.has(key) || !value || value.startsWith('--')) throw new Error('Invalid or duplicate coordinator option.');
    options.set(key, value);
  }
  const input: CoordinatorInput = {
    action: action as CoordinatorAction, origin: options.get('--origin') ?? '',
    sessionFile: options.get('--session-file') ?? '', runId: options.get('--run-id') ?? '',
    admissionId: options.get('--admission-id'), reservationId: options.get('--reservation-id'), approvalId: options.get('--approval-id'),
  };
  validateCoordinatorOrigin(input.origin);
  coordinatorBody(input);
  if (!input.sessionFile) throw new Error('A private session file is required.');
  return input;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  try {
    const result = await runCoordinatorClient(parseCoordinatorArgs(args));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    // Never print request headers, cookies, file contents or raw transport errors.
    process.stderr.write(`${error instanceof Error ? error.message : 'Coordinator client failed.'}\n`);
    process.exitCode = 1;
  }
}

if (basename(fileURLToPath(import.meta.url)) === 'execution-coordinator-client.ts' &&
    isDirectEntrypoint(process.argv[1], import.meta.url)) void main();
