import { createHash } from 'node:crypto';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import type { ProjectRepository } from '../repository.ts';

type Reader = Pick<ProjectRepository, 'getProjectOverview' | 'getDesignDnaProjection' | 'getFileBuffer' | 'getIdmlReport'>;
type PlanIdentity = Pick<VersionedIssuePlan, 'projectId' | 'publicationId' | 'publicationTemplate'>;

/** Bind the editor's selection to publication identity, reviewed state and live source bytes. */
export function profileIdentity(repo: Reader, plan: PlanIdentity, eraId: string, version: number) {
  const overview = repo.getProjectOverview(plan.projectId);
  const projection = repo.getDesignDnaProjection(plan.projectId, eraId);
  const dna = projection?.designDna;
  if (!overview || overview.project.projectId !== plan.projectId || overview.project.isSampleData ||
      !projection?.eraFound || !dna?.chainVerification.valid || dna.activeEraId !== eraId ||
      dna.stateVersion !== version) throw new Error('PROFILE_CHANGED');
  const selected = dna.referenceSets?.find(set => set.eraId === eraId);
  const era = dna.eras.find(item => item.eraId === eraId);
  const hashes = [...new Set(selected?.hashes ?? era?.contributingIssueHashes ?? [])].sort();
  if (hashes.length < 2 || hashes.length > 6) throw new Error('SELECT_REFERENCE_SET');
  const references = hashes.map(sourceSha256 => {
    const file = overview.files.filter(f => f.projectId === plan.projectId && f.kind === 'idml' &&
      !f.isSampleData && f.status === 'parsed' && f.sha256 === sourceSha256)
      .sort((a,b) => a.fileId.localeCompare(b.fileId))[0];
    if (!file) throw new Error('REFERENCE_MISSING');
    const bytes = repo.getFileBuffer(file.fileId);
    const report = repo.getIdmlReport(file.fileId);
    if (!bytes || bytes.length !== file.sizeBytes || report?.fileId !== file.fileId ||
        report.sha256 !== sourceSha256 || createHash('sha256').update(bytes).digest('hex') !== sourceSha256) {
      throw new Error('PROFILE_REFERENCE_CHANGED');
    }
    return { fileId: file.fileId, sourceSha256 };
  });
  const { publicationTitle, issnOrCode } = overview.project;
  const digest = fingerprint(['publication-profile-v1', plan.projectId, plan.publicationId,
    publicationTitle, issnOrCode ?? null, eraId, version, references, dna.archetypes, dna.rules]);
  return { digest, references, hashes };
}

export function requireCurrentProfile(repo: Reader, plan: PlanIdentity) {
  const template = plan.publicationTemplate;
  if (!template) return;
  const current = profileIdentity(repo, plan, template.eraId, template.designVersion);
  if (current.digest !== template.profileDigest ||
      JSON.stringify(current.hashes) !== JSON.stringify(template.referenceHashes) ||
      !current.references.some(r => r.fileId === template.layoutFileId && r.sourceSha256 === template.layoutSha256)) {
    throw new Error('PROFILE_REAPPROVAL_REQUIRED');
  }
}
