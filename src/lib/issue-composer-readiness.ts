import {
  type CompiledManuscriptCompositionContract,
  type CompositionEmphasisStyleMappings,
  ContentSegment,
  digestIssueCompositionProposal,
  IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisOverrideState,
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  extractArticleEmphasisRequirements,
  getBlockDirectEmphasisKey,
  type IssueEmphasisPaletteState,
  resolveArticleEmphasisState,
  type ResolvedArticleEmphasisState,
} from '../components/composerEmphasisPalette.ts';
import {
  type ArticleReadinessItem,
  blockIsBlocked,
  type ComposerMapping,
  getSortedArticleBlocks,
  isBlockMapped,
  isRoleAmbiguityCoveredByEmphasisMappings,
  makeMappingKey,
  resolveBlockEffectiveCharacterStyleId,
  type RoleStyleSummary,
} from './issue-composer.ts';

export interface ComputeArticleReadinessOptions {
  compiledContractsByArticleId?: ReadonlyMap<
    string,
    CompiledManuscriptCompositionContract | null | undefined
  >;
  emphasisMappingsByArticleId?: Record<string, ArticleEmphasisStyleMappingState | undefined>;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId?: Record<string, ArticleEmphasisOverrideState | undefined>;
}

interface RoleTracker {
  paragraphStyleId: string | null;
  characterStyleId: string | null;
  blockCount: number;
  characterStyleBlockCount: number;
  distinctEmphasisKeys: BlockDirectEmphasisKey[];
  consistent: boolean;
}

interface ArticleBlockStats {
  mappingByBlockId: Map<string, ComposerMapping>;
  storyIds: Set<string>;
  roleTracker: Map<string, RoleTracker>;
  blockedCount: number;
  roleStylesConsistent: boolean;
}

function getOrCreateRoleTracker(roleTracker: Map<string, RoleTracker>, role: string): RoleTracker {
  const existing = roleTracker.get(role);
  if (existing) return existing;
  const created: RoleTracker = {
    paragraphStyleId: null,
    characterStyleId: null,
    blockCount: 0,
    characterStyleBlockCount: 0,
    distinctEmphasisKeys: [],
    consistent: true,
  };
  roleTracker.set(role, created);
  return created;
}

function recordParagraphStyle(tracker: RoleTracker, styleId: string | null | undefined): boolean {
  if (!styleId) return true;
  if (tracker.paragraphStyleId === null) {
    tracker.paragraphStyleId = styleId;
    return true;
  }
  if (tracker.paragraphStyleId === styleId) return true;
  tracker.consistent = false;
  return false;
}

function recordCharacterStyle(
  tracker: RoleTracker,
  block: ContentSegment,
  mapping: ComposerMapping | undefined
): boolean {
  const emphasisKey = getBlockDirectEmphasisKey(block);
  if (emphasisKey === null) return true;
  tracker.characterStyleBlockCount += 1;
  if (!tracker.distinctEmphasisKeys.includes(emphasisKey)) {
    tracker.distinctEmphasisKeys.push(emphasisKey);
  }
  const effectiveCharStyleId = mapping?.characterStyleId ?? null;
  if (!effectiveCharStyleId) return true;
  if (tracker.characterStyleId === null) {
    tracker.characterStyleId = effectiveCharStyleId;
    return true;
  }
  if (tracker.characterStyleId === effectiveCharStyleId) return true;
  tracker.consistent = false;
  return false;
}

function collectArticleBlockStats(
  article: StructuredArticle,
  blocks: ContentSegment[],
  mappingsByArticleAndBlock: Map<string, ComposerMapping>
): ArticleBlockStats {
  const mappingByBlockId = new Map<string, ComposerMapping>();
  const storyIds = new Set<string>();
  const roleTracker = new Map<string, RoleTracker>();
  let blockedCount = 0;
  let roleStylesConsistent = true;

  for (const block of blocks) {
    const mapping = mappingsByArticleAndBlock.get(
      makeMappingKey(article.articleId, block.sourceBlockId)
    );
    if (mapping) {
      mappingByBlockId.set(block.sourceBlockId, mapping);
      if (mapping.storyId) storyIds.add(mapping.storyId);
    }
    if (blockIsBlocked(block)) blockedCount += 1;

    const tracker = getOrCreateRoleTracker(roleTracker, block.role);
    tracker.blockCount += 1;
    if (!recordParagraphStyle(tracker, mapping?.styleId)) roleStylesConsistent = false;
    if (!recordCharacterStyle(tracker, block, mapping)) roleStylesConsistent = false;
  }

  return { mappingByBlockId, storyIds, roleTracker, blockedCount, roleStylesConsistent };
}

