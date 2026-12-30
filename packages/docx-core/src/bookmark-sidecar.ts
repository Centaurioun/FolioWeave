import crypto from 'node:crypto';
import { z } from 'zod';
import type { DocxContentLedger } from './content-ledger.ts';
import { prepareDocxNotePlacement } from './note-preparation.ts';
import { prepareDocxFieldReference } from './reference-preparation.ts';

export const BookmarkEntryKindSchema = z.enum([
  'bookmark',
  'citation',
  'footnote',
  'endnote',
  'hyperlink-anchor',
]);

export type BookmarkEntryKind = z.infer<typeof BookmarkEntryKindSchema>;

export const BookmarkLinkageStatusSchema = z.enum([
  'resolved',
  'unreferenced',
  'missing-target',
  'duplicate-id',
  'dangling-reference',
  'ordering-violation',
  'ambiguous-target',
]);

export type BookmarkLinkageStatus = z.infer<typeof BookmarkLinkageStatusSchema>;

export const BookmarkMapEntrySchema = z.object({
  id: z.string().min(1),
  kind: BookmarkEntryKindSchema,
  sourceBlockId: z.string().min(1),
  sourceOrder: z.number().int().nonnegative(),
  targetId: z.string().nullable(),
  anchorUtf16: z.number().int().nonnegative().nullable(),
  anchorCodePoint: z.number().int().nonnegative().nullable(),
  displayText: z.string().nullable(),
  sourcePath: z.string().min(1),
  linkageStatus: BookmarkLinkageStatusSchema,
});

export type BookmarkMapEntry = z.infer<typeof BookmarkMapEntrySchema>;

export const BookmarkSidecarIssueCodeSchema = z.enum([
  'duplicate-bookmark-id',
  'duplicate-citation-id',
  'dangling-bookmark-reference',
  'dangling-citation-target',
  'missing-source-block',
  'missing-note-definition',
  'ambiguous-note-definition',
  'unlinked-note-definition',
  'ordering-violation',
  'invalid-anchor-offset',
]);

export type BookmarkSidecarIssueCode = z.infer<typeof BookmarkSidecarIssueCodeSchema>;

export const BookmarkSidecarIssueSchema = z.object({
  code: BookmarkSidecarIssueCodeSchema,
  severity: z.enum(['error', 'warning']),
  entryId: z.string().min(1),
  sourceBlockId: z.string().nullable(),
  message: z.string().min(1),
});

export type BookmarkSidecarIssue = z.infer<typeof BookmarkSidecarIssueSchema>;

