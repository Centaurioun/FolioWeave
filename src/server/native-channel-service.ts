import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HostChannelTargetSchema,
  HostChannelTransportReportSchema,
  validateHostChannelReport,
  type HostChannelTarget,
  type HostChannelTicket,
} from '../../packages/native-bridge/src/host-channel-protocol.ts';
import { NativeArtifactMetadataSchema, type NativeJobRecord } from '../../packages/contracts/src/index.ts';
import { NativeChannelSessionManager } from './native-channel-session.ts';
import { NativeJobStore } from './native-job-store.ts';
import { LocalArtifactStore } from './artifact-store.ts';
import { TrustedNativeCatalog, type CatalogCurrentState } from './trusted-native-catalog.ts';
import { parseUniqueJsonObject } from './strict-json-object.ts';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHANNEL_PLUGIN_PATH = new URL(
  path.basename(MODULE_DIR) === 'dist-server'
    ? '../tools/native-inspector/channel-candidate/main.js'
    : '../../tools/native-inspector/channel-candidate/main.js',
  import.meta.url,
);
const MAX_CHANNEL_REPORT_BYTES = 16 * 1024;

export interface NativeChannelServiceOptions {
  readonly artifacts: LocalArtifactStore;
  readonly jobs: NativeJobStore;
  readonly lookupCurrent: (projectId: string) => Promise<CatalogCurrentState | null>;
  readonly materializationWorkspace: string;
  readonly now?: () => number;
  readonly sessions?: NativeChannelSessionManager;
}

export type NativeChannelAcceptResult =
  | { readonly status: 'accepted-untrusted'; readonly classification: 'authenticated-transport-session-report-untrusted'; readonly nativeInspectionAvailable: false; readonly nativeMutationEnabled: false; readonly nativeProofAllowed: false; readonly nativeCommandDispatches: 0 }
  | { readonly status: 'refused'; readonly reason: string; readonly nativeInspectionAvailable: false; readonly nativeMutationEnabled: false; readonly nativeProofAllowed: false; readonly nativeCommandDispatches: 0 };

/** Bounded UXP channel candidate service. All incoming host data remains a claim. */
export class NativeHostChannelService {
  readonly sessions: NativeChannelSessionManager;
  private readonly now: () => number;
  private readonly catalog: TrustedNativeCatalog;
  private readonly pendingAccepts = new Map<string, Promise<NativeChannelAcceptResult>>();
  private readonly options: NativeChannelServiceOptions;

  constructor(options: NativeChannelServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sessions = options.sessions ?? new NativeChannelSessionManager(this.now);
    this.catalog = new TrustedNativeCatalog({
      artifacts: options.artifacts,
      jobs: options.jobs,
      lookupCurrent: options.lookupCurrent,
      dispatch: async () => { throw new Error('Native host channel never dispatches a native command'); },
    });
    if (!path.isAbsolute(options.materializationWorkspace)) throw new Error('Materialization workspace must be absolute');
  }