function buildRoleSummaries(roleTracker: Map<string, RoleTracker>): RoleStyleSummary[] {
  const summaries: RoleStyleSummary[] = [];
  for (const [role, tracker] of roleTracker.entries()) {
    const hasSomeCharBlocks = tracker.characterStyleBlockCount > 0;
    const hasMixedCharBlocks =
      hasSomeCharBlocks && tracker.characterStyleBlockCount < tracker.blockCount;
    summaries.push({
      role,
      paragraphStyleId: tracker.paragraphStyleId,
      characterStyleId: tracker.characterStyleId,
      blockCount: tracker.blockCount,
      characterStyleBlockCount: tracker.characterStyleBlockCount,
      mixedCharacterStyleBlocks: hasMixedCharBlocks,
      distinctEmphasisKeys: tracker.distinctEmphasisKeys,
      hasAmbiguousDirectEmphasis: tracker.distinctEmphasisKeys.length > 1,
      consistent: tracker.consistent,
    });
  }
  return summaries;
}

function countAmbiguousEmphasisRoles(
  roleSummaries: RoleStyleSummary[],
  emphasisRequirements: ArticleEmphasisRequirements,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): number {
  let count = 0;
  for (const summary of roleSummaries) {
    if (!summary.hasAmbiguousDirectEmphasis) continue;
    const covered = isRoleAmbiguityCoveredByEmphasisMappings(
      summary,
      emphasisRequirements,
      sanitizedEmphasis
    );
    if (!covered) count += 1;
  }
  return count;
}

function isBlockEmphasisCoveredByArticle(
  block: ContentSegment,
  emphasisRequirements: ArticleEmphasisRequirements,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): boolean {
  if (emphasisRequirements.requiresEmphasisMappings) return true;
  const emphasisKey = getBlockDirectEmphasisKey(block);
  if (emphasisKey === null) return false;
  return Boolean(sanitizedEmphasis?.[emphasisKey]);
}

function countUnmappedBlocks(
  blocks: ContentSegment[],
  mappingByBlockId: Map<string, ComposerMapping>,
  emphasisRequirements: ArticleEmphasisRequirements,
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined
): number {
  let count = 0;
  for (const block of blocks) {
    const mapping = mappingByBlockId.get(block.sourceBlockId);
    const covered = isBlockEmphasisCoveredByArticle(block, emphasisRequirements, sanitizedEmphasis);
    if (!isBlockMapped(block, mapping, covered)) count += 1;
  }
  return count;
}

function isArticleReadyForComposition(metrics: {
  blockCount: number;
  blockedCount: number;
  ambiguousEmphasisRolesCount: number;
  missingEmphasisCount: number;
  storyCount: number;
  unmappedCount: number;
  roleStylesConsistent: boolean;
}): boolean {
  if (metrics.blockCount === 0) return false;
  if (metrics.blockedCount > 0) return false;
  if (metrics.ambiguousEmphasisRolesCount > 0) return false;
  if (metrics.missingEmphasisCount > 0) return false;
  if (metrics.storyCount !== 1) return false;
  if (metrics.unmappedCount > 0) return false;
  return metrics.roleStylesConsistent;
}

