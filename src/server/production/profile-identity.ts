import { createHash } from 'node:crypto';
import type { PublicationProfile, VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { computeReferenceDigestSetHash, reconcilePublicationProfileWithReferences } from '../../../packages/design-dna/src/publication-profile.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { declaredEraSources, observedEraSources } from '../design-dna-state.ts';
import type { ProjectRepository } from '../repository.ts';

type Reader = Pick<ProjectRepository, 'getProjectOverview' | 'getDesignDnaProjection' | 'getFileBuffer' | 'getIdmlReport'>;
type PlanIdentity = Pick<VersionedIssuePlan, 'projectId' | 'publicationId' | 'publicationTemplate'>;
type Overview = NonNullable<ReturnType<Reader['getProjectOverview']>>;

type ProfileRequest = { projectId: string; eraId: string; expectedVersion: number };

function assertValidProjectionState(repo: Reader, input: ProfileRequest) {
  const { projectId, eraId, expectedVersion } = input;
  const overview = repo.getProjectOverview(projectId);
  if (!overview || overview.project.projectId !== projectId) throw new Error('PROFILE_CHANGED');
  if (overview.project.isSampleData) throw new Error('PROFILE_CHANGED');
  const projection = repo.getDesignDnaProjection(projectId, eraId);
  if (!projection?.eraFound) throw new Error('PROFILE_CHANGED');
  const dna = projection.designDna;
  if (!dna?.chainVerification.valid) throw new Error('PROFILE_CHANGED');
  if (dna.activeEraId !== eraId || dna.stateVersion !== expectedVersion) throw new Error('PROFILE_CHANGED');
  return { overview, dna };
}

function verifyReferenceBytes(repo: Reader, file: Overview['files'][number]) {
  const bytes = repo.getFileBuffer(file.fileId);
  if (!bytes || bytes.length !== file.sizeBytes) throw new Error('PROFILE_REFERENCE_CHANGED');
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('PROFILE_REFERENCE_CHANGED');
  const report = repo.getIdmlReport(file.fileId);
  if (!report || report.fileId !== file.fileId) throw new Error('PROFILE_REFERENCE_CHANGED');
  if (report.sha256 !== file.sha256 || report.status !== 'parsed') throw new Error('PROFILE_REFERENCE_CHANGED');
  if (report.isSampleData) throw new Error('PROFILE_REFERENCE_CHANGED');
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

  verifyReferenceBytes(repo, file);
  return { fileId: file.fileId, sourceSha256 };
}

/** Partial measurements can support a draft, never an approved layout binding. */
export function readProfileSnapshot(repo: Reader, input: ProfileRequest, draftOnly = false) {
  const { projectId, eraId } = input;
  const { overview, dna } = assertValidProjectionState(repo, input);
  const declared = declaredEraSources(dna, eraId);
  const hashes = [...(declared ?? (draftOnly ? observedEraSources(dna, eraId) : []))].sort();
  if (hashes.length < 2 || hashes.length > 6) throw new Error('SELECT_REFERENCE_SET');
  if (new Set(hashes).size !== hashes.length) throw new Error('SELECT_REFERENCE_SET');

  const references = hashes.map((sha) => resolveVerifiedReference(repo, overview, projectId, sha));
  return { overview, dna, references, hashes };
}

/** Bind the editor's selection to publication identity, reviewed state and live source bytes. */
export function profileIdentity(repo: Reader, plan: PlanIdentity, eraId: string, version: number) {
  const { overview, dna, hashes, references } = readProfileSnapshot(repo, {
    projectId: plan.projectId, eraId, expectedVersion: version,
  });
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
  const invalid = (reason: string) => ({
    invalidated: true, reasons: [reason],
    profile: { ...profile, invalidatedByReferenceChange: true, approvalStatus: 'invalidated' as const },
  });
  if (profile.invalidatedByReferenceChange || profile.approvalStatus === 'invalidated') {
    return invalid('already-invalidated');
  }
  if (new Set(profile.sourceDigests.map(s => s.sha256)).size !== profile.sourceDigests.length ||
      computeReferenceDigestSetHash(profile.sourceDigests) !== profile.referenceDigestSetHash) {
    return invalid('reference-digests-inconsistent');
  }
  try {
    const current = readProfileSnapshot(repo, {
      projectId: plan.projectId, eraId: profile.era.eraId, expectedVersion: profile.version,
    }, true);
    if (plan.publicationId !== profile.publicationId || current.overview.project.publicationTitle !== profile.publicationName) {
      return invalid('publication-changed');
    }
    return reconcilePublicationProfileWithReferences(profile, {
      currentSourceDigests: current.hashes.map(sha256 => ({ sha256, role: 'interior' as const })),
      expectedEraId: current.dna.activeEraId,
      expectedVersion: current.dna.stateVersion,
    });
  } catch {
    return invalid('source-or-version-changed');
  }
}