  async issue(jobIdValue: unknown, expectedHostVersionValue: unknown, expectedUxpVersionValue: unknown): Promise<HostChannelTicket> {
    if (typeof jobIdValue !== 'string' || jobIdValue.length < 1 || jobIdValue.length > 128) throw new Error('A readiness job ID is required');
    if (typeof expectedHostVersionValue !== 'string' || typeof expectedUxpVersionValue !== 'string' ||
        !/^\d+\.\d+(?:\.\d+){0,2}$/.test(expectedHostVersionValue) || !/^\d+\.\d+(?:\.\d+){0,2}$/.test(expectedUxpVersionValue) ||
        !versionAtLeast(expectedHostVersionValue, [18, 5, 0]) || !versionAtLeast(expectedUxpVersionValue, [7, 1, 0])) {
      throw new Error('An exact supported InDesign and UXP version pair is required');
    }
    const job = await this.options.jobs.get(jobIdValue);
    if (!job || job.state !== 'succeeded' || job.mode !== 'inspect' || !job.workerSession ||
        job.workerSession.workerKind !== 'synthetic-readiness' || job.workerSession.hostContacted !== false ||
        job.workerSession.phase !== 'worker-exited' || job.workerSession.exitCode !== 0) {
      throw new Error('A successfully completed synthetic readiness job is required');
    }
    if (job.hostChannelSession) throw new Error('This readiness job already has a host channel session; use a new readiness job after reconciliation');

    const { target } = await this.resolveTarget(job);
    if (this.sessions.hasActiveForJob(job.jobId)) throw new Error('A host channel session is already active for this readiness job');
    const pluginSha256 = await this.getCandidateDigest();
    const ticket = this.sessions.issue(target, pluginSha256, expectedHostVersionValue, expectedUxpVersionValue);
    const updatedAt = ticket.issuedAt;
    try {
      await this.options.jobs.recordHostChannelLifecycle(job.jobId, {
        sessionId: ticket.sessionId,
        requestId: ticket.requestId,
        credentialDigest: hash(ticket.credential),
        nonceDigest: hash(ticket.nonce),
        targetScopeDigest: ticket.targetScopeDigest,
        activationScopeDigest: ticket.activationScopeDigest,
        expectedHostVersion: ticket.expectedHostVersion,
        expectedUxpVersion: ticket.expectedUxpVersion,
        pluginSha256: ticket.pluginSha256,
        phase: 'pairing-active',
        issuedAt: ticket.issuedAt,
        expiresAt: ticket.expiresAt,
        updatedAt,
      });
    } catch (error) {
      this.sessions.revoke(ticket.sessionId);
      throw error;
    }
    return ticket;
  }

  async revoke(jobIdValue: unknown, sessionIdValue: unknown): Promise<boolean> {
    if (typeof jobIdValue !== 'string' || typeof sessionIdValue !== 'string') return false;
    const job = await this.options.jobs.get(jobIdValue);
    const session = job?.hostChannelSession;
    if (!job || !session || session.sessionId !== sessionIdValue || session.phase !== 'pairing-active') return false;
    if (!this.sessions.revoke(sessionIdValue)) return false;
    await this.transitionSession(job.jobId, sessionIdValue, 'revoked');
    return true;
  }

  async status(jobIdValue: unknown): Promise<Record<string, unknown> | null> {
    if (typeof jobIdValue !== 'string' || jobIdValue.length < 1 || jobIdValue.length > 128) return null;
    let job = await this.options.jobs.get(jobIdValue);
    if (!job?.hostChannelSession) return null;
    const sessionId = job.hostChannelSession.sessionId;
    const pending = this.pendingAccepts.get(sessionId);
    if (pending) await pending.catch(() => undefined);
    job = await this.options.jobs.get(jobIdValue);
    const persisted = job?.hostChannelSession;
    if (!job || !persisted) return null;
    const observed = this.sessions.observeSession(sessionId);
    let desired: NonNullable<NativeJobRecord['hostChannelSession']>['phase'] | undefined;
    if (persisted.phase === 'pairing-active') {
      if (observed?.state === 'expired' || observed?.state === 'revoked') desired = observed.state;
      else if (observed?.state === 'consumed' || !observed) desired = 'reconciliation-required';
    } else if (persisted.phase === 'request-dispatched' || persisted.phase === 'unknown-outcome') {
      desired = persisted.phase === 'request-dispatched' ? 'unknown-outcome' : 'reconciliation-required';
    }
    if (desired && desired !== persisted.phase) {
      try {
        if (desired === 'unknown-outcome') await this.transitionSession(job.jobId, sessionId, desired);
        else if (desired === 'reconciliation-required' && persisted.phase === 'request-dispatched') {
          await this.transitionSession(job.jobId, sessionId, 'unknown-outcome');
          await this.transitionSession(job.jobId, sessionId, 'reconciliation-required');
        } else await this.transitionSession(job.jobId, sessionId, desired);
      } catch {
        job = await this.options.jobs.get(jobIdValue);
        const current = job?.hostChannelSession;
        if (!job || !current) return null;
        return this.statusView(current, observed?.state ?? 'unknown', true);
      }
      job = await this.options.jobs.get(jobIdValue);
    }
    const current = job?.hostChannelSession;
    if (!current) return null;
    const effectiveReconciliation = current.phase === 'pairing-active' &&
      (observed?.state === 'consumed' || observed === null);
    return this.statusView(current, observed?.state ?? 'unknown', effectiveReconciliation);
  }

