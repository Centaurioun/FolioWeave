import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import {
  assertXmlSafeNoEntities,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import type { DocxContentLedger } from './content-ledger.ts';
import { decodeXmlEntities } from './xml-entities.ts';

export const RevisionEditorialPolicySchema = z.enum([
  'preserve-original',
  'reject-unapproved-rewrite',
  'review-required',
]);

export type RevisionEditorialPolicy = z.infer<typeof RevisionEditorialPolicySchema>;

export const ConflictRecordSchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    'unaccepted-insertion',
    'unaccepted-deletion',
    'overlapping-revisions',
    'comment-attached',
    'unapproved-prose-rewrite',
  ]),
  sourceBlockId: z.string().min(1),
  author: z.string().nullable(),
  date: z.string().nullable(),
  revisionId: z.string().nullable(),
  originalTextSnippet: z.string(),
  proposedTextSnippet: z.string().nullable(),
  resolution: z.enum(['preserved-pending-human-review', 'rejected-unapproved-rewrite']),
  reason: z.string().min(1),
});

export type ConflictRecord = z.infer<typeof ConflictRecordSchema>;

export const CommentSummarySchema = z.object({
  id: z.string().min(1),
  author: z.string().nullable(),
  date: z.string().nullable(),
  text: z.string(),
});

export type CommentSummary = z.infer<typeof CommentSummarySchema>;

export const RevisionConflictReportSchema = z.object({
  format: z.literal('folioweave-revision-conflict-report'),
  contractId: z.literal('FW-2.5.1'),
  version: z.literal(1),
  policy: RevisionEditorialPolicySchema,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  originalTextSha256: z.string().regex(/^[a-f0-9]{64}$/),
  hasUnacceptedRevisions: z.boolean(),
  hasComments: z.boolean(),
  silentlyFlattened: z.literal(false),
  autoAppliedToProse: z.literal(false),
  policyDecision: z.enum(['preserved-original', 'review-required', 'rejected-unapproved-rewrite']),
  summary: z.object({
    insertionsCount: z.number().int().nonnegative(),
    deletionsCount: z.number().int().nonnegative(),
    commentsCount: z.number().int().nonnegative(),
    conflictsCount: z.number().int().nonnegative(),
  }),
  comments: z.array(CommentSummarySchema),
  conflicts: z.array(ConflictRecordSchema),
  integritySha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type RevisionConflictReport = z.infer<typeof RevisionConflictReportSchema>;

export interface InspectTrackedChangesAndConflictsInput {
  ledger: DocxContentLedger;
  sourceDocxBytes?: Buffer;
  policy?: RevisionEditorialPolicy;
  /** Optional candidate text to guard against unapproved prose flattening/rewrites. */
  candidateParagraphs?: string[];
  humanApproved?: boolean;
}

const DOCX_ZIP_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'DOCX',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500,
  maxCompressionRatio: 120,
};

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  trimValues: false,
  parseTagValue: false,
});

