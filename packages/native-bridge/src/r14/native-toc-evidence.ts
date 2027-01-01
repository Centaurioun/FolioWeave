import { z } from 'zod';
import {
  NativeArticleStartSchema,
  NativeFolioMismatchSchema,
} from '../../../contracts/src/r14/native-composition-delivery.ts';

const cleanField = (value: string) => value === value.trim() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);
const Title = z.string().min(1).max(160).refine(cleanField);
const Folio = z.string().min(1).max(64).refine(cleanField);
const unique = (values: string[]) => new Set(values).size === values.length;
const StoryId = z.string().regex(/^(0|[1-9]\d*)$/).refine(id => Number.isSafeInteger(Number(id)));
const PreviousRow = z.string().max(225).refine(row =>
  z.tuple([Title, Folio]).safeParse(row.split('\t')).success);
const ReservedContents = z.object({
  tocStoryAnchor: z.string().regex(/^[a-f0-9]{64}$/),
  articleStoryIds: z.array(StoryId).min(1).max(500).refine(unique),
  articleTitles: z.array(Title).min(1).max(500).refine(unique),
  previousTocEntries: z.array(PreviousRow).min(1).max(500)
    .refine(rows => unique(rows.map(row => row.split('\t')[0]!))).optional(),
  verifyOnly: z.boolean().default(false),
  maxIterations: z.number().int().min(1).max(5).default(3),
}).refine(p => p.articleTitles.length === p.articleStoryIds.length &&
  (!p.previousTocEntries || (!p.verifyOnly && p.previousTocEntries.length === p.articleTitles.length)));

export interface ReservedContentsInput {
  readonly tocStoryAnchor?: string;
  readonly articleTitles?: readonly string[];
  readonly previousTocEntries?: readonly string[];
  readonly verifyOnly?: boolean;
}

type ContentsParams = ReservedContentsInput & {
  readonly tocStyleName?: string;
  readonly tocStoryId?: string;
  readonly articleStoryIds?: readonly string[];
  readonly maxIterations?: number;
  readonly expectedEntries?: readonly unknown[];
  readonly allowUnsaved?: boolean;
  readonly targetDocument: { readonly filePath?: string | null };
};

function wantsReservedContents(input: ContentsParams) {
  return [input.tocStoryAnchor, input.articleTitles, input.previousTocEntries, input.verifyOnly]
    .some(field => field !== undefined);
}

function requireReservedTarget(input: ContentsParams) {
  const conflicting = [input.tocStyleName, input.tocStoryId, input.expectedEntries];
  if (conflicting.some(field => field !== undefined)) throw new Error('TOC_RESERVED_BINDING_INVALID');
  if (!input.verifyOnly) return;
  if (input.allowUnsaved !== false || !input.targetDocument.filePath) throw new Error('TOC_RESERVED_BINDING_INVALID');
}

export function reservedContentsParams(input: ContentsParams) {
  if (!wantsReservedContents(input)) return undefined;
  requireReservedTarget(input);
  const result = ReservedContents.safeParse(input);
  if (!result.success) throw new Error('TOC_RESERVED_BINDING_INVALID');
  return result.data;
}

export const UpdateTocReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('update-toc-and-folios'),
  documentId: z.union([z.string().min(1), z.number().int().nonnegative().transform(String)]),
  converged: z.boolean(),
  layoutConverged: z.boolean().optional(),
  tocContentVerified: z.boolean().optional(),
  tocStoryAnchor: z.string().optional(),
  tocStoryId: z.string().optional(),
  tocPageIndex: z.number().int().nonnegative().optional(),
  verifyOnly: z.boolean().optional(),
  iterations: z.number().int().nonnegative(),
  maxIterations: z.number().int().positive(),
  tocEntriesCount: z.number().int().nonnegative(),
  articleStarts: z.array(NativeArticleStartSchema).max(500).optional(),
  tocEntries: z.array(z.string()).default([]),
  pages: z.array(z.object({
    pageIndex: z.number().int().nonnegative(),
    pageNumber: z.number().int().positive(),
    pageLabel: z.string(),
    itemCount: z.number().int().nonnegative(),
  })),
  mismatchedFolios: z.array(NativeFolioMismatchSchema).default([]),
  blankUnexpectedPages: z.array(z.number().int().positive()).default([]),
});

type Reply = z.infer<typeof UpdateTocReplySchema>;
type Request = z.infer<typeof ReservedContents>;

function samePhysicalPage(start: z.infer<typeof NativeArticleStartSchema>, page?: Reply['pages'][number]) {
  return page?.pageIndex === start.pageIndex &&
    page.pageNumber === start.pageIndex + 1 && page.pageLabel === start.pageLabel;
}

export function verifyArticleStarts(ids: readonly string[], reply: Reply) {
  const starts = reply.articleStarts ?? [];
  if (starts.length !== ids.length || new Set(ids).size !== ids.length) throw new Error('ARTICLE_START_COUNT_MISMATCH');
  for (const [index, start] of starts.entries()) {
    if (start.storyId !== ids[index] || !samePhysicalPage(start, reply.pages[start.pageIndex])) {
      throw new Error('ARTICLE_START_IDENTITY_MISMATCH');
    }
  }
}

function sameContentsTarget(request: Request, reply: Reply) {
  const storyId = StoryId.safeParse(reply.tocStoryId);
  return storyId.success && !request.articleStoryIds.includes(storyId.data) &&
    reply.tocStoryAnchor === request.tocStoryAnchor && reply.verifyOnly === request.verifyOnly;
}

function validConvergence(request: Request, reply: Reply) {
  if (reply.layoutConverged === undefined || reply.tocContentVerified === undefined) return false;
  if (reply.maxIterations !== request.maxIterations) return false;
  if (reply.iterations < 1 || reply.iterations > request.maxIterations) return false;
  if (!reply.converged) return true;
  return reply.iterations >= 2 && reply.layoutConverged && reply.tocContentVerified;
}

function expectedRows(request: Request, reply: Reply) {
  const labels = new Map<string, number>();
  for (const page of reply.pages) labels.set(page.pageLabel, (labels.get(page.pageLabel) ?? 0) + 1);
  return (reply.articleStarts ?? []).map(({ pageLabel, pageIndex }, i) => {
    if (!Folio.safeParse(pageLabel).success || labels.get(pageLabel) !== 1) throw new Error('TOC_PAGE_LABEL_MISMATCH');
    return { pageIndex, i, text: request.articleTitles[i] + '\t' + pageLabel };
  }).sort((a, b) => a.pageIndex - b.pageIndex || a.i - b.i);
}

export function verifyReservedContents(request: Request, reply: Reply) {
  if (!sameContentsTarget(request, reply) || !validConvergence(request, reply)) {
    throw new Error('TOC_RESERVED_EVIDENCE_MISMATCH');
  }
  const rows = expectedRows(request, reply);
  const exact = rows.length === reply.tocEntries.length && rows.every((row, i) => row.text === reply.tocEntries[i]);
  const inconsistent = exact ? reply.mismatchedFolios.length > 0 : request.verifyOnly;
  if (reply.tocContentVerified !== exact || inconsistent) {
    throw new Error('TOC_CONTENT_EVIDENCE_MISMATCH');
  }
}
