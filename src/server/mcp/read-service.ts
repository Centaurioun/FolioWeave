import {
  READ_MAX_BYTES, READ_MAX_PROJECTS, READ_SCHEMA_VERSION, ReadBindingSchema,
  ReadIdentitySchema, ReadRequestSchema, ReadResultSchema, ProjectProjectionSchema,
  JobProjectionSchema, ReadId,
  type ReadBinding, type ReadErrorCode, type ReadQueryClient, type ReadResult,
  type ReadSnapshotSource, type TrustedReadChannel,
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
  return a.length === b.length && unique(b) && a.every(value => b.includes(value));
}

export function createReadQueryService(options: {
  binding: ReadBinding;
  channel: TrustedReadChannel;
  source: ReadSnapshotSource;
  now?: () => Date;
}): ReadQueryClient {
  const binding = ReadBindingSchema.parse(options.binding);
  const now = options.now ?? (() => new Date());

  return {
    async query(request: unknown, signal?: AbortSignal): Promise<ReadResult> {
      const observedAt = now().toISOString();
      const fail = (code: ReadErrorCode): ReadResult => ({
        schemaVersion: READ_SCHEMA_VERSION, observedAt, status: 'ERROR',
        error: { code, retryable: code === 'UNAVAILABLE' },
      });

      const input = ReadRequestSchema.safeParse(request);
      if (!input.success) return fail('INVALID_INPUT');
      if (signal?.aborted) return fail('UNAVAILABLE');

      let rawIdentity: unknown;
      try { rawIdentity = await options.channel.resolveIdentity(); }
      catch { return fail('UNAVAILABLE'); }
      if (rawIdentity == null) return fail('UNAUTHENTICATED');
      const identity = ReadIdentitySchema.safeParse(rawIdentity);
      if (!identity.success) return fail('UNAUTHENTICATED');
      const actor = identity.data;
      if (!sameBinding(actor.binding, binding)) return fail('IDENTITY_MISMATCH');
      if (!unique(actor.capabilities) || !unique(actor.projectIds) || !unique(actor.jobIds)) {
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
      if (signal?.aborted) return fail('UNAVAILABLE');
      try { rawSnapshot = await options.source.read(structuredClone(actor), input.data, signal); }
      catch { return fail('UNAVAILABLE'); }
      if (signal?.aborted) return fail('UNAVAILABLE');
      // The source may await another authority. Recheck the live session before
      // disclosing any result, including when its scope or capabilities changed.
      let currentIdentity: unknown;
      try { currentIdentity = await options.channel.resolveIdentity(); }
      catch { return fail('UNAVAILABLE'); }
      if (signal?.aborted) return fail('UNAVAILABLE');
      if (currentIdentity == null) return fail('UNAUTHENTICATED');
      const current = ReadIdentitySchema.safeParse(currentIdentity);
      if (!current.success) return fail('UNAUTHENTICATED');
      const renewed = current.data;
      if (!sameBinding(renewed.binding, actor.binding) || renewed.actorId !== actor.actorId ||
          !sameGrants(actor.capabilities, renewed.capabilities) ||
          !sameGrants(actor.projectIds, renewed.projectIds) || !sameGrants(actor.jobIds, renewed.jobIds)) {
        return fail('IDENTITY_MISMATCH');
      }
      if (rawSnapshot == null) return fail('UNAVAILABLE');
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
          const allowed = snapshot.projects.filter(p => actor.projectIds.includes(p.projectId));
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
  };
}