type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getTagName(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

function getLocalName(tagName: string): string {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

function getChildren(node: XmlNode): XmlNode[] {
  const name = getTagName(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

function getAttr(node: XmlNode, localName: string): string | null {
  for (const [key, value] of Object.entries(node[':@'] ?? {})) {
    if (key === `@_${localName}` || key.endsWith(`:${localName}`)) {
      return String(value);
    }
  }
  return null;
}

function collectText(nodes: XmlNode[]): string {
  let out = '';
  for (const node of nodes) {
    const name = getTagName(node);
    if (!name) continue;
    const local = getLocalName(name);
    if (local === 't') {
      for (const child of getChildren(node)) {
        if ('#text' in child) out += decodeXmlEntities(String(child['#text'] ?? ''));
      }
    } else if (local === 'tab') {
      out += '\t';
    } else if (local === 'br' || local === 'cr') {
      out += '\n';
    } else {
      out += collectText(getChildren(node));
    }
  }
  return out;
}

async function scanDocxComments(sourceDocxBytes: Buffer): Promise<CommentSummary[]> {
  const archive = await loadAndValidateZipArchive(sourceDocxBytes, DOCX_ZIP_LIMITS);
  const commentsEntry = archive.entries.get('word/comments.xml');
  if (!commentsEntry) return [];
  const xml = commentsEntry.buffer.toString('utf8');
  assertXmlSafeNoEntities(xml, 'word/comments.xml');

  const roots = xmlParser.parse(xml) as XmlNode[];
  const results: CommentSummary[] = [];
  for (const root of roots) {
    if (getLocalName(getTagName(root) ?? '') !== 'comments') continue;
    for (const child of getChildren(root)) {
      if (getLocalName(getTagName(child) ?? '') !== 'comment') continue;
      const rawAuthor = getAttr(child, 'author');
      results.push({
        id: getAttr(child, 'id') ?? `comment-${results.length + 1}`,
        author: rawAuthor === null ? null : decodeXmlEntities(rawAuthor),
        date: getAttr(child, 'date'),
        text: collectText(getChildren(child)),
      });
    }
  }
  return results;
}

/**
 * Inspects tracked changes, comments, and prose-rewrite conflicts without ever
 * silently flattening or applying unaccepted revisions over authored editorial prose.
 */
export async function inspectTrackedChangesAndConflicts(
  input: InspectTrackedChangesAndConflictsInput,
): Promise<RevisionConflictReport> {
  const policy: RevisionEditorialPolicy = input.policy ?? 'preserve-original';
  const { ledger, sourceDocxBytes, candidateParagraphs, humanApproved } = input;

  if (sourceDocxBytes) {
    const actualSha = sha256Hex(sourceDocxBytes);
    if (actualSha !== ledger.source.sha256) {
      throw new Error(
        `REVISION_SOURCE_HASH_MISMATCH: sourceDocxBytes (${actualSha}) !== ledger.source.sha256 (${ledger.source.sha256}).`,
      );
    }
  }

  const originalParagraphs = ledger.blocks.map((b) => b.text);
  const originalTextSha256 = sha256Hex(originalParagraphs.join('\n'));

  const conflicts: ConflictRecord[] = [];
  let insertionsCount = 0;
  let deletionsCount = 0;

  for (const block of ledger.blocks) {
    const hasIns = block.revisions.some((r) => r.kind === 'insertion');
    const hasDel = block.revisions.some((r) => r.kind === 'deletion');

    for (let i = 0; i < block.revisions.length; i++) {
      const rev = block.revisions[i]!;
      if (rev.kind === 'insertion') insertionsCount++;
      else deletionsCount++;

      conflicts.push({
        id: `rev:${block.id}:${i}`,
        kind: rev.kind === 'insertion' ? 'unaccepted-insertion' : 'unaccepted-deletion',
        sourceBlockId: block.id,
        author: rev.author,
        date: rev.date,
        revisionId: rev.revisionId,
        originalTextSnippet: block.text.slice(0, 120),
        proposedTextSnippet: rev.text.slice(0, 120),
        resolution: 'preserved-pending-human-review',
        reason: `Unaccepted ${rev.kind} preserved as conflict record; original editorial prose not silently flattened.`,
      });
    }

    if (hasIns && hasDel) {
      conflicts.push({
        id: `overlap:${block.id}`,
        kind: 'overlapping-revisions',
        sourceBlockId: block.id,
        author: null,
        date: null,
        revisionId: null,
        originalTextSnippet: block.text.slice(0, 120),
        proposedTextSnippet: null,
        resolution: 'preserved-pending-human-review',
        reason: `Block ${block.id} contains both unaccepted insertions and deletions; explicit human editorial resolution required.`,
      });
    }
  }

  const comments = sourceDocxBytes ? await scanDocxComments(sourceDocxBytes) : [];
  for (const comment of comments) {
    conflicts.push({
      id: `comment:${comment.id}`,
      kind: 'comment-attached',
      sourceBlockId: 'document',
      author: comment.author,
      date: comment.date,
      revisionId: comment.id,
      originalTextSnippet: '',
      proposedTextSnippet: comment.text.slice(0, 120),
      resolution: 'preserved-pending-human-review',
      reason: `Editorial comment #${comment.id} preserved without altering source prose.`,
    });
  }

  let hasUnapprovedRewrite = false;
  if (candidateParagraphs !== undefined && !humanApproved) {
    const countMismatch = candidateParagraphs.length !== originalParagraphs.length;
    if (countMismatch) {
      hasUnapprovedRewrite = true;
      conflicts.push({
        id: 'rewrite:block-count',
        kind: 'unapproved-prose-rewrite',
        sourceBlockId: 'document',
        author: null,
        date: null,
        revisionId: null,
        originalTextSnippet: `blocks=${originalParagraphs.length}`,
        proposedTextSnippet: `blocks=${candidateParagraphs.length}`,
        resolution: 'rejected-unapproved-rewrite',
        reason: 'Candidate paragraph count differs from preserved original without human approval.',
      });
    } else {
      for (let i = 0; i < originalParagraphs.length; i++) {
        if (candidateParagraphs[i] !== originalParagraphs[i]) {
          hasUnapprovedRewrite = true;
          conflicts.push({
            id: `rewrite:${ledger.blocks[i]!.id}`,
            kind: 'unapproved-prose-rewrite',
            sourceBlockId: ledger.blocks[i]!.id,
            author: null,
            date: null,
            revisionId: null,
            originalTextSnippet: originalParagraphs[i]!.slice(0, 120),
            proposedTextSnippet: candidateParagraphs[i]!.slice(0, 120),
            resolution: 'rejected-unapproved-rewrite',
            reason: `Unapproved text change detected in ${ledger.blocks[i]!.id}; rejected to protect authored editorial prose.`,
          });
        }
      }
    }
  }

  const hasUnacceptedRevisions = insertionsCount > 0 || deletionsCount > 0;
  const hasComments = comments.length > 0;

  let policyDecision: RevisionConflictReport['policyDecision'] = 'preserved-original';
  if (hasUnapprovedRewrite && policy === 'reject-unapproved-rewrite') {
    policyDecision = 'rejected-unapproved-rewrite';
  } else if (hasUnapprovedRewrite) {
    policyDecision = 'rejected-unapproved-rewrite';
  } else if (hasUnacceptedRevisions || hasComments) {
    policyDecision = policy === 'preserve-original' ? 'preserved-original' : 'review-required';
  }

  const withoutHash: Omit<RevisionConflictReport, 'integritySha256'> = {
    format: 'folioweave-revision-conflict-report',
    contractId: 'FW-2.5.1',
    version: 1,
    policy,
    sourceSha256: ledger.source.sha256,
    originalTextSha256,
    hasUnacceptedRevisions,
    hasComments,
    silentlyFlattened: false,
    autoAppliedToProse: false,
    policyDecision,
    summary: {
      insertionsCount,
      deletionsCount,
      commentsCount: comments.length,
      conflictsCount: conflicts.length,
    },
    comments,
    conflicts,
  };

  return RevisionConflictReportSchema.parse({
    ...withoutHash,
    integritySha256: sha256Hex(JSON.stringify(withoutHash)),
  });
}

/**
 * Fail-closed guard: throws if any unapproved prose rewrite was detected.
 */
export function assertNoUnapprovedRevisionRewrite(report: RevisionConflictReport): void {
  const rewrites = report.conflicts.filter((c) => c.kind === 'unapproved-prose-rewrite');
  if (report.policyDecision === 'rejected-unapproved-rewrite' || rewrites.length > 0) {
    throw new Error(
      `REVISION_POLICY_VIOLATION: rejected unapproved prose rewrite in ${rewrites.map((r) => r.sourceBlockId).join(', ')}.`,
    );
  }
}
