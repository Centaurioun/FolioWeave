import { createHash } from 'node:crypto';
import {
  normalizeBoundedDisplayText,
  PROJECT_NAME_MAX_LENGTH,
  PUBLICATION_TITLE_MAX_LENGTH,
} from '../../../packages/contracts/src/index.ts';
import type { ProjectRepository } from '../repository.ts';
import {
  READ_MAX_PROJECTS, ReadBindingSchema, ReadIdentitySchema, ReadRequestSchema, JobProjectionSchema, ProjectProjectionSchema,
  type JobProjection, type ReadBinding, type ReadIdentity, type ReadSnapshotSource,
} from './read-contract.ts';

/** Adapt an already running owner. This adapter never initializes or opens storage. */
export function createRepositoryReadSnapshotSource(options: {
  repository: ProjectRepository;
  binding: ReadBinding;
  readJob?: (identity: ReadIdentity, jobId: string, signal?: AbortSignal) => Promise<JobProjection | null>;
}): ReadSnapshotSource {
  const binding = ReadBindingSchema.parse(options.binding);

  return {
    async read(rawIdentity, rawRequest, signal) {
      if (signal?.aborted || !options.repository.isInitialized) return null;
      const identity = ReadIdentitySchema.parse(rawIdentity);
      const request = ReadRequestSchema.parse(rawRequest);
      if (identity.binding.workspaceId !== binding.workspaceId ||
          identity.binding.serviceId !== binding.serviceId ||
          identity.binding.runtimeVersion !== binding.runtimeVersion ||
          identity.binding.schemaVersion !== binding.schemaVersion ||
          identity.binding.authorityGeneration !== binding.authorityGeneration ||
          !identity.capabilities.includes(request.kind)) return null;

      const projects: ReturnType<typeof ProjectProjectionSchema.parse>[] = [];
      const jobs: JobProjection[] = [];
      const projectIds = request.kind === 'list_projects' ? [...new Set(identity.projectIds)].sort()
        : request.kind === 'get_project_overview' && identity.projectIds.includes(request.projectId)
          ? [request.projectId] : [];
      if (request.kind === 'get_project_overview' && !projectIds.length) return null;
      for (const projectId of projectIds) {
        if (signal?.aborted) return null;
        const summary = options.repository.getProjectMetadataSummary(projectId);
        if (!summary) continue;
        if (summary.projectId !== projectId) throw new Error('Project projection identity mismatch');
        projects.push(ProjectProjectionSchema.parse({
          ...summary,
          name: normalizeBoundedDisplayText(summary.name, PROJECT_NAME_MAX_LENGTH),
          publicationTitle: normalizeBoundedDisplayText(summary.publicationTitle, PUBLICATION_TITLE_MAX_LENGTH),
        }));
        // Preserve one overflow item so the service returns RESULT_TOO_LARGE.
        if (projects.length > READ_MAX_PROJECTS) break;
      }
      if (request.kind === 'get_job_status') {
        if (!identity.jobIds.includes(request.jobId)) return null;
        const job = options.readJob ? await options.readJob(identity, request.jobId, signal) : null;
        if (signal?.aborted) return null;
        if (job) {
          const parsed = JobProjectionSchema.parse(job);
          if (parsed.jobId !== request.jobId) throw new Error('Job projection identity mismatch');
          jobs.push(parsed);
        }
      }

      // This digest identifies only the returned projection. It does not attest an
      // atomic snapshot across the repository and a separately owned job source.
      const revision = createHash('sha256')
        .update(JSON.stringify({ binding, actorId: identity.actorId, request, projects, jobs }))
        .digest('hex');
      return { binding, actorId: identity.actorId, revision, projects, jobs };
    },
  };
}
