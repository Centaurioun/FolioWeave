import crypto from 'node:crypto';
import {
  inspectIdmlArchiveSession,
  type ValidatedArchiveSession,
} from '../../index.ts';
import type {
  ComposeIdmlParagraph,
  ComposeIdmlStoriesRequest,
  ComposeIdmlStoryRequest,
} from './types.ts';
import { normalizeComposedParagraphs } from '../story-xml-structured.ts';

export interface ValidatedStoryReplacementTarget {
  filePath: string;
  sourceBuffer: Buffer;
  paragraphs: ComposeIdmlParagraph[];
}

function sha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Normalize and validate single-story or batch paragraph inputs without mutating
 * caller text, preserving exact validation order and error messages.
 */
export function normalizeParagraphs(
  request: Pick<ComposeIdmlStoryRequest, 'text' | 'paragraphs' | 'paragraphStyleId' | 'characterStyleId'>,
): ComposeIdmlParagraph[] {
  return normalizeComposedParagraphs(request);
}

function isUnsafeStoryId(id: unknown): boolean {
  if (typeof id !== 'string' || !id) return true;
  return id.includes('/') || id.includes('\\') || id.includes('\0');
}

export function validateComposeStoriesRequest(request: ComposeIdmlStoriesRequest): string[] {
  const hasReplacements =
    Boolean(request) &&
    Buffer.isBuffer(request.source) &&
    Array.isArray(request.replacements) &&
    request.replacements.length > 0;
  if (!hasReplacements) {
    throw new Error('At least one Story replacement is required.');
  }
  const ids = request.replacements.map((item) => item?.storyId);
  if (ids.some(isUnsafeStoryId) || new Set(ids).size !== ids.length) {
    throw new Error('Duplicate or unsafe Story target.');
  }
  return ids;
}

export async function resolveSourceArchiveSession(
  request: ComposeIdmlStoriesRequest,
): Promise<ValidatedArchiveSession> {
  if (request.sourceSession) {
    if (request.sourceSession.sha256 !== sha256(request.source)) {
      throw new Error(
        'ARCHIVE_SESSION_SHA256_MISMATCH: Provided sourceSession does not match source buffer.',
      );
    }
    return request.sourceSession;
  }
  return inspectIdmlArchiveSession(request.source, {
    fileId: 'batch-source',
    fileName: 'source.idml',
  });
}

function assertCharacterStyleId(
  styleId: string | undefined,
  validCharacterStyles: ReadonlySet<string>,
): void {
  if (styleId && !validCharacterStyles.has(styleId)) {
    throw new Error(`Character style ID does not resolve to a document character style: ${styleId}`);
  }
}

function validateParagraphStyleBindings(
  paragraphs: ComposeIdmlParagraph[],
  sourceSession: ValidatedArchiveSession,
): void {
  for (const paragraph of paragraphs) {
    if (!sourceSession.paragraphStyleIds.has(paragraph.paragraphStyleId)) {
      throw new Error(
        `Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`,
      );
    }
    assertCharacterStyleId(paragraph.characterStyleId, sourceSession.characterStyleIds);
    for (const run of paragraph.characterRuns ?? []) {
      assertCharacterStyleId(run.characterStyleId, sourceSession.characterStyleIds);
    }
  }
}

export function validateStoryReplacementTarget(
  replacement: ComposeIdmlStoriesRequest['replacements'][number],
  sourceSession: ValidatedArchiveSession,
  seenTargetPaths: ReadonlyMap<string, Buffer>,
): ValidatedStoryReplacementTarget {
  const matches = sourceSession.storiesById.get(replacement.storyId) ?? [];
  if (matches.length !== 1) {
    throw new Error(`Target Story is missing or ambiguous: ${replacement.storyId}`);
  }
  const target = matches[0]!;
  if (
    !target.isActive ||
    target.storyContext !== 'document-active' ||
    target.editSafety !== 'safe-editable'
  ) {
    throw new Error(
      `Target Story is not an active editable document Story (${target.storyId}/${target.storyContext}/${target.editSafety}).`,
    );
  }

  const paragraphs = normalizeParagraphs({
    paragraphs: replacement.paragraphs,
    paragraphStyleId: replacement.paragraphStyleId,
    characterStyleId: replacement.characterStyleId,
  });
  validateParagraphStyleBindings(paragraphs, sourceSession);

  const entry = sourceSession.entries.get(target.filePath);
  if (!entry) {
    throw new Error(`Target Story package entry is missing: ${replacement.storyId}`);
  }
  if (seenTargetPaths.has(target.filePath)) {
    throw new Error(`Multiple target identities resolve to one Story entry: ${target.filePath}`);
  }

  return {
    filePath: target.filePath,
    sourceBuffer: entry.buffer,
    paragraphs,
  };
}
