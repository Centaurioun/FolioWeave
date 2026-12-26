import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localApiTokenHeader } from './local-api-token.ts';

export const PILOT_BASE_URL = 'http://127.0.0.1:3000';
export const PILOT_EVIDENCE_CLASSIFICATION = 'synthetic-structural-idml-not-native-validated';
const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export interface PrepareSyntheticPilotOptions {
  readonly baseUrl: string;
  readonly pairingSecret: string;
  readonly outputDir: string;
  readonly workspaceRoot?: string;
  /** Test-only isolated data root; normal CLI use follows FOLIOWEAVE_DATA_DIR. */
  readonly dataRoot?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly idempotencyKey?: string;
}

export interface PrepareSyntheticPilotResult {
  readonly manifestPath: string;
  readonly readinessJobId: string;
  readonly classification: typeof PILOT_EVIDENCE_CLASSIFICATION;
  readonly sourceSha256: string;
  readonly derivativeSha256: string;
}

/** Prepares one fixed synthetic IDML through the already-running loopback app. */
export async function prepareSyntheticPilot(options: PrepareSyntheticPilotOptions): Promise<PrepareSyntheticPilotResult> {
  assertLocalBase(options.baseUrl);
  if (typeof options.pairingSecret !== 'string' || options.pairingSecret.length < 32) {
    throw new Error('FOLIOWEAVE_LOCAL_PAIRING_SECRET must contain at least 32 characters; configure it in the existing local server environment.');
  }
  const workspaceRoot = path.resolve(options.workspaceRoot ?? SCRIPT_ROOT);
  const outputDir = path.resolve(options.outputDir);
  const pilotRoot = path.join(workspaceRoot, '.local', 'artifacts', 'g1-live-pilot');
  assertInside(outputDir, pilotRoot, 'Output directory');
  await ensureSafePilotDirectory(workspaceRoot, pilotRoot, outputDir);
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = options.baseUrl;
  const tokenHeader = await localApiTokenHeader(options.dataRoot);
  const projectName = `Synthetic InDesign Pilot ${randomUUID()}`;
  const idempotencyKey = options.idempotencyKey ?? `pilot-readiness-${randomUUID()}`;

  const createdProject = await postJson(fetchImpl, `${origin}/api/projects`, {
    name: projectName,
    publicationTitle: 'FolioWeave Synthetic Pilot Fixture',
  }, origin, undefined, tokenHeader);
  const projectId = stringAt(createdProject, ['project', 'projectId'], 'project ID');

  const ingested = await postJson(fetchImpl, `${origin}/api/projects/${encodeURIComponent(projectId)}/fixtures`, {
    fixtureKey: 'minimal-valid.idml',
  }, origin, undefined, tokenHeader);
  const fileId = stringAt(ingested, ['file', 'fileId'], 'synthetic file ID');
  const sourceArtifactId = stringAt(ingested, ['artifact', 'artifactId'], 'source artifact ID');
  const sourceSha256 = stringAt(ingested, ['artifact', 'sha256'], 'source SHA-256');
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('Local app returned an invalid synthetic source hash; stop and inspect the local server.');

  const snapshotResponse = await getJson(fetchImpl, `${origin}/api/projects/${encodeURIComponent(projectId)}`, origin, tokenHeader);
  const plans = snapshotResponse.issuePlans;
  if (!Array.isArray(plans) || plans.length !== 1 || !isRecord(plans[0])) {
    throw new Error('The fresh synthetic project did not have exactly one issue plan; stop before readiness dispatch.');
  }
  const issuePlanId = stringAt(plans[0], ['planId'], 'issue plan ID');
  const issuePlanVersion = numberAt(plans[0], ['version'], 'issue plan version');

  const cookie = await pairLocalOwner(fetchImpl, origin, options.pairingSecret, tokenHeader);
  let readiness: Record<string, any>;
  try {
    readiness = await postJson(fetchImpl, `${origin}/api/native-readiness`, {
      projectId,
      fileId,
      sourceArtifactId,
      issuePlanId,
      expectedIssuePlanVersion: issuePlanVersion,
      idempotencyKey,
    }, origin, cookie, tokenHeader);
  } catch {
    throw new Error(`Synthetic readiness outcome is unknown; do not retry this run or reuse its idempotency key. Reconcile the local job before creating a new fixture.`);
  }
  const evidence = readiness.syntheticPilotEvidence;
  validateEvidence(evidence, { projectId, fileId, sourceArtifactId, sourceSha256, issuePlanId, issuePlanVersion, readinessJobId: readiness.job?.jobId });
  const manifest = {
    schemaVersion: 1,
    workflow: 'folioweave-synthetic-pilot-preparation-v1',
    ...evidence,
    generatedAt: new Date((options.now ?? Date.now)()).toISOString(),
  };
  const manifestPath = path.join(outputDir, 'synthetic-pilot-evidence.json');
  try {
    const file = await open(manifestPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await file.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8' });
      await file.sync();
    } finally { await file.close(); }
    const final = await lstat(manifestPath);
    if (!final.isFile() || final.isSymbolicLink() || final.nlink !== 1 || (final.mode & 0o077) !== 0) {
      throw new Error('Evidence manifest permissions or file identity are unsafe.');
    }
    const persisted = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, any>;
    if (persisted.readinessJobId !== evidence.readinessJobId || persisted.source?.sha256 !== evidence.source.sha256 || persisted.derivative?.sha256 !== evidence.derivative.sha256) {
      throw new Error('Evidence manifest read-back did not match the synthetic readiness response.');
    }
  } catch {
    throw new Error('Synthetic readiness completed but its private evidence manifest could not be safely persisted; do not repeat the readiness request. Inspect the job and reconcile manually.');
  }
  return {
    manifestPath,
    readinessJobId: evidence.readinessJobId,
    classification: PILOT_EVIDENCE_CLASSIFICATION,
    sourceSha256: evidence.source.sha256,
    derivativeSha256: evidence.derivative.sha256,
  };
}

