import {
  IssueSectionConstraintSchema,
  SectionTransitionOperationSchema,
  VersionedIssuePlanSchema,
  type IssueSectionConstraint,
  type SectionTransitionOperation,
  type VersionedIssuePlan,
  type StructuredArticle,
  type LayoutArchetype,
  type PlannedSectionSummary,
} from '../../contracts/src/index.ts';
import { validateIssuePlanProposal } from './index.ts';
import { planWholeIssue } from './whole-issue-planner.ts';

export interface SectionTransitionRequest {
  planId: string;
  expectedVersion: number;
  expectedDigest: string;
  operation: SectionTransitionOperation;
}

export function canonicalTransitionDigest(value: unknown): string {
  const sort = (input: any): any => Array.isArray(input) ? input.map(sort) : input && typeof input === 'object'
    ? Object.fromEntries(Object.keys(input).filter((key) => key !== 'sectionTransitionHistory').sort().map((key) => [key, sort(input[key])])) : input;
  return sha256(JSON.stringify(sort(value)));
}

// Synchronous SHA-256 keeps the same canonical digest usable by the browser UI and server.
function sha256(text: string): string {
  const constants = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const bytes = [...new TextEncoder().encode(text)]; const bitLength = bytes.length * 8; bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x100000000); const low = bitLength >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((high >>> shift) & 255);
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((low >>> shift) & 255);
  const hash = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words = new Array<number>(64);
    for (let index = 0; index < 16; index++) { const at = offset + index * 4; words[index] = ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0; }
    for (let index = 16; index < 64; index++) { const x = words[index - 15]!; const y = words[index - 2]!; const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3); const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10); words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) >>> 0; }
    let [a,b,c,d,e,f,g,h] = hash;
    for (let index = 0; index < 64; index++) { const s1 = rotate(e!, 6) ^ rotate(e!, 11) ^ rotate(e!, 25); const choose = (e! & f!) ^ (~e! & g!); const t1 = (h! + s1 + choose + constants[index]! + words[index]!) >>> 0; const s0 = rotate(a!, 2) ^ rotate(a!, 13) ^ rotate(a!, 22); const majority = (a! & b!) ^ (a! & c!) ^ (b! & c!); const t2 = (s0 + majority) >>> 0; h=g; g=f; f=e; e=(d!+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0; }
    const round = [a,b,c,d,e,f,g,h]; for (let index = 0; index < 8; index++) hash[index] = (hash[index]! + round[index]!) >>> 0;
  }
  return hash.map((part) => part.toString(16).padStart(8, '0')).join('');
}

function members(plan: VersionedIssuePlan, id: string): string[] { return plan.articles.filter((a) => a.sectionId === id).map((a) => a.articleId).sort(); }
function requireSection(sections: IssueSectionConstraint[], id: string): IssueSectionConstraint {
  const section = sections.find((entry) => entry.sectionId === id);
  if (!section) throw new Error(`UNKNOWN_SECTION_ID:${id}`);
  return section;
}
function ensureUnlocked(section: IssueSectionConstraint, unlockIds: string[]): void {
  if (section.locked && !unlockIds.includes(section.sectionId)) throw new Error(`LOCKED_SECTION_TRANSITION_REQUIRES_EXPLICIT_UNLOCK:${section.sectionId}`);
}
function applyExplicitUnlock(sections: IssueSectionConstraint[], unlockIds: string[], relevantIds: string[]): void {
  if (unlockIds.some((id) => !relevantIds.includes(id))) throw new Error('UNRELATED_SECTION_UNLOCK_REJECTED');
  for (const id of unlockIds) {
    const section = requireSection(sections, id);
    if (section.locked) sections[sections.findIndex((entry) => entry.sectionId === id)] = { ...section, locked: false };
  }
}