  async accept(credentialValue: unknown, rawBody: Buffer): Promise<NativeChannelAcceptResult> {
    const credential = typeof credentialValue === 'string' ? credentialValue : '';
    const lookup = this.sessions.consumeCredential(credential);
    if (lookup.status !== 'active') {
      if (lookup.sessionId && (lookup.status === 'expired' || lookup.status === 'revoked' || lookup.status === 'consumed')) {
        const job = (await this.options.jobs.list()).find((candidate) => candidate.hostChannelSession?.sessionId === lookup.sessionId) ?? null;
        if (job?.hostChannelSession) await this.status(job.jobId);
      }
      return refused(lookup.status === 'consumed' ? 'session-replay' : 'session-unavailable');
    }
    const pending = this.processConsumedTicket(lookup.ticket, credential, rawBody);
    this.pendingAccepts.set(lookup.ticket.sessionId, pending);
    try { return await pending; }
    finally { this.pendingAccepts.delete(lookup.ticket.sessionId); }
  }

  private async processConsumedTicket(ticket: HostChannelTicket, credential: string, rawBody: Buffer): Promise<NativeChannelAcceptResult> {
    const job = await this.options.jobs.get(ticket.target.jobId);
    const persisted = job?.hostChannelSession;
    if (!job || !persisted || persisted.phase !== 'pairing-active' || persisted.sessionId !== ticket.sessionId ||
        persisted.requestId !== ticket.requestId || persisted.credentialDigest !== hash(credential) ||
        persisted.nonceDigest !== hash(ticket.nonce) || persisted.targetScopeDigest !== ticket.targetScopeDigest ||
        persisted.activationScopeDigest !== ticket.activationScopeDigest || persisted.expectedHostVersion !== ticket.expectedHostVersion ||
        persisted.expectedUxpVersion !== ticket.expectedUxpVersion || persisted.pluginSha256 !== ticket.pluginSha256 ||
        Date.parse(persisted.expiresAt) !== Date.parse(ticket.expiresAt)) {
      await this.tryReconcile(job?.jobId, ticket.sessionId);
      return refused('durable-session-binding-mismatch');
    }

    const dispatchedAt = new Date(this.now()).toISOString();
    let dispatched;
    try { dispatched = await this.transitionSession(job.jobId, ticket.sessionId, 'request-dispatched', undefined, dispatchedAt); }
    catch {
      await this.tryReconcile(job.jobId, ticket.sessionId);
      return refused('session-outcome-uncertain');
    }
    const active = dispatched.hostChannelSession!;
    let bodyValue: unknown;
    let responseDigest = hash(rawBody);
    let reason: string | undefined;
    try {
      if (rawBody.length < 1 || rawBody.length > MAX_CHANNEL_REPORT_BYTES) throw new Error('report-size-invalid');
      bodyValue = parseUniqueJsonObject(rawBody);
      if (!validateHostChannelReport(ticket, bodyValue)) throw new Error('report-binding-invalid');
      const parsed = HostChannelTransportReportSchema.parse(bodyValue);
      if (parsed.capturedAt > new Date(this.now()).toISOString()) throw new Error('report-capture-time-invalid');
      if (parsed.documentCount !== parsed.docs.length) throw new Error('document-count-mismatch');
      if (parsed.documentCount !== 1 || parsed.docs.length !== 1) throw new Error('document-count-not-exactly-one');
      const document = parsed.docs[0]!;
      if (document.fullName !== ticket.target.expectedPath || document.filePath !== ticket.target.expectedPath) throw new Error('exact-document-path-mismatch');
      if (document.id === null || document.saved !== true || document.modified !== false) throw new Error('document-state-not-eligible');
      if (!versionAtLeast(parsed.host.version!, [18, 5, 0]) || !versionAtLeast(parsed.host.uxpVersion!, [7, 1, 0])) throw new Error('host-version-unsupported');
      const current = await this.resolveTarget(job);
      if (current.targetScopeDigest !== ticket.targetScopeDigest) throw new Error('target-changed-after-session-issue');
      responseDigest = hash(canonicalJson(parsed));
    } catch (error) {
      reason = error instanceof Error ? error.message : 'report-invalid';
    }

    if (reason) {
      try { await this.transitionSession(job.jobId, ticket.sessionId, 'refused', responseDigest); }
      catch { await this.tryReconcile(job.jobId, ticket.sessionId); return refused('session-outcome-uncertain'); }
      return refused(reason);
    }
    try { await this.transitionSession(job.jobId, ticket.sessionId, 'response-received', responseDigest); }
    catch { await this.tryReconcile(job.jobId, ticket.sessionId); return refused('session-outcome-uncertain'); }
    return {
      status: 'accepted-untrusted',
      classification: 'authenticated-transport-session-report-untrusted',
      nativeInspectionAvailable: false,
      nativeMutationEnabled: false,
      nativeProofAllowed: false,
      nativeCommandDispatches: 0,
    };
  }

