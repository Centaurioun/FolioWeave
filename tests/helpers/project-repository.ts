import { after } from 'node:test';
import path from 'node:path';
import { ProjectRepository } from '../../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  type ProjectWriterLease,
} from '../../src/server/writer-authority.ts';

type RepositoryFault = ConstructorParameters<typeof ProjectRepository>[1];
type RepositoryLimits = ConstructorParameters<typeof ProjectRepository>[2];

const leases = new Map<ProjectRepository, ProjectWriterLease>();
after(async () => {
  const active = [...leases.values()];
  leases.clear();
  await Promise.all(active.map((lease) => lease.release()));
});

/**
 * Create a writable repository for tests with the same explicit lease and exact
 * <appDataRoot>/projects-v1 binding required by production server startup.
 * The per-file after hook releases every lease; negative-control tests should
 * continue to construct unleased ProjectRepository instances directly.
 */
export async function createLeasedTestProjectRepository(
  appDataRoot: string,
  options: { fault?: RepositoryFault; limits?: RepositoryLimits } = {},
): Promise<ProjectRepository> {
  const root = path.resolve(appDataRoot);
  const lease = await acquireProjectWriterLease(root, {
    createRoot: true,
    adjustRootPermissions: false,
  });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'), options.fault, options.limits);
  try {
    bindProjectRepository(lease, repository);
  } catch (error) {
    await lease.release();
    throw error;
  }
  leases.set(repository, lease);
  return repository;
}

/** Release a test repository before a simulated process restart. */
export async function releaseLeasedTestProjectRepository(repository: ProjectRepository): Promise<void> {
  const lease = leases.get(repository);
  if (!lease) throw new Error('TEST_PROJECT_REPOSITORY_LEASE_NOT_FOUND');
  leases.delete(repository);
  await lease.release();
}
