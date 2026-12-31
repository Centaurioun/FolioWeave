import { createHash } from 'node:crypto';
import type { PublicationProfile } from '../../../packages/contracts/src/r14/publication-profile.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import { reconcilePublicationProfileWithReferences } from '../../../packages/design-dna/src/publication-profile.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import type { ProjectRepository } from '../repository.ts';

type Reader = Pick<ProjectRepository, 'getProjectOverview' | 'getDesignDnaProjection' | 'getFileBuffer' | 'getIdmlReport'>;
type PlanIdentity = Pick<VersionedIssuePlan, 'projectId' | 'publicationId' | 'publicationTemplate'>;
type Overview = NonNullable<ReturnType<Reader['getProjectOverview']>>;
type DnaSummary = NonNullable<NonNullable<ReturnType<Reader['getDesignDnaProjection']>>['designDna']>;

function assertValidProjectionState(
  overview: Overview | null | undefined,
  projection: ReturnType<Reader['getDesignDnaProjection']>,
  projectId: string,
  eraId: string,
  version: number,
): { overview: Overview; dna: DnaSummary } {
  const dna = projection?.designDna;
  const overviewValid =
    Boolean(overview) &&
    overview!.project.projectId === projectId &&
    !overview!.project.isSampleData;
  const dnaValid =
    Boolean(projection?.eraFound) &&
    Boolean(dna?.chainVerification.valid) &&
    dna!.activeEraId === eraId &&
    dna!.stateVersion === version;

  if (!overviewValid || !dnaValid || !overview || !dna) {
    throw new Error('PROFILE_CHANGED');
  }
  return { overview, dna };
}

function resolveVerifiedReference(
  repo: Reader,
  overview: Overview,
  projectId: string,
  sourceSha256: string,
) {
  const file = overview.files
    .filter(
      (f) =>
        f.projectId === projectId &&
        f.kind === 'idml' &&
        !f.isSampleData &&
        f.status === 'parsed' &&
        f.sha256 === sourceSha256,
    )
    .sort((a, b) => a.fileId.localeCompare(b.fileId))[0];
  if (!file) throw new Error('REFERENCE_MISSING');

  const bytes = repo.getFileBuffer(file.fileId);
  const report = repo.getIdmlReport(file.fileId);
  const bytesValid =
    Boolean(bytes) &&
    bytes!.length === file.sizeBytes &&
    createHash('sha256').update(bytes!).digest('hex') === sourceSha256;
  const reportValid = report?.fileId === file.fileId && report.sha256 === sourceSha256;

  if (!bytesValid || !reportValid) {
    throw new Error('PROFILE_REFERENCE_CHANGED');
  }
  return { fileId: file.fileId, sourceSha256 };
}

/** Bind the editor's selection to publication identity, reviewed state and live source bytes. */
export function profileIdentity(repo: Reader, plan: PlanIdentity, eraId: string, version: number) {
  const { overview, dna } = assertValidProjectionState(
    repo.getProjectOverview(plan.projectId),
    repo.getDesignDnaProjection(plan.projectId, eraId),
    plan.projectId,
    eraId,
    version,
  );

  const selected = dna.referenceSets?.find((set) => set.eraId === eraId);
  const era = dna.eras.find((item) => item.eraId === eraId);
  const hashes = [...new Set(selected?.hashes ?? era?.contributingIssueHashes ?? [])].sort();
  if (hashes.length < 2 || hashes.length > 6) throw new Error('SELECT_REFERENCE_SET');

  const references = hashes.map((sha) => resolveVerifiedReference(repo, overview, plan.projectId, sha));
  const { publicationTitle, issnOrCode } = overview.project;
  const digest = fingerprint([
    'publication-profile-v1',
    plan.projectId,
    plan.publicationId,
    publicationTitle,
    issnOrCode ?? null,
    eraId,
    version,
    references,
    dna.archetypes,
    dna.rules,
  ]);
  return { digest, references, hashes };
}

export function requireCurrentProfile(repo: Reader, plan: PlanIdentity) {
  const template = plan.publicationTemplate;
  if (!template) return;
  const current = profileIdentity(repo, plan, template.eraId, template.designVersion);
  const hashesMatch = JSON.stringify(current.hashes) === JSON.stringify(template.referenceHashes);
  const layoutIncluded = current.references.some(
    (r) => r.fileId === template.layoutFileId && r.sourceSha256 === template.layoutSha256,
  );
  if (current.digest !== template.profileDigest || !hashesMatch || !layoutIncluded) {
    throw new Error('PROFILE_REAPPROVAL_REQUIRED');
  }
}

export function verifyPublicationProfileAlignment(
  repo: Reader,
  plan: Pick<VersionedIssuePlan, 'projectId' | 'publicationId'>,
  profile: PublicationProfile,
) {
  const overview = repo.getProjectOverview(plan.projectId);
  const projection = repo.getDesignDnaProjection(plan.projectId, profile.era.eraId);
  const dna = projection?.designDna;
  if (!overview || !projection?.eraFound || !dna?.chainVerification.valid) {
    return reconcilePublicationProfileWithReferences(profile, {
      expectedEraId: '__missing__',
      expectedVersion: -1,
    });
  }
  const refSet = dna.referenceSets?.find((s) => s.eraId === profile.era.eraId);
  const eraMeta = dna.eras.find((e) => e.eraId === profile.era.eraId);
  const activeHashes = [...new Set(refSet?.hashes ?? eraMeta?.contributingIssueHashes ?? [])].sort();
  return reconcilePublicationProfileWithReferences(profile, {
    currentSourceDigests: activeHashes.map((sha256) => ({ sha256, role: 'interior' as const })),
    expectedEraId: dna.activeEraId,
    expectedVersion: dna.stateVersion,
  });
}
