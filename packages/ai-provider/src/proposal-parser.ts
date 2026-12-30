import {
  AIArticleProposal,
  AIArticleProposalSchema,
  EditorialContentRoleSchema,
  SCHEMA_VERSION,
  StructuredArticle,
} from '../../contracts/src/index.ts';

export const NO_ELIGIBLE_ARCHETYPES_RATIONALE_TR =
  'Projede reddedilmemiş uygun mizanpaj arketipi bulunmadığı için yapısal eşleşme yapılamadı. Tasarımcı incelemesi gerekir.';

const NO_MATCH_RATIONALE_TR =
  'Mevcut reddedilmemiş mizanpaj arketipleri arasında güvenilir bir yapısal eşleşme bulunamadı. Tasarımcı incelemesi gerekir.';
const EMPTY_RATIONALE_FALLBACK_TR =
  'Model gerekçe metni döndürmedi; önerilen arketip adayları tasarımcı incelemesi gerektirir.';
const MALFORMED_RESPONSE_RATIONALE_TR =
  'Model yapısal arketip önerisi için geçerli bir JSON yanıtı döndürmedi. Tasarımcı incelemesi gerekir.';

function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n?([\s\S]*?)\r?\n?```$/u.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

export function buildNoMatchProposal(
  article: StructuredArticle,
  rationale: string,
  unknowns: string[],
  suggestedEditorialType: StructuredArticle['editorialType'] = article.editorialType
): AIArticleProposal {
  const resolvedUnknowns =
    unknowns.length > 0
      ? unknowns
      : ['Uygun arketip eşleşmesi bulunamadı; tasarımcı incelemesi gerekir.'];
  return AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: [],
    rationale: rationale.trim() || NO_MATCH_RATIONALE_TR,
    confidence: 0,
    unknowns: resolvedUnknowns,
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'no-match',
  });
}

function resolveSingleArchetypeId(
  option: unknown,
  validArchetypeIds: ReadonlyArray<string>
): string | undefined {
  if (typeof option === 'string') return option;
  if (typeof option !== 'number') return undefined;
  if (!Number.isInteger(option)) return undefined;
  if (option < 1 || option > validArchetypeIds.length) return undefined;
  return validArchetypeIds[option - 1];
}

function resolveRecommendedArchetypeIds(
  rawIds: unknown,
  validArchetypeIds: ReadonlyArray<string>
): string[] {
  if (!Array.isArray(rawIds)) return [];
  const knownSet = new Set(validArchetypeIds);
  const seenIds = new Set<string>();
  const dedupedIds: string[] = [];

  for (const option of rawIds) {
    const resolvedId = resolveSingleArchetypeId(option, validArchetypeIds);
    if (!resolvedId || !knownSet.has(resolvedId)) continue;
    if (seenIds.has(resolvedId)) continue;
    seenIds.add(resolvedId);
    dedupedIds.push(resolvedId);
  }

  return dedupedIds;
}

function normalizeUnknowns(rawUnknowns: unknown): string[] {
  if (!Array.isArray(rawUnknowns)) return [];
  return rawUnknowns
    .map((entry: unknown) => String(entry ?? '').trim())
    .filter((entry: string) => entry.length > 0);
}

function normalizeConfidence(rawConfidence: unknown): number {
  const isNumber = typeof rawConfidence === 'number';
  const isNonEmptyString = typeof rawConfidence === 'string' && rawConfidence.trim() !== '';
  if (!isNumber && !isNonEmptyString) return 0.5;
  const numericConfidence = Number(rawConfidence);
  if (!Number.isFinite(numericConfidence)) return 0.5;
  return Math.max(0, Math.min(1, numericConfidence));
}

function parseRawJsonResponse(rawText: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'Model yanıtı geçerli JSON olarak ayrıştırılamadı.' };
  }
  if (!isPlainObject(parsedJson)) {
    return { ok: false, reason: 'Model yanıtının kök değeri geçerli bir JSON nesnesi değil.' };
  }
  return { ok: true, value: parsedJson };
}

function resolveEditorialType(
  rawType: unknown,
  fallback: StructuredArticle['editorialType']
): StructuredArticle['editorialType'] {
  const parsedRole = EditorialContentRoleSchema.safeParse(rawType);
  return parsedRole.success ? parsedRole.data : fallback;
}

function resolveTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseGeminiProposalResponse(
  article: StructuredArticle,
  validArchetypeIds: ReadonlyArray<string>,
  responseText: unknown
): AIArticleProposal {
  const rawText = stripMarkdownCodeFences(resolveTrimmedString(responseText));
  if (!rawText) {
    return buildNoMatchProposal(article, MALFORMED_RESPONSE_RATIONALE_TR, ['Model boş yanıt döndürdü.']);
  }

  const parsed = parseRawJsonResponse(rawText);
  if (!parsed.ok) {
    return buildNoMatchProposal(article, MALFORMED_RESPONSE_RATIONALE_TR, [parsed.reason]);
  }

  const payload = parsed.value;
  const suggestedEditorialType = resolveEditorialType(payload.suggestedEditorialType, article.editorialType);
  const dedupedIds = resolveRecommendedArchetypeIds(payload.recommendedArchetypeIds, validArchetypeIds);
  const unknowns = normalizeUnknowns(payload.unknowns);
  const rawRationale = resolveTrimmedString(payload.rationale);

  if (dedupedIds.length === 0) {
    return buildNoMatchProposal(
      article,
      rawRationale || NO_MATCH_RATIONALE_TR,
      unknowns,
      suggestedEditorialType
    );
  }

  return AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: dedupedIds,
    rationale: rawRationale || EMPTY_RATIONALE_FALLBACK_TR,
    confidence: normalizeConfidence(payload.confidence),
    unknowns,
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'matched',
  });
}