  private statusView(session: NonNullable<NativeJobRecord['hostChannelSession']>, observedPhase: string, reconciliationRequired: boolean): Record<string, unknown> {
    return {
      session: {
        sessionId: session.sessionId, requestId: session.requestId,
        phase: reconciliationRequired ? 'reconciliation-required' : session.phase,
        durablePhase: session.phase, observedPhase, reconciliationRequired,
        issuedAt: session.issuedAt, expiresAt: session.expiresAt, updatedAt: session.updatedAt,
        ...(session.responseDigest ? { responseDigest: session.responseDigest } : {}),
      },
      nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false,
    };
  }

  private async transitionSession(
    jobId: string,
    sessionId: string,
    phase: NonNullable<NativeJobRecord['hostChannelSession']>['phase'],
    responseDigest?: string,
    updatedAt = new Date(this.now()).toISOString(),
  ): Promise<NativeJobRecord> {
    const current = await this.options.jobs.get(jobId);
    const prior = current?.hostChannelSession;
    if (!current || !prior || prior.sessionId !== sessionId) throw new Error('Host channel session disappeared during transition');
    if (prior.phase === phase && (responseDigest === undefined || prior.responseDigest === responseDigest)) return current;
    const next = { ...prior, phase, updatedAt, ...(responseDigest ? { responseDigest } : {}) };
    try { return await this.options.jobs.recordHostChannelLifecycle(jobId, next); }
    catch (error) {
      const latest = await this.options.jobs.get(jobId);
      if (latest?.hostChannelSession?.sessionId === sessionId && latest.hostChannelSession.phase === phase &&
          (responseDigest === undefined || latest.hostChannelSession.responseDigest === responseDigest)) return latest;
      throw error;
    }
  }

  private async tryReconcile(jobId: string | undefined, sessionId: string): Promise<void> {
    if (!jobId) return;
    try {
      const current = await this.options.jobs.get(jobId);
      const phase = current?.hostChannelSession?.phase;
      if (phase === 'pairing-active' || phase === 'request-dispatched' || phase === 'unknown-outcome') {
        if (phase === 'request-dispatched') await this.transitionSession(jobId, sessionId, 'unknown-outcome');
        await this.transitionSession(jobId, sessionId, 'reconciliation-required');
      }
    } catch { /* status reports the durable/runtime mismatch as unresolved */ }
  }

