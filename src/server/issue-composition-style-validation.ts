import type { IssueCompositionRequest } from '../../packages/contracts/src/index.ts';

type RequestedArticle = IssueCompositionRequest['articles'][number];
type EmphasisStyleMappings = RequestedArticle['emphasisStyleMappings'];

interface CharacterStyleReference {
  category: 'emphasis' | 'characterStyle' | 'role';
  key: string;
  styleId: string;
}

function collectEmphasisStyleReferences(emphasisMappings: EmphasisStyleMappings): CharacterStyleReference[] {
  if (!emphasisMappings) return [];
  const directRefs = Object.entries(emphasisMappings)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, styleId]): CharacterStyleReference => ({ category: 'emphasis', key, styleId }));
  const namedRefs = Object.entries(emphasisMappings.characterStyles ?? {})
    .map(([key, styleId]): CharacterStyleReference => ({ category: 'characterStyle', key, styleId }));
  return [...directRefs, ...namedRefs];
}

function collectRoleCharacterStyleReferences(
  roleStyleMappings: RequestedArticle['roleStyleMappings'],
): CharacterStyleReference[] {
  return roleStyleMappings
    .filter((mapping): mapping is typeof mapping & { characterStyleId: string } => mapping.characterStyleId !== undefined)
    .map((mapping): CharacterStyleReference => ({
      category: 'role',
      key: mapping.role,
      styleId: mapping.characterStyleId,
    }));
}

export function assertRequestedCharacterStylesExist(
  requested: RequestedArticle,
  validCharacterStyleIds: ReadonlySet<string>,
): void {
  const emphasisMappings = requested.emphasisStyleMappings ?? requested.compiledManuscript?.emphasisStyleMappings;
  const refs = [
    ...collectEmphasisStyleReferences(emphasisMappings),
    ...collectRoleCharacterStyleReferences(requested.roleStyleMappings),
  ];
  const invalid = refs.find((ref) => !validCharacterStyleIds.has(ref.styleId));
  if (invalid) {
    throw new Error(
      `COMPOSITION_CHARACTER_STYLE_INVALID:${requested.articleId}:${invalid.category}:${invalid.key}:${invalid.styleId}`,
    );
  }
}