export function deriveSectionTransition(
  plan: VersionedIssuePlan,
  rawOperation: SectionTransitionOperation,
  context: Parameters<typeof validateIssuePlanProposal>[1] & { articles?: readonly StructuredArticle[]; fallbackArchetypes?: readonly LayoutArchetype[] },
): { plan: VersionedIssuePlan; warnings: string[]; affectedArticleIds: string[]; survivingSectionIds: string[]; createdSectionIds: string[]; retiredSectionIds: string[]; scheduleSummary: PlannedSectionSummary[] } {
  const operation = SectionTransitionOperationSchema.parse(rawOperation);
  const sections = (plan.sectionConstraints ?? []).map((section) => ({ ...section }));
  if (!sections.length || plan.articles.some((article) => !article.sectionId)) throw new Error('LEGACY_SECTION_IDENTITIES_REQUIRE_EXPLICIT_INITIALIZATION');
  const retired = new Set((plan.sectionTransitionHistory ?? []).flatMap((entry) => entry.retiredSectionIds));
  const usedIds = new Set(sections.map((section) => section.sectionId));
  const articles = plan.articles.map((article) => ({ ...article }));
  const affected = new Set<string>(); const created: string[] = []; const retiredIds: string[] = [];
  const replaceSection = (id: string, constraint: IssueSectionConstraint) => { const parsed = IssueSectionConstraintSchema.parse(constraint); if (parsed.sectionId !== id) throw new Error('SECTION_CONSTRAINT_ID_MISMATCH'); sections[sections.findIndex((entry) => entry.sectionId === id)] = parsed; };

  switch (operation.type) {
    case 'move-article': {
      if (operation.sourceSectionId === operation.destinationSectionId) throw new Error('SECTION_MOVE_DESTINATION_EQUALS_SOURCE');
      const source = requireSection(sections, operation.sourceSectionId); const destination = requireSection(sections, operation.destinationSectionId);
      ensureUnlocked(source, operation.unlockSectionIds); ensureUnlocked(destination, operation.unlockSectionIds);
      applyExplicitUnlock(sections, operation.unlockSectionIds, [source.sectionId, destination.sectionId]);
      const article = articles.find((entry) => entry.articleId === operation.articleId);
      if (!article || article.sectionId !== source.sectionId) throw new Error('ARTICLE_SOURCE_MEMBERSHIP_MISMATCH');
      article.sectionId = destination.sectionId; article.sectionLabel = destination.sectionLabel; affected.add(article.articleId);
      if (!articles.some((entry) => entry.sectionId === source.sectionId)) {
        if (!operation.retireEmptySource) throw new Error('EMPTY_SOURCE_SECTION_REQUIRES_EXPLICIT_RETIREMENT');
        sections.splice(sections.findIndex((entry) => entry.sectionId === source.sectionId), 1); retiredIds.push(source.sectionId);
      }
      break;
    }
    case 'split-section': {
      const source = requireSection(sections, operation.sourceSectionId); ensureUnlocked(source, operation.unlockSectionIds);
      if (operation.survivingConstraint.sectionId !== source.sectionId || operation.newSection.sectionId === source.sectionId) throw new Error('INVALID_SPLIT_SECTION_IDENTITIES');
      if (usedIds.has(operation.newSection.sectionId) || retired.has(operation.newSection.sectionId)) throw new Error('SECTION_ID_ALREADY_USED');
      const current = members(plan, source.sectionId); const survivor = [...operation.survivingArticleIds].sort(); const added = [...operation.newArticleIds].sort();
      if (new Set([...survivor, ...added]).size !== current.length || [...survivor, ...added].sort().some((id, i) => id !== current[i])) throw new Error('SPLIT_ALLOCATION_MUST_PARTITION_ALL_MEMBERS');
      for (const article of articles.filter((entry) => added.includes(entry.articleId))) { article.sectionId = operation.newSection.sectionId; article.sectionLabel = operation.newSection.sectionLabel; affected.add(article.articleId); }
      const survivingConstraint = operation.unlockSectionIds.includes(source.sectionId) ? { ...operation.survivingConstraint, locked: false } : operation.survivingConstraint;
      applyExplicitUnlock(sections, operation.unlockSectionIds, [source.sectionId]);
      replaceSection(source.sectionId, survivingConstraint); sections.push(IssueSectionConstraintSchema.parse(operation.newSection));
      created.push(operation.newSection.sectionId); current.forEach((id) => affected.add(id));
      break;
    }
    case 'merge-sections': {
      const ids = [...new Set(operation.sectionIds)]; if (ids.length !== operation.sectionIds.length || !ids.includes(operation.survivingSectionId) || operation.resultConstraint.sectionId !== operation.survivingSectionId) throw new Error('INVALID_MERGE_SURVIVOR');
      const resolved = ids.map((id) => requireSection(sections, id)); resolved.forEach((section) => ensureUnlocked(section, operation.unlockSectionIds));
      applyExplicitUnlock(sections, operation.unlockSectionIds, ids);
      for (const article of articles.filter((entry) => ids.includes(entry.sectionId!))) { article.sectionId = operation.survivingSectionId; article.sectionLabel = operation.resultConstraint.sectionLabel; affected.add(article.articleId); }
      for (const id of ids.filter((id) => id !== operation.survivingSectionId)) { sections.splice(sections.findIndex((entry) => entry.sectionId === id), 1); retiredIds.push(id); }
      replaceSection(operation.survivingSectionId, operation.unlockSectionIds.includes(operation.survivingSectionId) ? { ...operation.resultConstraint, locked: false } : operation.resultConstraint);
      break;
    }
    case 'retire-section': {
      const section = requireSection(sections, operation.sectionId); ensureUnlocked(section, operation.unlockSectionIds);
      const destinationIds = [...new Set(operation.reassignments.map((entry) => entry.destinationSectionId))];
      destinationIds.forEach((id) => ensureUnlocked(requireSection(sections, id), operation.unlockSectionIds));
      applyExplicitUnlock(sections, operation.unlockSectionIds, [section.sectionId, ...destinationIds]);
      const sourceMembers = members(plan, section.sectionId).sort(); const assignments = operation.reassignments.map((entry) => entry.articleId).sort();
      if (sourceMembers.length !== assignments.length || sourceMembers.some((id, index) => id !== assignments[index])) throw new Error('RETIREMENT_REQUIRES_EXPLICIT_REASSIGNMENT_FOR_EACH_MEMBER');
      for (const assignment of operation.reassignments) { const destination = requireSection(sections, assignment.destinationSectionId); if (destination.sectionId === section.sectionId) throw new Error('RETIREMENT_DESTINATION_EQUALS_SOURCE'); const article = articles.find((entry) => entry.articleId === assignment.articleId)!; article.sectionId = destination.sectionId; article.sectionLabel = destination.sectionLabel; affected.add(article.articleId); }
      sections.splice(sections.findIndex((entry) => entry.sectionId === section.sectionId), 1); retiredIds.push(section.sectionId);
      break;
    }
  }
  const candidate = VersionedIssuePlanSchema.parse({ ...plan, articles: articles.map((item, index) => ({ ...item, position: index + 1 })), sectionConstraints: sections, version: plan.version + 1, updatedAt: new Date().toISOString(), status: 'proposed', nativeLayoutVerified: false });
  const { warnings } = validateIssuePlanProposal(candidate, context);
  if (!context.articles || candidate.articles.some((item) => !context.articles!.some((article) => article.articleId === item.articleId))) throw new Error('TRANSITION_SCHEDULE_REQUIRES_TRUSTED_PROJECT_ARTICLES');
  const schedule = planWholeIssue({
    planId: candidate.planId, projectId: candidate.projectId, publicationId: candidate.publicationId,
    issueTitle: candidate.issueTitle, issueNumber: candidate.issueNumber, targetPageBudget: candidate.targetPageBudget,
    articles: candidate.articles.map((item) => context.articles!.find((article) => article.articleId === item.articleId)!),
    version: candidate.version, updatedAt: candidate.updatedAt, isSampleData: candidate.isSampleData,
    fallbackArchetypes: context.fallbackArchetypes ?? [], sectionConstraints: candidate.sectionConstraints!,
    sectionIdByArticleId: new Map(candidate.articles.map((item) => [item.articleId, item.sectionId!])),
    knownArticleIds: context.knownArticleIds, knownArchetypeIds: context.knownArchetypeIds, inspectedIdmlByFileId: context.inspectedIdmlByFileId,
  });
  if (!schedule.budgetReport.valid) throw new Error(`SECTION_TRANSITION_SCHEDULE_INFEASIBLE:${schedule.budgetReport.diagnostics.filter((entry) => entry.severity === 'error').map((entry) => entry.code).join(',')}`);
  return { plan: candidate, warnings, affectedArticleIds: [...affected].sort(), survivingSectionIds: sections.map((section) => section.sectionId).sort(), createdSectionIds: created.sort(), retiredSectionIds: retiredIds.sort(), scheduleSummary: schedule.sections };
}
