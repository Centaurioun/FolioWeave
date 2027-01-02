import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import {
  PublicationProfileSchema, type LayoutProvenance, type PublicationProfile,
} from '../../../packages/contracts/src/index.ts';
import { computeDesignDnaSha256 } from '../../../packages/design-dna/src/canonical.ts';
import {
  computeReferenceDigestSetHash, exportPortablePublicationProfileBundle,
} from '../../../packages/design-dna/src/publication-profile.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { buildProjectPublicationProfile, importProjectPublicationProfile } from '../design-dna-state.ts';
import type { ProjectRepository } from '../repository.ts';
import { readProfileFile, persistProfileFile, type ProfileStorage } from './profile-files.ts';
import { readProfileSnapshot } from './profile-identity.ts';

const selection = z.object({
  projectId: ProposalId,
  eraId: z.string().min(1).max(120),
  expectedVersion: z.number().int().positive(),
}).strict();
export const InspectPublicationProfile = selection.extend({
  draftSha256: ProposalHash.optional(),
  view: z.enum(['summary', 'rules', 'layouts', 'exceptions']).default('summary'),
  offset: z.number().int().min(0).max(512).default(0),
});
export const ExportPublicationProfile = selection.extend({ expectedDigest: ProposalHash });
export const ImportPublicationProfile = selection.extend({
  bundleSha256: ProposalHash,
  source: z.enum(['local', 'inbox']).default('local'),
});
type Selection = z.infer<typeof selection>;
type Reader = () => Promise<ProjectRepository>;

function portableEvidence(source: LayoutProvenance): LayoutProvenance {
  const { reviewedBy, reviewNote, ...evidence } = source;
  return {
    ...evidence,
    issueFileName: 'reference-' + source.sourceSha256 + '.idml',
    reviewLifecycleStatus: 'inferred',
  };
}

// A digest attests to bytes, never to an editor decision. Discard private
// filenames, reviewer notes and authority before crossing a workspace boundary.
function draftOnly(profile: PublicationProfile) {
  return PublicationProfileSchema.parse({
    ...profile,
    approvalStatus: 'draft',
    exceptions: profile.exceptions.map(e => ({ ...e, approvedByEditor: false })),
    layoutArchetypes: profile.layoutArchetypes.map(a => ({
      ...a,
      status: a.status === 'rejected' ? 'rejected' : 'inferred-candidate',
      provenance: portableEvidence(a.provenance),
      secondaryEvidence: a.secondaryEvidence.map(portableEvidence),
    })),
    typographyRules: profile.typographyRules.map(r => ({
      ...r,
      status: r.status === 'rejected' ? 'rejected' : 'inferred-candidate',
      provenance: portableEvidence(r.provenance),
      supportingSources: r.supportingSources?.map(({ note, ...source }) => source),
    })),
  });
}

function current(repo: ProjectRepository, input: Selection) {
  const { projectId, eraId } = input;
  const { overview, dna, references } = readProfileSnapshot(repo, input, true);
  const { publicationTitle, issnOrCode } = overview.project;
  // The plan's pub-<projectId> is issue-local. Bind the transferable identity
  // to publication metadata, then bind the local draft to the project as well.
  const publicationId = 'publication-' + fingerprint([publicationTitle, issnOrCode ?? null]);
  const profile = buildProjectPublicationProfile({
    projectId, publicationId, publicationName: publicationTitle, state: dna, eraId,
  });
  const expectedDigest = computeDesignDnaSha256({ projectId, references, profile });
  return { profile, expectedDigest };
}