function computeSingleArticleReadiness(
  article: StructuredArticle,
  mappingsByArticleAndBlock: Map<string, ComposerMapping>,
  options: ComputeArticleReadinessOptions
): ArticleReadinessItem {
  const blocks = getSortedArticleBlocks(article);
  const compiledContract = options.compiledContractsByArticleId?.get(article.articleId) ?? null;
  const stats = collectArticleBlockStats(article, blocks, mappingsByArticleAndBlock);
  const roleSummaries = buildRoleSummaries(stats.roleTracker);

  const emphasisRequirements = extractArticleEmphasisRequirements(
    blocks,
    compiledContract,
    roleSummaries.map((summary) => ({
      groupKey: summary.role,
      distinctEmphasisKeys: summary.distinctEmphasisKeys,
      hasAmbiguousDirectEmphasis: summary.hasAmbiguousDirectEmphasis,
    }))
  );

  const resolvedEmphasis = resolveArticleEmphasisState({
    requirements: emphasisRequirements,
    issuePalette: options.issueEmphasisPalette,
    articleOverrides: options.emphasisOverridesByArticleId?.[article.articleId],
    legacyArticleEmphasis: options.emphasisMappingsByArticleId?.[article.articleId],
  });
  const sanitizedEmphasis = resolvedEmphasis.mappings;
  const missingEmphasisCount =
    resolvedEmphasis.missingDirectKeys.length + resolvedEmphasis.missingCharacterStyles.length;
  const ambiguousEmphasisRolesCount = countAmbiguousEmphasisRoles(
    roleSummaries,
    emphasisRequirements,
    sanitizedEmphasis
  );
  const unmappedCount = countUnmappedBlocks(
    blocks,
    stats.mappingByBlockId,
    emphasisRequirements,
    sanitizedEmphasis
  );

  const targetStoryId = [...stats.storyIds][0] ?? '';
  const ready = isArticleReadyForComposition({
    blockCount: blocks.length,
    blockedCount: stats.blockedCount,
    ambiguousEmphasisRolesCount,
    missingEmphasisCount,
    storyCount: stats.storyIds.size,
    unmappedCount,
    roleStylesConsistent: stats.roleStylesConsistent,
  });

  return {
    article,
    blocks,
    mappingByBlockId: stats.mappingByBlockId,
    roleSummaries,
    emphasisRequirements,
    resolvedEmphasis,
    targetStoryId,
    storyCount: stats.storyIds.size,
    ready,
    blockedCount: stats.blockedCount,
    unmappedCount,
    missingEmphasisCount,
    ambiguousEmphasisRolesCount,
    roleStylesConsistent: stats.roleStylesConsistent,
  };
}

export function computeArticleReadiness(
  selectedArticles: StructuredArticle[],
  mappingsByArticleAndBlock: Map<string, ComposerMapping>,
  options: ComputeArticleReadinessOptions = {}
): ArticleReadinessItem[] {
  return selectedArticles.map((article) =>
    computeSingleArticleReadiness(article, mappingsByArticleAndBlock, options)
  );
}

export interface BuildProposalParams {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord;
  mode: 'single' | 'issue';
  articleReadiness: ArticleReadinessItem[];
  lossReportDigestsByArticleId?: ReadonlyMap<string, string>;
  emphasisMappingsByArticleId?: Record<string, ArticleEmphasisStyleMappingState | undefined>;
  issueEmphasisPalette?: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId?: Record<string, ArticleEmphasisOverrideState | undefined>;
  idempotencyKey?: string;
}

function hasExplicitEmphasisOptions(params: BuildProposalParams): boolean {
  if (params.issueEmphasisPalette !== undefined) return true;
  if (params.emphasisOverridesByArticleId !== undefined) return true;
  return params.emphasisMappingsByArticleId !== undefined;
}

function resolveEffectiveProposalEmphasis(
  item: ArticleReadinessItem,
  params: BuildProposalParams
): ResolvedArticleEmphasisState {
  if (!hasExplicitEmphasisOptions(params)) {
    return item.resolvedEmphasis;
  }
  return resolveArticleEmphasisState({
    requirements: item.emphasisRequirements,
    issuePalette: params.issueEmphasisPalette,
    articleOverrides: params.emphasisOverridesByArticleId?.[item.article.articleId],
    legacyArticleEmphasis: params.emphasisMappingsByArticleId?.[item.article.articleId],
  });
}

