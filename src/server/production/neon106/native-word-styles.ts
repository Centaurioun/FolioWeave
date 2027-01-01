import type { IdmlInspectionReport, StructuredArticle } from '../../../../packages/contracts/src/index.ts';
import type { ComposeMultiArticleBlockInput } from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { paragraphRef, sourceForPlan, styleRef } from '../../agent-layout.ts';
import { fingerprint } from '../../agent-proposal-store.ts';
import { compileArticleForComposition, hasCompiledBlockContent } from '../../compiled-manuscript-composition.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import { projectNativeWordStructures } from '../native-word-structures.ts';
import { styleConsensus } from '../style-consensus.ts';
import type { SelectedLayoutScope } from './run-step-helpers.ts';

type Recipe = Awaited<ReturnType<typeof import('../run.ts')['savedRecipe']>>;
type Plan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type Segment = StructuredArticle['segments'][number];
type ArticleStyles = {
  sourceSha256: string;
  blocksDigest: string;
  names: (string | null)[];
};

export class NativeWordStyleReview extends IssueError {
  constructor(readonly reason: string, readonly sourceRef?: string, readonly position?: number) {
    super('NATIVE_WORD_LAYOUT_STYLE_REVIEW_REQUIRED');
  }
}

function indexParagraphStyles(report: IdmlInspectionReport) {
  const names = new Map<string, string | null>();
  const refs = new Map<string, string | null>();
  for (const style of report.styles) {
    if (style.kind !== 'paragraph') continue;
    const ref = styleRef(report, style);
    names.set(style.name, names.has(style.name) ? null : ref);
    refs.set(ref, refs.has(ref) ? null : style.name);
  }
  return { names, refs };
}

function assertSupportedOverrides({ characterStyles, templateTypography, emphasis }: NonNullable<Recipe['overrides']>) {
  if (characterStyles?.length || templateTypography) throw new NativeWordStyleReview('unsupported-mapping');
  if (emphasis && Object.keys(emphasis).length) throw new NativeWordStyleReview('unsupported-mapping');
}

function explicitMappings(recipe: Recipe) {
  if (recipe.overrides) assertSupportedOverrides(recipe.overrides);
  const entries = recipe.overrides?.styles ?? [];
  const refs = new Map(entries.map(entry => [entry.sourceRef, entry.paragraphRef]));
  if (refs.size !== entries.length) throw new NativeWordStyleReview('duplicate-mapping');
  return refs;
}

type Consensus = Awaited<ReturnType<typeof styleConsensus>>;

function verifiedHistoryTargets(result: Consensus, selected: SelectedLayoutScope, profile: Recipe['styleProfile']) {
  if (profile && profile.layoutSha256 !== selected.layoutSha256) throw new NativeWordStyleReview('profile-changed');
  if (profile && profile.digest !== result.profile?.digest) throw new NativeWordStyleReview('profile-changed');
  if (!result.overrides) throw new NativeWordStyleReview('unresolved-history', result.unresolved[0]?.key);
  if (result.items.some(item => item.kind !== 'paragraph')) throw new NativeWordStyleReview('unsupported-mapping');
  return new Map(result.overrides.styles?.map(row => [row.sourceRef, row.paragraphRef]));
}

async function verifiedMappings(root: string, repo: ProjectRepository, selected: SelectedLayoutScope, recipe: Recipe) {
  const manual = explicitMappings(recipe);
  const history = recipe.styleProfile?.history ?? recipe.styleHistory;
  if (!history) return { manual, targets: manual, profileDigest: null };
  const result = await styleConsensus(root, repo, selected, history, recipe.overrides);
  const targets = verifiedHistoryTargets(result, selected, recipe.styleProfile);
  return { manual, targets, profileDigest: result.profile?.digest ?? result.snapshot };
}

type StyleContext = ReturnType<typeof indexParagraphStyles> & {
  targets: ReadonlyMap<string, string>;
  used: Set<string>;
};