export const BookmarkMapSidecarSchema = z.object({
  format: z.literal('folioweave-bookmark-map-sidecar'),
  contractId: z.literal('FW-03-004'),
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceBlockOrder: z.array(z.string().min(1)),
  valid: z.boolean(),
  entries: z.array(BookmarkMapEntrySchema),
  issues: z.array(BookmarkSidecarIssueSchema),
  summary: z.object({
    bookmarksCount: z.number().int().nonnegative(),
    citationsCount: z.number().int().nonnegative(),
    footnotesCount: z.number().int().nonnegative(),
    endnotesCount: z.number().int().nonnegative(),
    hyperlinkAnchorsCount: z.number().int().nonnegative(),
    errorCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
  }),
  integritySha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type BookmarkMapSidecar = z.infer<typeof BookmarkMapSidecarSchema>;

export interface BookmarkDeclarationInput {
  bookmarkId: string;
  sourceBlockId: string;
  sourceOrder: number;
  anchorUtf16?: number | null;
  anchorCodePoint?: number | null;
  label?: string | null;
  sourcePath?: string;
}

export interface CitationDeclarationInput {
  citationId: string;
  sourceBlockId: string;
  sourceOrder: number;
  targetBookmarkId?: string | null;
  displayText?: string | null;
  anchorUtf16?: number | null;
  anchorCodePoint?: number | null;
  sourcePath?: string;
}

export interface BuildBookmarkMapSidecarInput {
  ledger: DocxContentLedger;
  bookmarks?: BookmarkDeclarationInput[];
  citations?: CitationDeclarationInput[];
  /** Optional expected round-trip block ordering to detect ordering violations. */
  expectedSourceBlockOrder?: string[];
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function computeSidecarIntegrityHash(
  payload: Omit<BookmarkMapSidecar, 'integritySha256'>,
): string {
  return sha256Hex(JSON.stringify(payload));
}

function countIds<T>(items: readonly T[], getId: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const id = getId(item);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function validateSourceBlockOrdering(
  ledger: DocxContentLedger,
  sourceBlockOrder: readonly string[],
  expectedSourceBlockOrder: readonly string[] | undefined,
  issues: BookmarkSidecarIssue[],
): void {
  for (let i = 0; i < ledger.blocks.length; i++) {
    const b = ledger.blocks[i]!;
    if (b.sourceOrder !== i) {
      issues.push({
        code: 'ordering-violation',
        severity: 'error',
        entryId: b.id,
        sourceBlockId: b.id,
        message: `Source block ${b.id} has non-contiguous sourceOrder ${b.sourceOrder} (expected ${i}).`,
      });
    }
  }
  if (!expectedSourceBlockOrder) return;
  const sameLength = expectedSourceBlockOrder.length === sourceBlockOrder.length;
  const sameOrder = sameLength && expectedSourceBlockOrder.every((id, idx) => sourceBlockOrder[idx] === id);
  if (!sameOrder) {
    issues.push({
      code: 'ordering-violation',
      severity: 'error',
      entryId: 'source-block-order',
      sourceBlockId: null,
      message: `Round-trip block order mismatch: expected [${expectedSourceBlockOrder.join(', ')}], got [${sourceBlockOrder.join(', ')}].`,
    });
  }
}

function registerExplicitBookmarks(
  bookmarks: readonly BookmarkDeclarationInput[],
  bookmarkCounts: ReadonlyMap<string, number>,
  blockOrderById: ReadonlyMap<string, number>,
  entries: BookmarkMapEntry[],
  issues: BookmarkSidecarIssue[],
): void {
  for (const bm of bookmarks) {
    const dup = (bookmarkCounts.get(bm.bookmarkId) ?? 0) > 1;
    const expectedOrder = blockOrderById.get(bm.sourceBlockId);
    const missingBlock = expectedOrder === undefined;
    const orderMismatch = expectedOrder !== undefined && bm.sourceOrder !== expectedOrder;

    let linkageStatus: BookmarkLinkageStatus = 'resolved';
    if (dup) {
      linkageStatus = 'duplicate-id';
      issues.push({
        code: 'duplicate-bookmark-id',
        severity: 'error',
        entryId: bm.bookmarkId,
        sourceBlockId: bm.sourceBlockId,
        message: `Duplicate bookmark ID "${bm.bookmarkId}" detected.`,
      });
    } else if (missingBlock) {
      linkageStatus = 'missing-target';
      issues.push({
        code: 'missing-source-block',
        severity: 'error',
        entryId: bm.bookmarkId,
        sourceBlockId: bm.sourceBlockId,
        message: `Bookmark "${bm.bookmarkId}" references unknown sourceBlockId "${bm.sourceBlockId}".`,
      });
    } else if (orderMismatch) {
      linkageStatus = 'ordering-violation';
      issues.push({
        code: 'ordering-violation',
        severity: 'error',
        entryId: bm.bookmarkId,
        sourceBlockId: bm.sourceBlockId,
        message: `Bookmark "${bm.bookmarkId}" sourceOrder ${bm.sourceOrder} does not match block ${bm.sourceBlockId} order ${expectedOrder}.`,
      });
    }

    entries.push({
      id: bm.bookmarkId,
      kind: 'bookmark',
      sourceBlockId: bm.sourceBlockId,
      sourceOrder: bm.sourceOrder,
      targetId: bm.bookmarkId,
      anchorUtf16: bm.anchorUtf16 ?? null,
      anchorCodePoint: bm.anchorCodePoint ?? null,
      displayText: bm.label ?? null,
      sourcePath: bm.sourcePath ?? `word/document.xml/${bm.sourceBlockId}/bookmark[${bm.bookmarkId}]`,
      linkageStatus,
    });
  }
}

function collectFieldAnchorEntries(
  ledger: DocxContentLedger,
  bookmarkCounts: ReadonlyMap<string, number>,
  referencedBookmarkIds: Set<string>,
  entries: BookmarkMapEntry[],
  issues: BookmarkSidecarIssue[],
): void {
  for (const block of ledger.blocks) {
    for (const field of block.fieldReferences ?? []) {
      const prep = prepareDocxFieldReference(
        {
          instruction: field.instruction,
          cachedResult: field.cachedResult,
          startUtf16: field.startUtf16,
          startCodePoint: field.startCodePoint,
          sourcePath: field.sourcePath,
          revision: field.revision,
        },
        block.text,
      );
      if (prep.target?.type === 'bookmark') {
        const targetId = prep.target.value;
        referencedBookmarkIds.add(targetId);
        const count = bookmarkCounts.get(targetId) ?? 0;
        let linkageStatus: BookmarkLinkageStatus = 'resolved';
        if (count === 0) {
          linkageStatus = 'dangling-reference';
          issues.push({
            code: 'dangling-bookmark-reference',
            severity: 'error',
            entryId: `ref:${block.id}:${targetId}`,
            sourceBlockId: block.id,
            message: `REF field in ${block.id} points to missing bookmark "${targetId}".`,
          });
        } else if (count > 1) {
          linkageStatus = 'ambiguous-target';
          issues.push({
            code: 'duplicate-bookmark-id',
            severity: 'error',
            entryId: `ref:${block.id}:${targetId}`,
            sourceBlockId: block.id,
            message: `REF field in ${block.id} points to duplicate bookmark "${targetId}".`,
          });
        }
        entries.push({
          id: `field-anchor:${block.id}:${field.startUtf16}:${targetId}`,
          kind: 'hyperlink-anchor',
          sourceBlockId: block.id,
          sourceOrder: block.sourceOrder,
          targetId,
          anchorUtf16: field.startUtf16,
          anchorCodePoint: field.startCodePoint,
          displayText: field.cachedResult,
          sourcePath: field.sourcePath,
          linkageStatus,
        });
      } else if (prep.target?.anchor) {
        const anchor = prep.target.anchor;
        referencedBookmarkIds.add(anchor);
        const count = bookmarkCounts.get(anchor) ?? 0;
        const linkageStatus: BookmarkLinkageStatus =
          count === 1 ? 'resolved' : count > 1 ? 'ambiguous-target' : 'dangling-reference';
        if (count === 0) {
          issues.push({
            code: 'dangling-bookmark-reference',
            severity: 'error',
            entryId: `hyperlink-anchor:${block.id}:${anchor}`,
            sourceBlockId: block.id,
            message: `HYPERLINK anchor in ${block.id} points to missing bookmark "${anchor}".`,
          });
        }
        entries.push({
          id: `hyperlink-anchor:${block.id}:${field.startUtf16}:${anchor}`,
          kind: 'hyperlink-anchor',
          sourceBlockId: block.id,
          sourceOrder: block.sourceOrder,
          targetId: anchor,
          anchorUtf16: field.startUtf16,
          anchorCodePoint: field.startCodePoint,
          displayText: field.cachedResult,
          sourcePath: field.sourcePath,
          linkageStatus,
        });
      }
    }
  }
}

function registerExplicitCitations(
  citations: readonly CitationDeclarationInput[],
  blockOrderById: ReadonlyMap<string, number>,
  bookmarkCounts: ReadonlyMap<string, number>,
  referencedBookmarkIds: Set<string>,
  entries: BookmarkMapEntry[],
  issues: BookmarkSidecarIssue[],
): void {
  const citationCounts = countIds(citations, (cit) => cit.citationId);
  for (const cit of citations) {
    const dup = (citationCounts.get(cit.citationId) ?? 0) > 1;
    const expectedOrder = blockOrderById.get(cit.sourceBlockId);
    const missingBlock = expectedOrder === undefined;
    let linkageStatus: BookmarkLinkageStatus = 'resolved';

    if (dup) {
      linkageStatus = 'duplicate-id';
      issues.push({
        code: 'duplicate-citation-id',
        severity: 'error',
        entryId: cit.citationId,
        sourceBlockId: cit.sourceBlockId,
        message: `Duplicate citation ID "${cit.citationId}" detected.`,
      });
    } else if (missingBlock) {
      linkageStatus = 'missing-target';
      issues.push({
        code: 'missing-source-block',
        severity: 'error',
        entryId: cit.citationId,
        sourceBlockId: cit.sourceBlockId,
        message: `Citation "${cit.citationId}" references unknown sourceBlockId "${cit.sourceBlockId}".`,
      });
    } else if (expectedOrder !== cit.sourceOrder) {
      linkageStatus = 'ordering-violation';
      issues.push({
        code: 'ordering-violation',
        severity: 'error',
        entryId: cit.citationId,
        sourceBlockId: cit.sourceBlockId,
        message: `Citation "${cit.citationId}" sourceOrder ${cit.sourceOrder} does not match block ${cit.sourceBlockId} order ${expectedOrder}.`,
      });
    } else if (cit.targetBookmarkId) {
      referencedBookmarkIds.add(cit.targetBookmarkId);
      const targetCount = bookmarkCounts.get(cit.targetBookmarkId) ?? 0;
      if (targetCount === 0) {
        linkageStatus = 'dangling-reference';
        issues.push({
          code: 'dangling-citation-target',
          severity: 'error',
          entryId: cit.citationId,
          sourceBlockId: cit.sourceBlockId,
          message: `Citation "${cit.citationId}" targets missing bookmark "${cit.targetBookmarkId}".`,
        });
      } else if (targetCount > 1) {
        linkageStatus = 'ambiguous-target';
        issues.push({
          code: 'duplicate-bookmark-id',
          severity: 'error',
          entryId: cit.citationId,
          sourceBlockId: cit.sourceBlockId,
          message: `Citation "${cit.citationId}" targets ambiguous duplicate bookmark "${cit.targetBookmarkId}".`,
        });
      }
    }

    entries.push({
      id: cit.citationId,
      kind: 'citation',
      sourceBlockId: cit.sourceBlockId,
      sourceOrder: cit.sourceOrder,
      targetId: cit.targetBookmarkId ?? null,
      anchorUtf16: cit.anchorUtf16 ?? null,
      anchorCodePoint: cit.anchorCodePoint ?? null,
      displayText: cit.displayText ?? null,
      sourcePath: cit.sourcePath ?? `word/document.xml/${cit.sourceBlockId}/citation[${cit.citationId}]`,
      linkageStatus,
    });
  }
}

function integrateNoteEntriesAndIssues(
  ledger: DocxContentLedger,
  entries: BookmarkMapEntry[],
  issues: BookmarkSidecarIssue[],
): void {
  const notePrep = prepareDocxNotePlacement(ledger);
  for (const ref of notePrep.references) {
    const linkageStatus: BookmarkLinkageStatus =
      !ref.source.anchorValid
        ? 'dangling-reference'
        : ref.resolution === 'resolved'
          ? 'resolved'
          : ref.resolution === 'missing-note'
            ? 'missing-target'
            : 'ambiguous-target';

    entries.push({
      id: `${ref.kind}:${ref.noteId}:${ref.source.blockId}:${ref.source.anchorUtf16}`,
      kind: ref.kind,
      sourceBlockId: ref.source.blockId,
      sourceOrder: ref.source.blockOrder,
      targetId: `${ref.kind}:${ref.noteId}`,
      anchorUtf16: ref.source.anchorUtf16,
      anchorCodePoint: ref.source.anchorCodePoint,
      displayText: ref.noteText,
      sourcePath: ref.source.sourcePath,
      linkageStatus,
    });
  }

  for (const issue of notePrep.issues) {
    if (issue.code === 'missing-note-definition') {
      issues.push({
        code: 'missing-note-definition',
        severity: 'error',
        entryId: `${issue.kind}:${issue.noteId}`,
        sourceBlockId: null,
        message: `${issue.kind} #${issue.noteId} referenced at ${issue.sourcePath} has no definition.`,
      });
    } else if (issue.code === 'ambiguous-note-definition') {
      issues.push({
        code: 'ambiguous-note-definition',
        severity: 'error',
        entryId: `${issue.kind}:${issue.noteId}`,
        sourceBlockId: null,
        message: `${issue.kind} #${issue.noteId} has duplicate/ambiguous definitions.`,
      });
    } else if (issue.code === 'unlinked-note-definition') {
      issues.push({
        code: 'unlinked-note-definition',
        severity: 'warning',
        entryId: `${issue.kind}:${issue.noteId}`,
        sourceBlockId: null,
        message: `${issue.kind} #${issue.noteId} definition is unlinked in document body.`,
      });
    } else if (issue.code === 'invalid-note-anchor') {
      issues.push({
        code: 'invalid-anchor-offset',
        severity: 'error',
        entryId: `${issue.kind}:${issue.noteId}`,
        sourceBlockId: null,
        message: `${issue.kind} #${issue.noteId} has invalid anchor offset at ${issue.sourcePath}.`,
      });
    }
  }
}

/**
 * Builds a deterministic `FW-03-004` bookmark-map sidecar tracking DOCX
 * bookmarks, citations, footnotes, endnotes, and hyperlink anchors ->
 * `sourceBlockId` and linkage status. Fails closed on duplicate IDs, dangling
 * references, missing source blocks, and round-trip ordering violations.
 */
export function buildBookmarkMapSidecar(
  input: BuildBookmarkMapSidecarInput,
): BookmarkMapSidecar {
  const { ledger } = input;
  const sourceBlockOrder = ledger.blocks.map((b) => b.id);
  const blockOrderById = new Map<string, number>();
  for (const b of ledger.blocks) {
    blockOrderById.set(b.id, b.sourceOrder);
  }

  const entries: BookmarkMapEntry[] = [];
  const issues: BookmarkSidecarIssue[] = [];

  // 1. Validate source block ordering (and optional expected round-trip order).
  validateSourceBlockOrdering(ledger, sourceBlockOrder, input.expectedSourceBlockOrder, issues);

  // 2. Register explicit bookmarks and check duplicates & target block existence.
  const bookmarks = input.bookmarks ?? [];
  const bookmarkCounts = countIds(bookmarks, (bm) => bm.bookmarkId);
  const referencedBookmarkIds = new Set<string>();
  registerExplicitBookmarks(bookmarks, bookmarkCounts, blockOrderById, entries, issues);

  // 3. Collect field references (REF / HYPERLINK \l anchor) from ledger paragraphs.
  collectFieldAnchorEntries(ledger, bookmarkCounts, referencedBookmarkIds, entries, issues);

  // 4. Register explicit citations and check duplicates & dangling targets.
  registerExplicitCitations(
    input.citations ?? [],
    blockOrderById,
    bookmarkCounts,
    referencedBookmarkIds,
    entries,
    issues,
  );

  // Mark unreferenced bookmarks (non-fatal warning so no bookmark is silently dropped).
  for (const entry of entries) {
    if (entry.kind === 'bookmark' && entry.linkageStatus === 'resolved' && !referencedBookmarkIds.has(entry.id)) {
      entry.linkageStatus = 'unreferenced';
    }
  }

  // 5. Integrate footnotes & endnotes using existing prepareDocxNotePlacement.
  integrateNoteEntriesAndIssues(ledger, entries, issues);

  entries.sort((a, b) => a.sourceOrder - b.sourceOrder || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  const withoutHash: Omit<BookmarkMapSidecar, 'integritySha256'> = {
    format: 'folioweave-bookmark-map-sidecar',
    contractId: 'FW-03-004',
    version: 1,
    sourceSha256: ledger.source.sha256,
    sourceBlockOrder,
    valid: errorCount === 0,
    entries,
    issues,
    summary: {
      bookmarksCount: entries.filter((e) => e.kind === 'bookmark').length,
      citationsCount: entries.filter((e) => e.kind === 'citation').length,
      footnotesCount: entries.filter((e) => e.kind === 'footnote').length,
      endnotesCount: entries.filter((e) => e.kind === 'endnote').length,
      hyperlinkAnchorsCount: entries.filter((e) => e.kind === 'hyperlink-anchor').length,
      errorCount,
      warningCount,
    },
  };

  return BookmarkMapSidecarSchema.parse({
    ...withoutHash,
    integritySha256: computeSidecarIntegrityHash(withoutHash),
  });
}

/**
 * Verifies the SHA-256 integrity hash of a `BookmarkMapSidecar`.
 */
export function verifyBookmarkMapSidecarIntegrity(sidecar: BookmarkMapSidecar): boolean {
  const { integritySha256, ...rest } = sidecar;
  return computeSidecarIntegrityHash(rest) === integritySha256;
}

/**
 * Fail-closed guard requiring a valid `FW-03-004` bookmark-map sidecar with
 * intact SHA-256 hash and zero error-severity linkage/ordering violations.
 */
export function assertBookmarkMapSidecarValid(sidecar: BookmarkMapSidecar): void {
  if (!verifyBookmarkMapSidecarIntegrity(sidecar)) {
    throw new Error('BOOKMARK_SIDECAR_INTEGRITY_MISMATCH: integritySha256 does not match sidecar payload.');
  }
  const errors = sidecar.issues.filter((i) => i.severity === 'error');
  if (!sidecar.valid || errors.length > 0) {
    throw new Error(
      `BOOKMARK_SIDECAR_INVALID: ${errors.map((e) => `${e.code}(${e.entryId})`).join(', ')}`,
    );
  }
}
