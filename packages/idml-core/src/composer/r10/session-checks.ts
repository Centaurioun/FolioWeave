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
  if (request.text !== undefined && request.paragraphs !== undefined) {
    throw new Error('Provide either text or paragraphs, not both.');
  }
  if (request.text === undefined && request.paragraphs === undefined) {
    throw new Error('Missing required Story composition input.');
  }
  const inputParagraphs = request.paragraphs ?? [request.text!];
  if (!Array.isArray(inputParagraphs) || inputParagraphs.length === 0) {
    throw new Error('Paragraphs must be a non-empty ordered array.');
  }
  const paragraphs = inputParagraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!request.paragraphStyleId) {
        throw new Error('paragraphStyleId is required when paragraphs are strings.');
      }
      return {
        text: item,
        paragraphStyleId: request.paragraphStyleId,
        characterStyleId: request.characterStyleId,
      };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) {
      throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    }
    if ('runs' in item && (item as { runs?: unknown }).runs !== undefined) {
      throw new Error('Partial multi-run formatting is not supported by the offline Story composer.');
    }
    const characterRuns = item.characterRuns?.map((run) => ({
      text: run.text,
      ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
    }));
    if (
      characterRuns &&
      (characterRuns.length === 0 ||
        characterRuns.some(
          (run) =>
            typeof run.text !== 'string' ||
            (run.characterStyleId !== undefined &&
              (typeof run.characterStyleId !== 'string' || run.characterStyleId.trim().length === 0)),
        ) ||
        characterRuns.map((run) => run.text).join('') !== item.text)
    ) {
      throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
    }
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? request.characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
    };
  });
  if (paragraphs.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return paragraphs;
}

export function validateComposeStoriesRequest(request: ComposeIdmlStoriesRequest): string[] {
  if (
    !request ||
    !Buffer.isBuffer(request.source) ||
    !Array.isArray(request.replacements) ||
    request.replacements.length === 0
  ) {
    throw new Error('At least one Story replacement is required.');
  }
  const ids = request.replacements.map((item) => item?.storyId);
  if (
    ids.some(
      (id) =>
        typeof id !== 'string' ||
        !id ||
        id.includes('/') ||
        id.includes('\\') ||
        id.includes('\0'),
    ) ||
    new Set(ids).size !== ids.length
  ) {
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
    if (
      paragraph.characterStyleId &&
      !sourceSession.characterStyleIds.has(paragraph.characterStyleId)
    ) {
      throw new Error(
        `Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`,
      );
    }
    for (const run of paragraph.characterRuns ?? []) {
      if (run.characterStyleId && !sourceSession.characterStyleIds.has(run.characterStyleId)) {
        throw new Error(
          `Character style ID does not resolve to a document character style: ${run.characterStyleId}`,
        );
      }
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