function uniqueName(context: StyleContext, ref: string | null | undefined) {
  if (!ref) return null;
  const name = context.refs.get(ref);
  if (!name?.trim() || context.names.get(name) !== ref) return null;
  return name;
}

function targetName(
  context: StyleContext,
  sourceName: string | undefined,
  position: number,
  segment?: Segment,
) {
  const sourceRef = segment && paragraphRef(segment);
  if (sourceRef) context.used.add(sourceRef);
  const explicit = sourceRef && context.targets.get(sourceRef);
  if (!explicit && !sourceName) return null;
  const name = uniqueName(context, explicit ?? context.names.get(sourceName!));
  if (!name) throw new NativeWordStyleReview('missing-or-ambiguous-paragraph-style', sourceRef, position);
  return name;
}

function matchesParagraph(segment: Segment, block: ComposeMultiArticleBlockInput) {
  if ((segment.styleName || undefined) !== block.styleName) return false;
  if (segment.text === block.text) return true;
  if (block.text === '' && segment.charCount === 0) return true;
  // The intake segment includes nested text box prose. Native projection stores it at its own anchor.
  let projected = block.text ?? '';
  for (const box of [...(block.textBoxes ?? [])].reverse()) {
    projected = projected.slice(0, box.anchorUtf16) + box.paragraphs.join('') + projected.slice(box.anchorUtf16);
  }
  return projected === segment.text;
}

function assertSegmentMatch(segment: Segment | undefined, block: ComposeMultiArticleBlockInput) {
  if (!segment || (block.kind === 'table') !== (segment.role === 'table')) {
    throw new NativeWordStyleReview('source-order-changed');
  }
  if (block.kind === 'table') return;
  if (!matchesParagraph(segment, block)) {
    throw new NativeWordStyleReview('source-paragraph-changed');
  }
}

async function articleStyles(
  repo: ProjectRepository,
  projectId: string,
  item: Plan['articles'][number],
  context: StyleContext,
): Promise<ArticleStyles> {
  const { article, bytes } = sourceForPlan(repo, projectId, item.articleId);
  const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const blocks = await projectNativeWordStructures(bytes, artifact, { templateTypography: true });
  const body = artifact.compilation.ir.blocks.filter(block => block.sourcePart === 'word/document.xml');
  if (blocks.length !== body.length) throw new NativeWordStyleReview('source-order-changed');
  const segments = article.segments.filter(s => s.role !== 'footnote' && s.role !== 'endnote');
  let cursor = 0;
  const names = blocks.map((block, index) => {
    // Empty spacers have an IR block but no editorial segment. They must not shift later assignments.
    const occupied = hasCompiledBlockContent(body[index]!);
    const segment = occupied ? segments[cursor++] : undefined;
    if (occupied) assertSegmentMatch(segment, block);
    return block.kind === 'table' ? null : targetName(context, block.styleName, item.position, segment);
  });
  if (cursor !== segments.length) throw new NativeWordStyleReview('source-order-changed');
  return { sourceSha256: article.sourceSha256, blocksDigest: fingerprint(blocks), names };
}

export async function verifyNativeWordStyles(input: {
  root: string;
  repo: ProjectRepository;
  selected: SelectedLayoutScope;
  recipe: Recipe;
  plan: Plan;
  report: IdmlInspectionReport;
}) {
  const { root, repo, selected, recipe, plan, report } = input;
  const { manual, targets, profileDigest } = await verifiedMappings(root, repo, selected, recipe);
  const context = { ...indexParagraphStyles(report), targets, used: new Set<string>() };
  const articles = new Map<string, ArticleStyles>();
  for (const item of plan.articles) {
    articles.set(item.articleId, await articleStyles(repo, plan.projectId, item, context));
  }
  for (const sourceRef of manual.keys()) {
    if (!context.used.has(sourceRef)) throw new NativeWordStyleReview('unused-mapping', sourceRef);
  }
  return { articles, profileDigest };
}
