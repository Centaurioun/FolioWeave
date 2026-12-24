import { createHash } from 'node:crypto';
import type { ProjectRepository } from '../repository.ts';
import {
  ReadBindingSchema, ReadIdentitySchema, JobProjectionSchema, ProjectProjectionSchema,
  type JobProjection, type ReadBinding, type ReadIdentity, type ReadSnapshotSource,
} from './read-contract.ts';

/** Adapt an already running owner. This adapter never initializes or opens storage. */
export function createRepositoryReadSnapshotSource(options: {
  repository: ProjectRepository;
  binding: ReadBinding;
  readJobs?: (identity: ReadIdentity) => Promise<readonly JobProjection[] | null>;
}): ReadSnapshotSource {
  const binding = ReadBindingSchema.parse(options.binding);

  return {
    async read(rawIdentity) {
      if (!options.repository.isInitialized) return null;
      const identity = ReadIdentitySchema.parse(rawIdentity);
      if (identity.binding.workspaceId !== binding.workspaceId ||
          identity.binding.serviceId !== binding.serviceId ||
          identity.binding.runtimeVersion !== binding.runtimeVersion ||
          identity.binding.schemaVersion !== binding.schemaVersion ||
          identity.binding.authorityGeneration !== binding.authorityGeneration) return null;

      const projects = [...new Set(identity.projectIds)].sort().flatMap(projectId => {
        const snapshot = options.repository.getWorkspaceSnapshot(projectId);
        if (!snapshot) return [];
        const project = snapshot.project;
        if (project.projectId !== projectId) throw new Error('Project projection identity mismatch');
        return [ProjectProjectionSchema.parse({
          projectId: project.projectId, name: project.name,
          publicationTitle: project.publicationTitle, createdAt: project.createdAt,
          isSampleData: project.isSampleData, fileCount: snapshot.files.length,
          issuePlanCount: snapshot.issuePlans.length,
        })];
      });

      const suppliedJobs = options.readJobs && identity.jobIds.length
        ? await options.readJobs(identity) : [];
      if (suppliedJobs === null) return null;
      const jobs = suppliedJobs.map(job => JobProjectionSchema.parse(job))
        .sort((a, b) => a.jobId.localeCompare(b.jobId));

      // The revision identifies the exact scoped projection, including its authority binding.
      const revision = createHash('sha256')
        .update(JSON.stringify({ binding, actorId: identity.actorId, projects, jobs }))
        .digest('hex');
      return { binding, actorId: identity.actorId, revision, projects, jobs };
    },
  };
}
