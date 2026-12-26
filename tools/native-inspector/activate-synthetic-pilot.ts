import { constants } from 'node:fs';
import { readFileSync } from 'node:fs';
import { open, readFile, lstat, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PILOT_BASE_URL, PILOT_EVIDENCE_CLASSIFICATION } from './prepare-synthetic-pilot.ts';
import { localApiTokenHeader } from './local-api-token.ts';
import { HOST_CHANNEL_CAPABILITIES, HostChannelTicketSchema, canonicalJson, targetScopeDigest } from '../../packages/native-bridge/src/host-channel-protocol.ts';

export const PILOT_ACTIVATION_CONFIRMATION = 'I_AUTHORIZE_ONE_READ_ONLY_REPORT';
const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export interface ActivateSyntheticPilotOptions {
  readonly baseUrl: string;
  readonly evidencePath: string;
  readonly ticketPath: string;
  readonly expectedHostVersion: string;
  readonly expectedUxpVersion: string;
  readonly confirmation: string;
  readonly pairingSecret: string;
  readonly workspaceRoot?: string;
  /** Test-only isolated data root; normal CLI use follows FOLIOWEAVE_DATA_DIR. */
  readonly dataRoot?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ActivateSyntheticPilotResult {
  readonly ticketPath: string;
  readonly jobId: string;
  readonly expiresAt: string;
  readonly classification: 'owner-issued-one-use-channel-ticket';
}

/** Issues one explicit owner-authorized channel ticket; it never contacts the UXP report route. */
export async function activateSyntheticPilot(options: ActivateSyntheticPilotOptions): Promise<ActivateSyntheticPilotResult> {
  assertLocalBase(options.baseUrl);
  if (options.confirmation !== PILOT_ACTIVATION_CONFIRMATION) throw new Error(`Activation requires the exact typed confirmation ${PILOT_ACTIVATION_CONFIRMATION}; no request was made.`);
  if (typeof options.pairingSecret !== 'string' || options.pairingSecret.length < 32) throw new Error('FOLIOWEAVE_LOCAL_PAIRING_SECRET must contain at least 32 characters; no request was made.');
  assertVersion(options.expectedHostVersion, 'InDesign');
  assertVersion(options.expectedUxpVersion, 'UXP');

  const workspaceRoot = path.resolve(options.workspaceRoot ?? SCRIPT_ROOT);
  const pilotRoot = path.join(workspaceRoot, '.local', 'artifacts', 'g1-live-pilot');
  const evidencePath = path.resolve(options.evidencePath);
  const ticketPath = path.resolve(options.ticketPath);
  assertInside(evidencePath, pilotRoot, 'Evidence manifest');
  assertInside(ticketPath, pilotRoot, 'Ticket file');
  const evidence = await readEvidence(evidencePath);
  const jobId = evidence.readinessJobId;
  if (typeof jobId !== 'string' || jobId.length < 1 || typeof evidence.issuePlan?.digest !== 'string' ||
      evidence.classification !== PILOT_EVIDENCE_CLASSIFICATION || evidence.worker?.hostContacted !== false ||
      evidence.worker?.phase !== 'worker-exited' || evidence.worker?.exitCode !== 0 ||
      typeof evidence.source?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.source.sha256) ||
      typeof evidence.derivative?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.derivative.sha256) ||
      typeof evidence.materialization?.path !== 'string' || !path.isAbsolute(evidence.materialization.path)) {
    throw new Error('Evidence manifest is not a successful, exact synthetic readiness record; no activation request was made.');
  }
  await ensurePrivateParents(workspaceRoot, pilotRoot, path.dirname(ticketPath));
  try { await lstat(ticketPath); throw new Error('Ticket output already exists.'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Ticket output must be a fresh, unused path; choose a new file before activation.');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = options.baseUrl;
  const tokenHeader = await localApiTokenHeader(options.dataRoot);
  const cookie = await pairLocalOwner(fetchImpl, origin, options.pairingSecret, tokenHeader);
  let activation: Record<string, any>;
  try {
    activation = await postActivation(fetchImpl, origin, cookie, {
      jobId,
      expectedHostVersion: options.expectedHostVersion,
      expectedUxpVersion: options.expectedUxpVersion,
      confirmReadOnly: true,
    }, tokenHeader);
  } catch {
    throw new Error('Activation response is unknown; do not repeat this command or reuse the job. Check owner session status and reconcile before creating a new readiness job.');
  }
  const ticket = activation.ticket;
  const expiresAt = typeof activation.expiresAt === 'string' ? activation.expiresAt : ticket?.expiresAt;
  if (!isRecord(ticket) || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) ||
      !isTicketBoundToApproval(ticket, evidence, options.expectedHostVersion, options.expectedUxpVersion, Date.now()) ||
      Date.parse(expiresAt) !== Date.parse(ticket.expiresAt)) {
    throw new Error('The local server returned an incomplete or mismatched host/runtime activation scope; outcome is unknown. Do not retry this job; inspect status and reconcile.');
  }
  const serialized = `${JSON.stringify(ticket, null, 2)}\n`;
  let file;
  try {
    file = await open(ticketPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    await file.writeFile(serialized, { encoding: 'utf8' });
    await file.sync();
    await file.close();
    file = undefined;
    const info = await lstat(ticketPath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error('Ticket file permissions are unsafe.');
    const persisted = JSON.parse(await readFile(ticketPath, 'utf8')) as Record<string, any>;
    if (persisted.credential !== ticket.credential || persisted.sessionId !== ticket.sessionId) throw new Error('Ticket file readback mismatch.');
  } catch {
    try { await file?.close(); } catch { /* best effort only */ }
    throw new Error('Owner activation may have succeeded but the one-use ticket was not safely stored. Do not retry; inspect session status and reconcile.');
  }
  return { ticketPath, jobId, expiresAt, classification: 'owner-issued-one-use-channel-ticket' };
}

function isTicketBoundToApproval(ticket: Record<string, any>, evidence: Record<string, any>, hostVersion: string, uxpVersion: string, now: number): boolean {
  const parsed = HostChannelTicketSchema.safeParse(ticket);
  if (!parsed.success) return false;
  const value = parsed.data;
  const expectedTarget = {
    projectId: evidence.project.projectId,
    fileId: evidence.source.fileId,
    sourceArtifactId: evidence.source.artifactId,
    sourceSha256: evidence.source.sha256,
    derivativeArtifactId: evidence.derivative.artifactId,
    derivativeSha256: evidence.derivative.sha256,
    jobId: evidence.readinessJobId,
    issuePlanId: evidence.issuePlan.planId,
    issuePlanVersion: evidence.issuePlan.version,
    issuePlanDigest: evidence.issuePlan.digest,
    materializationId: evidence.materialization.materializationId,
    expectedPath: evidence.materialization.path,
  };
  let candidatePluginDigest: string;
  try { candidatePluginDigest = createHash('sha256').update(readFileSync(fileURLToPath(new URL('./channel-candidate/main.js', import.meta.url)))).digest('hex'); }
  catch { return false; }
  return value.expectedHostVersion === hostVersion && value.expectedUxpVersion === uxpVersion &&
    value.target.jobId === evidence.readinessJobId && canonicalJson(value.target) === canonicalJson(expectedTarget) &&
    value.targetScopeDigest === targetScopeDigest(expectedTarget) && value.pluginSha256 === candidatePluginDigest &&
    canonicalJson(value.capabilities) === canonicalJson(HOST_CHANNEL_CAPABILITIES) && Date.parse(value.issuedAt) <= now &&
    Date.parse(value.expiresAt) > now && Date.parse(value.expiresAt) - Date.parse(value.issuedAt) <= 60_000;
}

async function readEvidence(evidencePath: string): Promise<Record<string, any>> {
  try {
    const info = await lstat(evidencePath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error('unsafe');
    const value: unknown = JSON.parse(await readFile(evidencePath, 'utf8'));
    if (!isRecord(value)) throw new Error('invalid');
    return value;
  } catch {
    throw new Error('Evidence manifest must be a readable private, non-symlink file under .local/artifacts/g1-live-pilot; no activation request was made.');
  }
}

async function pairLocalOwner(fetchImpl: typeof fetch, origin: string, secret: string, tokenHeader: Record<string, string>): Promise<string> {
  const response = await fetchImpl(`${origin}/api/local-identity/pair`, {
    method: 'POST', redirect: 'error', headers: { Origin: origin, 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify({ pairingSecret: secret }),
  });
  if (!response.ok) throw new Error('Local pairing was refused; verify the configured secret and running local server.');
  const value = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!value || !value.startsWith('folio_local_session=')) throw new Error('Local pairing did not return the expected HttpOnly cookie; stop and inspect the server.');
  return value;
}

async function postActivation(fetchImpl: typeof fetch, origin: string, cookie: string, body: unknown, tokenHeader: Record<string, string>): Promise<Record<string, any>> {
  const response = await fetchImpl(`${origin}/api/native-channel/pilot-activation`, {
    method: 'POST', redirect: 'error', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', ...tokenHeader }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Activation was refused.');
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('Activation response was invalid.');
  return value;
}

function assertLocalBase(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Pilot activation requires the exact local app URL ${PILOT_BASE_URL}.`); }
  if (url.origin !== PILOT_BASE_URL || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`Pilot activation requires ${PILOT_BASE_URL}; remote hosts, aliases and alternate ports are refused.`);
  }
}

function assertVersion(value: string, label: string): void {
  if (typeof value !== 'string' || value.length > 64 || !/^\d+\.\d+(?:\.\d+){0,2}$/.test(value)) {
    throw new Error(`Supply the exactly observed ${label} version (for example 21.6.0.57); no activation request was made.`);
  }
}

function assertInside(target: string, root: string, label: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative === '.' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} must be under .local/artifacts/g1-live-pilot/ so no ticket or private evidence enters Git.`);
  }
}

async function ensurePrivateParents(workspaceRoot: string, pilotRoot: string, parent: string): Promise<void> {
  for (const directory of [path.join(workspaceRoot, '.local'), path.join(workspaceRoot, '.local', 'artifacts'), pilotRoot, parent]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || ([pilotRoot, parent].includes(directory) && (info.mode & 0o077) !== 0)) {
      throw new Error('Ticket output ancestry contains a symlink, non-directory, or non-private pilot folder.');
    }
  }
}

function isRecord(value: unknown): value is Record<string, any> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function parseArgs(argv: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key?.startsWith('--')) throw new Error('Expected named options. See `bun run pilot:activate -- --help`.');
    if (key === '--help') { values[key] = ''; continue; }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`Option ${key} requires a value.`);
    if (values[key]) throw new Error(`Option ${key} was supplied more than once.`);
    values[key] = value;
  }
  return values;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ('--help' in args) {
    console.log('Issue one scoped read-only pilot ticket for a prepared synthetic job.\nUsage: FOLIOWEAVE_LOCAL_PAIRING_SECRET=... bun run pilot:activate -- --evidence .local/artifacts/g1-live-pilot/<run>/synthetic-pilot-evidence.json --ticket-out .local/artifacts/g1-live-pilot/<run>/one-use-ticket.json --indesign-version 21.6.0.57 --uxp-version 8.0.0 --confirm I_AUTHORIZE_ONE_READ_ONLY_REPORT');
    return;
  }
  const required = ['--evidence', '--ticket-out', '--indesign-version', '--uxp-version', '--confirm'];
  for (const key of required) if (!args[key]) throw new Error(`Missing ${key}; see bun run pilot:activate -- --help.`);
  const result = await activateSyntheticPilot({
    baseUrl: PILOT_BASE_URL,
    evidencePath: path.resolve(args['--evidence']!),
    ticketPath: path.resolve(args['--ticket-out']!),
    expectedHostVersion: args['--indesign-version']!,
    expectedUxpVersion: args['--uxp-version']!,
    confirmation: args['--confirm']!,
    pairingSecret: process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET ?? '',
  });
  console.log(JSON.stringify({ status: result.classification, jobId: result.jobId, expiresAt: result.expiresAt, ticketPath: result.ticketPath }));
  console.log('Paste this private ticket file into the reviewed UXP panel only during a separately authorized pilot. The file contains a one-use bearer credential; do not share or commit it.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'Pilot activation failed.'); process.exitCode = 1; });
}