  private async resolveTarget(job: NativeJobRecord): Promise<{ target: HostChannelTarget; targetScopeDigest: string }> {
    const resolution = await this.catalog.resolve({
      projectId: job.projectId,
      fileId: job.documentId,
      sourceArtifactId: job.sourceArtifactId,
      issuePlanId: job.issuePlanId,
      expectedIssuePlanVersion: job.issuePlanVersion,
      idempotencyKey: job.idempotencyKey,
    });
    if (resolution.requestDigest !== job.requestDigest || resolution.sourceSha256 !== job.sourceSha256) throw new Error('Readiness job no longer matches current project source and plan');
    const derivativeKey = `readiness-derivative:${hash(canonicalJson({ purpose: 'native-readiness-derivative-v1', requestDigest: job.requestDigest }))}`;
    const derivativeJob = await this.options.jobs.findIdempotent(job.projectId, derivativeKey);
    if (!derivativeJob || derivativeJob.state !== 'succeeded' || derivativeJob.resultArtifactIds?.length !== 1 ||
        derivativeJob.sourceArtifactId !== job.sourceArtifactId || derivativeJob.sourceSha256 !== job.sourceSha256 ||
        derivativeJob.issuePlanId !== job.issuePlanId || derivativeJob.issuePlanVersion !== job.issuePlanVersion) {
      throw new Error('Successful readiness derivative lineage is unavailable or ambiguous');
    }
    const derivativeId = derivativeJob.resultArtifactIds[0]!;
    const derivativeValue = await this.options.artifacts.get(derivativeId);
    if (!derivativeValue) throw new Error('Readiness derivative metadata is unavailable');
    const derivative = NativeArtifactMetadataSchema.parse(derivativeValue);
    if (derivative.kind !== 'derivative' || derivative.projectId !== job.projectId || derivative.jobId !== derivativeJob.jobId ||
        derivative.sourceArtifactId !== job.sourceArtifactId || derivative.sha256 !== job.sourceSha256 || derivative.cleanupState === 'pending') {
      throw new Error('Readiness derivative does not match the successful job lineage');
    }
    const materializations = (derivative.materializations ?? []).filter((item) => item.state === 'ready' && !item.cleanupEligible &&
      item.derivativeArtifactId === derivative.artifactId && item.jobId === derivativeJob.jobId);
    if (materializations.length !== 1) throw new Error('Exactly one ready materialization is required for host pairing');
    const materialization = materializations[0]!;
    const workspace = await realpath(this.options.materializationWorkspace);
    const expectedPath = path.join(workspace, materialization.fileName);
    await verifyMaterializedFile(expectedPath, materialization.device, materialization.inode, materialization.sizeBytes, materialization.sha256);
    const derivativeBytes = await this.options.artifacts.read(derivative.artifactId);
    if (derivativeBytes.length !== materialization.sizeBytes || hash(derivativeBytes) !== materialization.sha256) throw new Error('Derivative artifact bytes no longer match the materialized target');
    const target = HostChannelTargetSchema.parse({
      projectId: job.projectId,
      fileId: job.documentId,
      sourceArtifactId: job.sourceArtifactId,
      sourceSha256: job.sourceSha256,
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256: derivative.sha256,
      jobId: job.jobId,
      issuePlanId: job.issuePlanId,
      issuePlanVersion: job.issuePlanVersion,
      issuePlanDigest: resolution.issuePlanDigest,
      materializationId: materialization.materializationId,
      expectedPath,
    });
    return { target, targetScopeDigest: hash(canonicalJson(target)) };
  }

  private async getCandidateDigest(): Promise<string> {
    const stat = await lstat(fileURLToPath(CHANNEL_PLUGIN_PATH));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Fixed UXP candidate source is unavailable or unsafe');
    const bytes = await readFile(CHANNEL_PLUGIN_PATH);
    return hash(bytes);
  }
}

function refused(reason: string): NativeChannelAcceptResult {
  return { status: 'refused', reason, nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false, nativeCommandDispatches: 0 };
}

async function verifyMaterializedFile(filePath: string, device: number, inode: number, sizeBytes: number, expectedSha256: string): Promise<void> {
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || Number(before.dev) !== device || Number(before.ino) !== inode ||
      (before.mode & 0o077) !== 0 || (before.mode & 0o222) !== 0) throw new Error('Materialized derivative file identity is unsafe or changed');
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || Number(opened.dev) !== device || Number(opened.ino) !== inode) throw new Error('Materialized derivative changed while opening');
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  if (bytes.length !== sizeBytes || hash(bytes) !== expectedSha256) throw new Error('Materialized derivative bytes do not match the approved target');
}

function hash(value: Buffer | string): string { return createHash('sha256').update(value).digest('hex'); }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function versionAtLeast(value: string, minimum: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][A-Za-z0-9.-]+)?$/.exec(value);
  if (!match) return false;
  const actual = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index]! !== minimum[index]) return actual[index]! > minimum[index]!;
  }
  return true;
}

export { MAX_CHANNEL_REPORT_BYTES };