function validateSources(profile: PublicationProfile, live: PublicationProfile) {
  const hashes = new Set(profile.sourceDigests.map(item => item.sha256));
  if (hashes.size !== profile.sourceDigests.length) throw new Error('PROFILE_REFERENCE_CHANGED');
  const expected = computeReferenceDigestSetHash(profile.sourceDigests);
  if (expected !== live.referenceDigestSetHash || expected !== profile.referenceDigestSetHash) {
    throw new Error('PROFILE_REFERENCE_CHANGED');
  }
  function verify(primary: string, others: string[], support: number | undefined) {
    const evidence = new Set([primary, ...others].map(h => h.toLowerCase()));
    if ([...evidence].some(hash => !hashes.has(hash)) || (support ?? 1) > evidence.size) {
      throw new Error('PROFILE_REFERENCE_CHANGED');
    }
  }
  for (const a of profile.layoutArchetypes) {
    verify(a.provenance.sourceSha256, a.secondaryEvidence.map(s => s.sourceSha256), a.supportCount);
  }
  for (const r of profile.typographyRules) {
    verify(r.provenance.sourceSha256, (r.supportingSources ?? []).map(s => s.sourceFileHash), r.supportCount);
  }
}

// Fixed-selection era IDs include the local project ID. Verify the derivation
// on both sides, keeping the imported rules in their original era for review.
function hasFixedSelection(profile: PublicationProfile) {
  const match = /^pubprof-([A-Za-z0-9_-]+)-(fwref-[a-f0-9]{24})$/.exec(profile.profileId);
  if (!match || match[2] !== profile.era.eraId) return false;
  const hashes = profile.sourceDigests.map(s => s.sha256).sort();
  return profile.era.eraId === 'fwref-' + fingerprint([match[1], hashes]).slice(0, 24);
}

function validateDraft(profile: PublicationProfile, live: PublicationProfile) {
  if (profile.invalidatedByReferenceChange || profile.approvalStatus === 'invalidated') throw new Error('PROFILE_CHANGED');
  if (profile.publicationId !== live.publicationId || profile.publicationName !== live.publicationName) {
    throw new Error('PROFILE_CHANGED');
  }
  if (profile.version !== live.version) throw new Error('PROFILE_CHANGED');
  validateSources(profile, live);
  if (profile.era.eraId === live.era.eraId) return;
  if (!hasFixedSelection(profile) || !hasFixedSelection(live)) throw new Error('PROFILE_CHANGED');
}

function summary(profile: PublicationProfile, expectedDigest: string) {
  return {
    publicationId: profile.publicationId,
    eraId: profile.era.eraId,
    stateVersion: profile.version,
    expectedDigest,
    referenceDigestSetHash: profile.referenceDigestSetHash,
    sourceDigests: profile.sourceDigests.map(({ sha256, role }) => ({ sha256, role })),
    layouts: profile.layoutArchetypes.length,
    rules: profile.typographyRules.length,
    exceptions: profile.exceptions.length,
    fixedPages: profile.fixedPages.length,
    adSlots: profile.adSlots.length,
    recurringSections: profile.recurringSections.length,
    evidence: 'approximate-structural-idml',
    approved: false, nativeLayoutVerified: false, interiorsVerified: false, applied: false,
  };
}

function reviewRows(profile: PublicationProfile, view: z.infer<typeof InspectPublicationProfile>['view']) {
  if (view === 'rules') return profile.typographyRules.map(rule => ({
    reference: fingerprint(rule.ruleId), category: rule.category, support: rule.supportCount,
    operator: rule.predicate.operator, unit: rule.predicate.unit, enforcement: rule.enforcement,
    numericValue: typeof rule.predicate.expectedValue === 'number' ? rule.predicate.expectedValue : null,
  }));
  if (view === 'layouts') return profile.layoutArchetypes.map(layout => ({
    reference: fingerprint(layout.archetypeId), role: layout.contentRole, pages: layout.pageCount,
    columns: layout.grid.columnCount, marginsPt: layout.grid.marginsPt,
    bodyPt: layout.typography.bodyPointSizePt, leadingPt: layout.typography.bodyLeadingPt,
    sourceSha256: layout.provenance.sourceSha256, slotCount: layout.slots.length,
  }));
  if (view === 'exceptions') return profile.exceptions.map(exception => ({
    reference: fingerprint(exception.exceptionId), scope: exception.scope, approved: false,
  }));
  return [];
}