function assertProposalEmphasisValid(
  item: ArticleReadinessItem,
  effectiveResolved: ResolvedArticleEmphasisState
): void {
  const sanitizedEmphasis = effectiveResolved.mappings;
  for (const summary of item.roleSummaries) {
    if (!summary.hasAmbiguousDirectEmphasis) continue;
    const covered = isRoleAmbiguityCoveredByEmphasisMappings(
      summary,
      item.emphasisRequirements,
      sanitizedEmphasis
    );
    if (!covered) {
      throw new Error(
        `COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${item.article.articleId}:${summary.role}`
      );
    }
  }
  if (effectiveResolved.missingDirectKeys.length > 0) {
    throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${item.article.articleId}`);
  }
  if (effectiveResolved.missingCharacterStyles.length > 0) {
    throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${item.article.articleId}`);
  }
}

function recordProposalRoleMapping(
  roleMappings: Map<string, { role: string; paragraphStyleId: string; characterStyleId?: string }>,
  block: ContentSegment,
  mapping: ComposerMapping,
  effectiveCharStyle: string | null
): void {
  const existing = roleMappings.get(block.role);
  if (!existing) {
    const entry: { role: string; paragraphStyleId: string; characterStyleId?: string } = {
      role: block.role,
      paragraphStyleId: mapping.styleId!,
    };
    if (effectiveCharStyle) entry.characterStyleId = effectiveCharStyle;
    roleMappings.set(block.role, entry);
    return;
  }
  if (!existing.characterStyleId && effectiveCharStyle) {
    existing.characterStyleId = effectiveCharStyle;
  }
}

function buildArticleRoleStyleMappings(
  item: ArticleReadinessItem
): Array<{ role: string; paragraphStyleId: string; characterStyleId?: string }> {
  const roleSummaryByRole = new Map(item.roleSummaries.map((summary) => [summary.role, summary]));
  const roleMappings = new Map<
    string,
    { role: string; paragraphStyleId: string; characterStyleId?: string }
  >();

  for (const block of item.blocks) {
    const mapping = item.mappingByBlockId.get(block.sourceBlockId);
    if (!mapping?.styleId) continue;
    const summary = roleSummaryByRole.get(block.role);
    const allowRoleCharStyle =
      !summary?.hasAmbiguousDirectEmphasis && !item.emphasisRequirements.hasPartialInlineFormatting;
    const effectiveCharStyle = allowRoleCharStyle
      ? resolveBlockEffectiveCharacterStyleId(block, mapping)
      : null;
    recordProposalRoleMapping(roleMappings, block, mapping, effectiveCharStyle);
  }

  return [...roleMappings.values()];
}

function buildSingleArticleProposal(item: ArticleReadinessItem, params: BuildProposalParams) {
  const effectiveResolved = resolveEffectiveProposalEmphasis(item, params);
  assertProposalEmphasisValid(item, effectiveResolved);
  const sanitizedEmphasis = effectiveResolved.mappings;
  const lossReportDigest = params.lossReportDigestsByArticleId?.get(item.article.articleId);

  return {
    articleId: item.article.articleId,
    docxFileId: item.article.sourceFileId,
    docxSha256: item.article.sourceSha256,
    targetStoryId: item.targetStoryId,
    ...(lossReportDigest ? { lossReportDigest } : {}),
    roleStyleMappings: buildArticleRoleStyleMappings(item),
    ...(sanitizedEmphasis ? { emphasisStyleMappings: sanitizedEmphasis } : {}),
    blocks: item.blocks.map((block) => ({
      sourceBlockId: block.sourceBlockId,
      orderIndex: block.orderIndex,
      role: block.role,
      preservationStatus: block.preservationStatus,
    })),
  };
}

export async function buildIssueCompositionProposal(
  params: BuildProposalParams
): Promise<{ digest: string; request: IssueCompositionRequest }> {
  const resolvedIdempotencyKey =
    params.idempotencyKey ??
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    projectId: params.projectId,
    idmlSourceFileId: params.sourceIdml.fileId,
    idmlSourceSha256: params.sourceIdml.sha256,
    planId: params.plan.planId,
    planVersion: params.plan.version,
    mode: params.mode,
    articles: params.articleReadiness.map((item) => buildSingleArticleProposal(item, params)),
    idempotencyKey: resolvedIdempotencyKey,
  };

  const digest = await digestIssueCompositionProposal(proposal);
  const request = IssueCompositionRequestSchema.parse({
    ...proposal,
    proposalDigest: digest,
  }) as IssueCompositionRequest;

  return { digest, request };
}