function validateEvidence(value: unknown, expected: { projectId: string; fileId: string; sourceArtifactId: string; sourceSha256: string; issuePlanId: string; issuePlanVersion: number; readinessJobId: unknown }): asserts value is Record<string, any> {
  if (!isRecord(value) || value.classification !== PILOT_EVIDENCE_CLASSIFICATION ||
      value.project?.projectId !== expected.projectId || value.source?.fileId !== expected.fileId ||
      value.source?.artifactId !== expected.sourceArtifactId || value.source?.sha256 !== expected.sourceSha256 ||
      value.issuePlan?.planId !== expected.issuePlanId || value.issuePlan?.version !== expected.issuePlanVersion ||
      typeof value.issuePlan?.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.issuePlan.digest) ||
      typeof value.readinessJobId !== 'string' || value.readinessJobId !== expected.readinessJobId ||
      typeof value.derivative?.artifactId !== 'string' || !/^art_[a-f0-9-]{36}$/.test(value.derivative.artifactId) ||
      value.derivative.sha256 !== expected.sourceSha256 || !Number.isSafeInteger(value.derivative.sizeBytes) ||
      typeof value.materialization?.materializationId !== 'string' || typeof value.materialization?.path !== 'string' || !path.isAbsolute(value.materialization.path) ||
      !value.materialization.path.endsWith('.idml') || value.materialization.linkCount !== 1 ||
      value.worker?.phase !== 'worker-exited' || value.worker?.hostContacted !== false || value.worker?.exitCode !== 0 ||
      typeof value.worker?.responseDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.worker.responseDigest)) {
    throw new Error('Local server did not return a complete, exact synthetic pilot evidence record; do not activate a host session.');
  }
}

async function pairLocalOwner(fetchImpl: typeof fetch, origin: string, secret: string, tokenHeader: Record<string, string>): Promise<string> {
  const response = await fetchImpl(`${origin}/api/local-identity/pair`, {
    method: 'POST',
    redirect: 'error',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...tokenHeader },
    body: JSON.stringify({ pairingSecret: secret }),
  });
  if (!response.ok) throw new Error('Local pairing was refused; verify the configured secret and existing server before continuing.');
  const setCookie = response.headers.get('set-cookie');
  const cookie = setCookie?.split(';', 1)[0];
  if (!cookie || !cookie.startsWith('folio_local_session=')) throw new Error('Local pairing did not return the expected HttpOnly session cookie; stop and inspect the server.');
  return cookie;
}