function reviewPage(profile: PublicationProfile, { view, offset }: z.infer<typeof InspectPublicationProfile>) {
  const { trimWidthMm, trimHeightMm, defaultColumns } = profile.era;
  if (view === 'summary') return { view, trimWidthMm, trimHeightMm, defaultColumns };
  const rows = reviewRows(profile, view);
  const end = offset + 8;
  return { view, items: rows.slice(offset, end), total: rows.length, nextOffset: end < rows.length ? end : null };
}

function importedSummary(profile: PublicationProfile, expectedDigest: string, targetEraId: string) {
  return {
    ...summary(profile, expectedDigest),
    eraId: targetEraId, sourceEraId: profile.era.eraId,
    sourceEraDiffers: targetEraId !== profile.era.eraId,
  };
}

const draftSchema = z.object({
  projectId: ProposalId, expectedDigest: ProposalHash, bundleSha256: ProposalHash,
  profile: PublicationProfileSchema,
}).strict();

export async function inspectPublicationProfile(
  read: Reader, input: z.infer<typeof InspectPublicationProfile>, storage?: ProfileStorage,
) {
  const { profile, expectedDigest } = current(await read(), input);
  if (!input.draftSha256) return { status: 'current', ...summary(profile, expectedDigest), ...reviewPage(profile, input) };
  if (!storage) throw new Error('PROFILE_UNAVAILABLE');
  const draft = draftSchema.parse(await readProfileFile(storage, 'draft', input.draftSha256));
  if (draft.projectId !== input.projectId || draft.expectedDigest !== expectedDigest) throw new Error('PROFILE_CHANGED');
  validateDraft(draft.profile, profile);
  return {
    status: 'imported-draft', draftSha256: input.draftSha256, bundleSha256: draft.bundleSha256,
    ...importedSummary(draft.profile, expectedDigest, input.eraId),
    ...reviewPage(draft.profile, input),
  };
}

export async function exportPublicationProfile(
  read: Reader, input: z.infer<typeof ExportPublicationProfile>, storage: ProfileStorage,
) {
  if (!storage.writable) throw new Error('PROFILE_STORAGE_READ_ONLY');
  const { profile, expectedDigest } = current(await read(), input);
  if (expectedDigest !== input.expectedDigest) throw new Error('PROFILE_CHANGED');
  validateSources(profile, profile);
  const bundle = exportPortablePublicationProfileBundle(draftOnly(profile));
  const { hash, ...file } = await persistProfileFile(storage, 'profile', bundle, storage.fencePolicy);
  return {
    status: 'exported-draft', bundleSha256: hash, profileSha256: bundle.profileSha256,
    ...file, ...summary(bundle.profile, expectedDigest),
  };
}

export async function importPublicationProfile(
  read: Reader, input: z.infer<typeof ImportPublicationProfile>, storage: ProfileStorage,
) {
  if (!storage.writable) throw new Error('PROFILE_STORAGE_READ_ONLY');
  const raw = await readProfileFile(storage, 'profile', input.bundleSha256, input.source);
  const { profile: live, expectedDigest } = current(await read(), input);
  const { profile } = importProjectPublicationProfile(raw, {
    expectedPublicationId: live.publicationId, expectedSourceDigests: live.sourceDigests,
  });
  validateDraft(profile, live);
  const draft = draftSchema.parse({
    projectId: input.projectId, expectedDigest, bundleSha256: input.bundleSha256, profile: draftOnly(profile),
  });
  const { hash, ...file } = await persistProfileFile(storage, 'draft', draft, storage.fencePolicy);
  return {
    status: 'imported-draft', draftSha256: hash, bundleSha256: input.bundleSha256,
    ...file, ...importedSummary(draft.profile, expectedDigest, input.eraId),
  };
}
