import {
  McpCapabilityScope,
  READ_MAX_BYTES, READ_MAX_PROJECTS, READ_SCHEMA_VERSION, ReadBindingSchema,
  ReadIdentitySchema, ReadRequestSchema, ReadResultSchema, ProjectProjectionSchema,
  JobProjectionSchema, ReadId,
  type ReadBinding, type ReadErrorCode, type ReadQueryClient, type ReadResult,
  type ReadSnapshotSource, type TrustedReadChannel, type ReadIdentity, type ReadRequest,
} from './read-contract.ts';
import { z } from 'zod';

const SnapshotSchema = z.object({
  binding: ReadBindingSchema,
  actorId: ReadId,
  revision: z.string().min(1).max(128),
  projects: z.array(ProjectProjectionSchema),
  jobs: z.array(JobProjectionSchema),
}).strict();

function sameBinding(a: ReadBinding, b: ReadBinding): boolean {
  return a.workspaceId === b.workspaceId && a.serviceId === b.serviceId &&
    a.runtimeVersion === b.runtimeVersion && a.schemaVersion === b.schemaVersion &&
    a.authorityGeneration === b.authorityGeneration;
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function sameGrants(a: readonly string[], b: readonly string[]): boolean {
  const values = new Set(b);
  return a.length === b.length && values.size === b.length && a.every(value => values.has(value));
}

// A canceled RPC may finish before its source promise. Keep the actual work
// charged globally until that promise settles, including across reconnects.
export const READ_MAX_SOURCE_WORK = 16;
const MAX_GRANTS = 1024;
const MAX_SNAPSHOT_PROJECTS = 1024;
const MAX_SNAPSHOT_JOBS = 1024;
const SOURCE_DRAIN_MS = 2000;
const globalSourceWork = new Set<Promise<unknown>>();

export function createReadSourceWorkGroup() {
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  return {
    status() { return { pending: pending.size, closing }; },
    run<T>(read: () => Promise<T>): Promise<T> {
      if (closing || globalSourceWork.size >= READ_MAX_SOURCE_WORK) {
        return Promise.reject(new Error('Read source work unavailable'));
      }
      const work = Promise.resolve().then(() => {
        if (closing) throw new Error('Read source work unavailable');
        return read();
      });
      pending.add(work);
      globalSourceWork.add(work);
      const release = () => { pending.delete(work); globalSourceWork.delete(work); };
      void work.then(release, release);
      return work;
    },
    async close(): Promise<void> {
      closing = true;
      if (!pending.size) return;
      let timer: ReturnType<typeof setTimeout>;
      try {
        const settled = await Promise.race([
          Promise.allSettled([...pending]).then(() => true),
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), SOURCE_DRAIN_MS); }),
        ]);
        if (!settled || pending.size) throw new Error(`Read IPC shutdown has unresolved source work (${pending.size})`);
      } finally { clearTimeout(timer!); }
    },
  };
}
export type ReadSourceWorkGroup = ReturnType<typeof createReadSourceWorkGroup>;

function boundedIdentity(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<ReadIdentity>;
  return Array.isArray(v.capabilities) && v.capabilities.length <= 4 &&
    Array.isArray(v.projectIds) && v.projectIds.length <= MAX_GRANTS &&
    Array.isArray(v.jobIds) && v.jobIds.length <= MAX_GRANTS &&
    (v.scopes === undefined || (Array.isArray(v.scopes) && v.scopes.length <= McpCapabilityScope.options.length));
}

function boundedSnapshot(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as { projects?: unknown; jobs?: unknown };
  return Array.isArray(v.projects) && v.projects.length <= MAX_SNAPSHOT_PROJECTS &&
    Array.isArray(v.jobs) && v.jobs.length <= MAX_SNAPSHOT_JOBS;
}

function withAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error('Read canceled'));
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new Error('Read canceled')); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

