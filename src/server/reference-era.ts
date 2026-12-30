import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { ReferenceEraDraft } from '../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

type ReferenceEraInput = z.infer<typeof ReferenceEraDraft>;
type ReferenceEntry = ReferenceEraInput['references'][number];

function hasMatchingEraVersion(
  current: ReturnType<ProjectRepository['getDesignDnaProjection']>,
  expectedStateVersion: number,
): boolean {
  if (!current) return false;
  const dna = current.designDna;
  if ((dna?.stateVersion ?? 0) !== expectedStateVersion) return false;
  return dna?.chainVerification.valid !== false;
}

function assertValidEraSelection(repo: ProjectRepository, input: ReferenceEraInput): void {
  const { projectId, references, expectedStateVersion } = input;
  const current = repo.getDesignDnaProjection(projectId);
  if (!hasMatchingEraVersion(current, expectedStateVersion)) {
    throw new Error('REFERENCE_SELECTION_CHANGED');
  }
  if (repo.getProject(projectId)?.isSampleData !== false) {
    throw new Error('REFERENCE_SELECTION_CHANGED');
  }
  if (new Set(references.map((r) => r.sourceSha256)).size !== references.length) {
    throw new Error('REFERENCE_SELECTION_CHANGED');
  }
}

function isValidReferenceFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
  sourceSha256: string,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file || file.projectId !== projectId) return false;
  if (file.kind !== 'idml' || file.status !== 'parsed') return false;
  if (file.isSampleData) return false;
  return file.sha256 === sourceSha256;
}

function isValidReferenceReport(
  report: ReturnType<ProjectRepository['getIdmlReport']>,
  ref: ReferenceEntry,
): boolean {
  if (!report || report.fileId !== ref.fileId) return false;
  if (report.status !== 'parsed' || report.isSampleData) return false;
  if (!report.counts.pages) return false;
  return report.sha256 === ref.sourceSha256;
}

function matchesReferenceBytes(
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
  bytes: ReturnType<ProjectRepository['getFileBuffer']>,
  sourceSha256: string,
): boolean {
  if (!bytes || file.sizeBytes !== bytes.length) return false;
  return createHash('sha256').update(bytes).digest('hex') === sourceSha256;
}

function loadVerifiedReferenceTitle(
  repo: ProjectRepository,
  projectId: string,
  ref: ReferenceEntry,
): string {
  const file = repo.getFile(ref.fileId);
  const report = repo.getIdmlReport(ref.fileId);
  const bytes = repo.getFileBuffer(ref.fileId);
  if (!isValidReferenceFile(file, projectId, ref.sourceSha256)) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
  if (!isValidReferenceReport(report, ref)) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
  if (!matchesReferenceBytes(file, bytes, ref.sourceSha256)) {
    throw new Error('REFERENCE_SOURCE_CHANGED');
  }
  return file.sanitizedName.slice(0, 160);
}

export function prepareReferenceEra(repo: ProjectRepository, input: ReferenceEraInput) {
  const { projectId, label, references, expectedStateVersion } = input;
  assertValidEraSelection(repo, input);
  const titles = references.map((ref) => loadVerifiedReferenceTitle(repo, projectId, ref));
  const eraId = 'fwref-' + fingerprint([projectId, references.map((r) => r.sourceSha256).sort()]).slice(0, 24);
  if (repo.getDesignDnaProjection(projectId, eraId)?.eraFound) throw new Error('REFERENCE_ERA_EXISTS');
  return { eraId, titles, digest: fingerprint([eraId, expectedStateVersion, label, references, titles]) };
}