async function postJson(fetchImpl: typeof fetch, url: string, body: unknown, origin: string, cookie?: string, tokenHeader: Record<string, string> = {}): Promise<Record<string, any>> {
  const response = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...tokenHeader, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Local endpoint refused the request (HTTP ${response.status}); stop and inspect the local server before trying another run.`);
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) throw new Error('Local endpoint returned an invalid JSON object; stop and inspect the local server.');
  return parsed;
}

async function getJson(fetchImpl: typeof fetch, url: string, origin: string, tokenHeader: Record<string, string>): Promise<Record<string, any>> {
  const response = await fetchImpl(url, { method: 'GET', redirect: 'error', headers: { Origin: origin, ...tokenHeader } });
  if (!response.ok) throw new Error(`Local project lookup failed (HTTP ${response.status}); stop before readiness dispatch.`);
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) throw new Error('Local project lookup returned invalid JSON; stop before readiness dispatch.');
  return parsed;
}

function assertLocalBase(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Pilot commands require the exact loopback app URL ${PILOT_BASE_URL}.`); }
  if (url.origin !== PILOT_BASE_URL || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`Pilot commands require the exact loopback app URL ${PILOT_BASE_URL}; remote hosts, aliases and alternate ports are refused.`);
  }
}

function assertInside(target: string, root: string, label: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative === '.' || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`${label} must be a fresh path below .local/artifacts/g1-live-pilot/ so private evidence stays out of Git.`);
  }
}

async function ensureSafePilotDirectory(workspaceRoot: string, pilotRoot: string, outputDir: string): Promise<void> {
  const localRoot = path.join(workspaceRoot, '.local');
  const artifactsRoot = path.join(localRoot, 'artifacts');
  for (const directory of [localRoot, artifactsRoot, pilotRoot]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Private pilot evidence ancestry contains a symlink or non-directory; refuse output.');
  }
  await mkdir(outputDir, { mode: 0o700 });
  const output = await lstat(outputDir);
  if (!output.isDirectory() || output.isSymbolicLink() || (output.mode & 0o077) !== 0) throw new Error('Pilot output directory must be a fresh private directory with mode 0700.');
}

function isRecord(value: unknown): value is Record<string, any> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function stringAt(value: unknown, pathKeys: readonly string[], label: string): string {
  let current = value;
  for (const key of pathKeys) current = isRecord(current) ? current[key] : undefined;
  if (typeof current !== 'string' || current.length === 0) throw new Error(`Local server omitted ${label}; stop and inspect the server response.`);
  return current;
}
function numberAt(value: unknown, pathKeys: readonly string[], label: string): number {
  let current = value;
  for (const key of pathKeys) current = isRecord(current) ? current[key] : undefined;
  if (typeof current !== 'number' || !Number.isSafeInteger(current) || current < 1) throw new Error(`Local server returned an invalid ${label}; stop before readiness dispatch.`);
  return current;
}

function parseArgs(argv: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key?.startsWith('--')) throw new Error('Expected named options. See `bun run pilot:prepare -- --help`.');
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
    console.log('Prepare one fixed synthetic IDML through the running local FolioWeave app.\nUsage: FOLIOWEAVE_LOCAL_PAIRING_SECRET=... bun run pilot:prepare -- --output-dir .local/artifacts/g1-live-pilot/<fresh-run>');
    return;
  }
  const outputDir = args['--output-dir'] ? path.resolve(args['--output-dir']) : path.join(SCRIPT_ROOT, '.local', 'artifacts', 'g1-live-pilot', `run-${randomUUID()}`);
  const result = await prepareSyntheticPilot({ baseUrl: PILOT_BASE_URL, pairingSecret: process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET ?? '', outputDir });
  console.log(JSON.stringify({ status: 'synthetic-pilot-prepared', manifestPath: result.manifestPath, readinessJobId: result.readinessJobId, classification: result.classification, sourceSha256: result.sourceSha256, derivativeSha256: result.derivativeSha256 }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'Synthetic pilot preparation failed.'); process.exitCode = 1; });
}