export function createReadQueryService(options: {
  binding: ReadBinding;
  channel: TrustedReadChannel;
  source: ReadSnapshotSource;
  now?: () => Date;
  work?: ReadSourceWorkGroup;
}): ReadQueryClient & { close(): Promise<void> } {
  const binding = ReadBindingSchema.parse(options.binding);
  const now = options.now ?? (() => new Date());
  const work = options.work ?? createReadSourceWorkGroup();
  let closed = false;

  return {
    async query(request: unknown, signal?: AbortSignal): Promise<ReadResult> {
      const observedAt = now().toISOString();
      const fail = (code: ReadErrorCode): ReadResult => ({
        schemaVersion: READ_SCHEMA_VERSION, observedAt, status: 'ERROR',
        error: { code, retryable: code === 'UNAVAILABLE' },
      });

      const input = ReadRequestSchema.safeParse(request);
      if (!input.success) return fail('INVALID_INPUT');
      if (closed || signal?.aborted) return fail('UNAVAILABLE');

      let rawIdentity: unknown;
      try { rawIdentity = await options.channel.resolveIdentity(); }
      catch { return fail('UNAVAILABLE'); }
      if (rawIdentity == null) return fail('UNAUTHENTICATED');
      if (!boundedIdentity(rawIdentity)) return fail('UNAUTHENTICATED');
      const identity = ReadIdentitySchema.safeParse(rawIdentity);
      if (!identity.success) return fail('UNAUTHENTICATED');
      const actor = identity.data;
      if (!sameBinding(actor.binding, binding)) return fail('IDENTITY_MISMATCH');
      if (!unique(actor.capabilities) || !unique(actor.projectIds) || !unique(actor.jobIds) ||
          (actor.scopes !== undefined && !unique(actor.scopes))) {
        return fail('UNAUTHENTICATED');
      }
      if (!actor.capabilities.includes(input.data.kind)) return fail('FORBIDDEN');
      if (input.data.kind === 'get_project_overview' && !actor.projectIds.includes(input.data.projectId)) {
        return fail('FORBIDDEN');
      }
      if (input.data.kind === 'get_job_status' && !actor.jobIds.includes(input.data.jobId)) {
        return fail('FORBIDDEN');
      }

      let rawSnapshot: unknown;
      if (closed || signal?.aborted) return fail('UNAVAILABLE');
      try {
        rawSnapshot = await withAbort(work.run(() => {
          if (closed || signal?.aborted) throw new Error('Read canceled');
          return options.source.read(structuredClone(actor), input.data as ReadRequest, signal);
        }), signal);
      }
      catch { return fail('UNAVAILABLE'); }
      if (closed || signal?.aborted) return fail('UNAVAILABLE');
      // The source may await another authority. Recheck the live session before
      // disclosing any result, including when its scope or capabilities changed.
      let currentIdentity: unknown;
      try { currentIdentity = await options.channel.resolveIdentity(); }
      catch { return fail('UNAVAILABLE'); }
      if (closed || signal?.aborted) return fail('UNAVAILABLE');
      if (currentIdentity == null) return fail('UNAUTHENTICATED');
      if (!boundedIdentity(currentIdentity)) return fail('UNAUTHENTICATED');
      const current = ReadIdentitySchema.safeParse(currentIdentity);
      if (!current.success) return fail('UNAUTHENTICATED');
      const renewed = current.data;
      if (!sameBinding(renewed.binding, actor.binding) || renewed.actorId !== actor.actorId ||
          !sameGrants(actor.capabilities, renewed.capabilities) ||
          !sameGrants(actor.projectIds, renewed.projectIds) || !sameGrants(actor.jobIds, renewed.jobIds) ||
          !sameGrants(actor.scopes ?? [], renewed.scopes ?? [])) {
        return fail('IDENTITY_MISMATCH');
      }
      if (rawSnapshot == null) return fail('UNAVAILABLE');
      if (!boundedSnapshot(rawSnapshot)) return fail('INVALID_PROJECTION');
      const parsed = SnapshotSchema.safeParse(rawSnapshot);
      if (!parsed.success) return fail('INVALID_PROJECTION');
      const snapshot = parsed.data;
      if (!sameBinding(snapshot.binding, binding) || snapshot.actorId !== actor.actorId) {
        return fail('IDENTITY_MISMATCH');
      }
      if (!unique(snapshot.projects.map(p => p.projectId)) || !unique(snapshot.jobs.map(j => j.jobId))) {
        return fail('INVALID_PROJECTION');
      }

      const base = {
        schemaVersion: READ_SCHEMA_VERSION, observedAt, status: 'OK' as const,
        workspaceId: binding.workspaceId, revision: snapshot.revision,
      };
      let result: ReadResult;
      switch (input.data.kind) {
        case 'system_status':
          result = { ...base, kind: 'system_status', data: { readOnly: true } };
          break;
        case 'list_projects': {
          const grants = new Set(actor.projectIds);
          const allowed = snapshot.projects.filter(p => grants.has(p.projectId));
          if (allowed.length > READ_MAX_PROJECTS) return fail('RESULT_TOO_LARGE');
          result = { ...base, kind: 'list_projects', data: allowed };
          break;
        }
        case 'get_project_overview': {
          const projectId = input.data.projectId;
          const project = snapshot.projects.find(p => p.projectId === projectId);
          if (!project) return fail('NOT_FOUND');
          result = { ...base, kind: 'get_project_overview', data: project };
          break;
        }
        case 'get_job_status': {
          const jobId = input.data.jobId;
          const job = snapshot.jobs.find(j => j.jobId === jobId);
          if (!job) return fail('UNAVAILABLE');
          if (job.ownerActorId !== actor.actorId || !actor.projectIds.includes(job.projectId)) {
            return fail('FORBIDDEN');
          }
          result = { ...base, kind: 'get_job_status', data: { jobId: job.jobId, state: job.state } };
          break;
        }
      }
      const validated = ReadResultSchema.safeParse(result);
      if (!validated.success) return fail('INVALID_PROJECTION');
      if (Buffer.byteLength(JSON.stringify(validated.data), 'utf8') > READ_MAX_BYTES) {
        return fail('RESULT_TOO_LARGE');
      }
      return validated.data;
    },
    async close() {
      closed = true;
      if (!options.work) await work.close();
    },
  };
}
