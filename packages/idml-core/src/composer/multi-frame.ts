import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  inspectIdmlArchiveSession,
  type ValidatedArchiveSession,
} from '../index.ts';
import type { OverflowLayoutResult } from '../../../story-flow/src/overflow-layout.ts';
import { resolveCanonicalIdmlStyleId, rewriteStoryXml } from './index.ts';
import {
  allocateMultiFrameSlots,
  collectTargetSpreadPaths,
  planSpreadMutations,
  validateFrameChainInputs,
  verifyOutputFrameChain,
} from './r09/frame-chain.ts';
import {
  resolveOverflowFrameSpecs,
  resolveOverflowParagraphs,
  validateOverflowLayoutBinding,
} from './r09/overflow-binding.ts';
import type {
  AllocateMultiFrameSlotsInput,
  ComposeFromOverflowLayoutOptions,
  ComposeMultiFrameFromOverflowLayoutResult,
  ComposeMultiFrameIdmlRequest,
  ComposeMultiFrameIdmlResult,
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  OverflowLayoutExpectedBinding,
  ReconstructedOverflowBlock,
} from './r09/types.ts';
import {
  buildNewSpreadXml,
  extractStoryParagraphsFromXml,
  normalizeParagraphs,
  registerSpreadsInDesignMap,
  updateSpreadXml,
  verifyStoryRoundTrip,
} from './r09/xml-emission.ts';

/**
 * Deterministic multi-frame / multi-page IDML thread composer (Phase A, Ruling 09).
 *
 * Unlike `composeIdmlStories` (which strictly forbids adding entries or changing
 * `referencedByFrameIds`), `composeMultiFrameIdmlPackage` can:
 * - link existing and newly generated `TextFrame` elements into a single
 *   reciprocal `PreviousTextFrame` / `NextTextFrame` chain,
 * - append new `Spreads/Spread_*.xml` files with `Page` + `TextFrame` elements,
 * - register every new spread in `designmap.xml` via `<idPkg:Spread src="..."/>`,
 * - verify allowlisted package diffs, byte-identical `Resources/Styles.xml`,
 *   style-ID preservation, collision-free `Self` IDs, unambiguous page resolution,
 *   and exact Unicode codepoint round-trip extraction.
 *
 * All outputs remain honestly classified as `approximate-structural-idml`
 * (`nativeLayoutVerified: false`, `overset: 'not-measured'`).
 */

const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

export type {
  AllocateMultiFrameSlotsInput,
  ComposeFromOverflowLayoutOptions,
  ComposeMultiFrameFromOverflowLayoutResult,
  ComposeMultiFrameIdmlRequest,
  ComposeMultiFrameIdmlResult,
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  OverflowLayoutExpectedBinding,
  ReconstructedOverflowBlock,
};

export {
  allocateMultiFrameSlots,
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
};

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Compose a multi-frame / multi-page IDML package with reciprocal
 * `PreviousTextFrame` / `NextTextFrame` links across 1..N spreads/pages.
 *
 * Strictly verifies:
 * - collision-free `Self` IDs for generated `Spread`, `Page`, and `TextFrame` elements,
 * - `designmap.xml` registers every new `Spreads/Spread_*.xml`,
 * - allowlisted package entry diff (no unexpected additions, removals, or modifications),
 * - `Resources/Styles.xml` byte-identical,
 * - zero silent `AppliedParagraphStyle` / `AppliedCharacterStyle` substitution,
 * - exact Unicode codepoint preservation across Story XML round-trip,
 * - deterministic ZIP output (sorted entries, pinned DOS date, `createFolders: false`),
 * - independent re-inspection via `inspectIdmlBuffer` confirming unique page resolution
 *   and a cycle-free reciprocal thread chain.
 */
function resolveMultiFrameCharacterStyleId(
  styleId: string | undefined,
  validCharacterStyles: ReadonlySet<string>,
): string | undefined {
  if (styleId === undefined) return undefined;
  const canonical = resolveCanonicalIdmlStyleId(styleId, validCharacterStyles);
  if (canonical === null) {
    throw new Error(`Character style ID does not resolve to a document character style: ${styleId}`);
  }
  return canonical;
}

function resolveParagraphStyles(
  sourceSession: ValidatedArchiveSession,
  paragraphs: ReturnType<typeof normalizeParagraphs>,
): ReturnType<typeof normalizeParagraphs> {
  return paragraphs.map((paragraph) => {
    const canonicalParagraphStyleId = resolveCanonicalIdmlStyleId(
      paragraph.paragraphStyleId,
      sourceSession.paragraphStyleIds,
    );
    if (canonicalParagraphStyleId === null) {
      throw new Error(
        `Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`,
      );
    }
    const canonicalCharacterStyleId = resolveMultiFrameCharacterStyleId(
      paragraph.characterStyleId,
      sourceSession.characterStyleIds,
    );
    const resolvedRuns = paragraph.characterRuns?.map((run) => {
      const canonicalRunStyleId = resolveMultiFrameCharacterStyleId(
        run.characterStyleId,
        sourceSession.characterStyleIds,
      );
      return canonicalRunStyleId !== undefined
        ? { ...run, characterStyleId: canonicalRunStyleId }
        : run;
    });
    return {
      ...paragraph,
      paragraphStyleId: canonicalParagraphStyleId,
      ...(canonicalCharacterStyleId !== undefined ? { characterStyleId: canonicalCharacterStyleId } : {}),
      ...(resolvedRuns !== undefined ? { characterRuns: resolvedRuns } : {}),
    };
  });
}

function buildReplacementEntries(
  sourceEntries: ValidatedArchiveSession['entries'],
  storyFilePath: string,
  updatedStoryBuf: Buffer,
  addedSpreadPaths: readonly string[],
  updatedDesignMapXml: string,
  domVersion: string,
  spreadMutations: ReturnType<typeof planSpreadMutations>
): { replacementEntries: Map<string, Buffer>; allowedModifiedPaths: Set<string> } {
  const replacementEntries = new Map<string, Buffer>();
  const allowedModifiedPaths = new Set<string>([storyFilePath]);
  replacementEntries.set(storyFilePath, updatedStoryBuf);

  if (addedSpreadPaths.length > 0) {
    allowedModifiedPaths.add('designmap.xml');
    replacementEntries.set('designmap.xml', Buffer.from(updatedDesignMapXml, 'utf8'));
  }

  for (const mut of spreadMutations.values()) {
    if (mut.existingPath !== null) {
      const srcSpread = sourceEntries.get(mut.existingPath);
      if (!srcSpread) {
        throw new Error(`Existing spread entry missing from archive: ${mut.existingPath}`);
      }
      const xml = updateSpreadXml(
        srcSpread.buffer.toString('utf8'),
        mut.updates,
        [...mut.newPages.values()],
        mut.newFrames
      );
      replacementEntries.set(mut.existingPath, Buffer.from(xml, 'utf8'));
      allowedModifiedPaths.add(mut.existingPath);
    } else {
      const spreadPath = `Spreads/Spread_${mut.spreadId}.xml`;
      const xml = buildNewSpreadXml(
        mut.spreadId,
        domVersion,
        [...mut.newPages.values()],
        mut.newFrames
      );
      replacementEntries.set(spreadPath, Buffer.from(xml, 'utf8'));
    }
  }

  return { replacementEntries, allowedModifiedPaths };
}

async function assembleDeterministicIdmlZip(
  sourceEntries: ValidatedArchiveSession['entries'],
  replacementEntries: ReadonlyMap<string, Buffer>,
  addedSpreadPaths: readonly string[]
): Promise<Buffer> {
  const allEntries = new Map<string, Buffer>();
  for (const [entryPath, entry] of sourceEntries) {
    allEntries.set(entryPath, replacementEntries.get(entryPath) ?? entry.buffer);
  }
  for (const addedPath of addedSpreadPaths) {
    allEntries.set(addedPath, replacementEntries.get(addedPath)!);
  }

  const ordered = [...allEntries.entries()].sort(([a], [b]) =>
    a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b, 'en')
  );
  if (ordered[0]?.[0] !== 'mimetype') {
    throw new Error('IDML mimetype entry is missing.');
  }

  const zip = new JSZip();
  for (const [entryPath, data] of ordered) {
    zip.file(entryPath, data, {
      compression: entryPath === 'mimetype' ? 'STORE' : 'DEFLATE',
      date: deterministicZipDate,
      createFolders: false,
    });
  }
  return zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

function verifyOutputArchiveAllowlist(
  sourceEntries: ValidatedArchiveSession['entries'],
  outputEntries: ValidatedArchiveSession['entries'],
  replacementEntries: ReadonlyMap<string, Buffer>,
  allowedModifiedPaths: ReadonlySet<string>,
  addedSpreadPaths: readonly string[]
): string[] {
  const addedSpreadSet = new Set(addedSpreadPaths);
  const modifiedPaths: string[] = [];

  for (const [entryPath, entry] of sourceEntries) {
    const outEntry = outputEntries.get(entryPath);
    if (!outEntry) {
      throw new Error(`Output package entry was removed: ${entryPath}`);
    }
    if (!outEntry.buffer.equals(entry.buffer)) {
      if (!allowedModifiedPaths.has(entryPath)) {
        throw new Error(`Untouched IDML package entry changed: ${entryPath}`);
      }
      if (!outEntry.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Modified entry failed byte-level verification: ${entryPath}`);
      }
      modifiedPaths.push(entryPath);
    }
  }
  for (const entryPath of outputEntries.keys()) {
    if (!sourceEntries.has(entryPath)) {
      if (!addedSpreadSet.has(entryPath)) {
        throw new Error(`Disallowed output package entry was added: ${entryPath}`);
      }
      if (!outputEntries.get(entryPath)!.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Added spread entry failed byte-level verification: ${entryPath}`);
      }
    }
  }
  if (sourceEntries.has('Resources/Styles.xml')) {
    const beforeStyles = sourceEntries.get('Resources/Styles.xml')!.buffer;
    const afterStyles = outputEntries.get('Resources/Styles.xml')!.buffer;
    if (!beforeStyles.equals(afterStyles)) {
      throw new Error('TYPOGRAPHY_MUTATION_FORBIDDEN: Resources/Styles.xml was modified.');
    }
  }

  return modifiedPaths;
}

export async function composeMultiFrameIdmlPackage(
  request: ComposeMultiFrameIdmlRequest
): Promise<ComposeMultiFrameIdmlResult> {
  if (!request || !Buffer.isBuffer(request.source)) {
    throw new Error('A source IDML Buffer is required.');
  }
  const seenFrameIds = validateFrameChainInputs(request.storyId, request.frames);

  const sourceSession = await inspectIdmlArchiveSession(request.source, {
    fileId: 'multiframe-source',
    fileName: 'source.idml',
  });
  const sourceEntries = sourceSession.entries;
  for (const frame of request.frames) {
    const undeclaredSpreadPath = `Spreads/Spread_${frame.spreadId}.xml`;
    if (!sourceSession.spreadsById.has(frame.spreadId) && sourceEntries.has(undeclaredSpreadPath)) {
      throw new Error(
        `Target spread "${undeclaredSpreadPath}" is not registered via <idPkg:Spread src="..."/> in designmap.xml.`
      );
    }
  }

  const storyMatches = sourceSession.storiesById.get(request.storyId) ?? [];
  if (storyMatches.length !== 1) {
    throw new Error(`Target Story is missing or ambiguous: ${request.storyId}`);
  }
  const targetStory = storyMatches[0]!;
  if (
    !targetStory.isActive ||
    targetStory.storyContext !== 'document-active' ||
    targetStory.editSafety !== 'safe-editable'
  ) {
    throw new Error(
      `Target Story is not an active editable document Story (${targetStory.storyId}/${targetStory.storyContext}/${targetStory.editSafety}).`
    );
  }

  const normalizedParagraphs = normalizeParagraphs(
    request.paragraphs,
    request.paragraphStyleId,
    request.characterStyleId
  );
  const paragraphs = resolveParagraphStyles(sourceSession, normalizedParagraphs);

  const spreadMutations = planSpreadMutations(
    sourceSession,
    targetStory,
    request.storyId,
    request.frames,
    seenFrameIds
  );

  // Build updated Story XML using the existing AST-safe rewriter.
  const storyEntry = sourceEntries.get(targetStory.filePath);
  if (!storyEntry) {
    throw new Error(`Target Story package entry is missing: ${targetStory.filePath}`);
  }
  const updatedStoryXml = rewriteStoryXml(storyEntry.buffer.toString('utf8'), paragraphs, {
    canonicalStyleIds: true,
  });
  const updatedStoryBuf = Buffer.from(updatedStoryXml, 'utf8');

  // Verify Story XML round-trip preserves exact paragraph count, text, and style IDs.
  const extractedParagraphs = verifyStoryRoundTrip(updatedStoryXml, paragraphs);

  // Prepare designmap.xml update for newly added spreads and verify existing target spreads are registered.
  const { addedSpreadPaths, existingTargetSpreadPaths } = collectTargetSpreadPaths(
    spreadMutations,
    sourceEntries
  );

  const designMapEntry = sourceEntries.get('designmap.xml');
  if (!designMapEntry) {
    throw new Error('designmap.xml entry is missing from source IDML archive.');
  }
  const { xml: updatedDesignMapXml, domVersion } = registerSpreadsInDesignMap(
    designMapEntry.buffer.toString('utf8'),
    addedSpreadPaths,
    existingTargetSpreadPaths
  );

  const { replacementEntries, allowedModifiedPaths } = buildReplacementEntries(
    sourceEntries,
    targetStory.filePath,
    updatedStoryBuf,
    addedSpreadPaths,
    updatedDesignMapXml,
    domVersion,
    spreadMutations
  );

  const output = await assembleDeterministicIdmlZip(
    sourceEntries,
    replacementEntries,
    addedSpreadPaths
  );

  // Strict allowlist verification + independent structural re-inspection in a single decompression pass.
  const outputSession = await inspectIdmlArchiveSession(output, {
    fileId: 'multiframe-output',
    fileName: 'composed-multiframe.idml',
  });
  const modifiedPaths = verifyOutputArchiveAllowlist(
    sourceEntries,
    outputSession.entries,
    replacementEntries,
    allowedModifiedPaths,
    addedSpreadPaths
  );

  const expectedOrderedIds = request.frames.map((f) => f.frameId);
  const { pageIds, spreadIds } = verifyOutputFrameChain(
    outputSession,
    request.storyId,
    expectedOrderedIds
  );

  const extractedText = extractedParagraphs.map((p) => p.text).join('\n');
  modifiedPaths.sort((a, b) => a.localeCompare(b, 'en'));

  return {
    buffer: output,
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
    changedStoryId: request.storyId,
    orderedFrameIds: expectedOrderedIds,
    pageIds,
    spreadIds,
    addedSpreadPaths,
    modifiedPaths,
    extractedParagraphs,
    extractedText,
    extractedTextSha256: sha256(extractedText),
    storyFlowStatus: 'verified-structural-chain',
    warnings: [
      'Structural validation only; native InDesign layout and overset were not measured.',
    ],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}

/**
 * Compose a multi-frame / multi-page IDML package directly from a verified
 * `OverflowLayoutResult`, binding `storyId`, `orderedFrameIds`, `pageIndex`,
 * `boundsPt` (`GeometricBounds`), `typographyHash`, and exact source block text
 * without allowing silent caller drift or override.
 */
export async function composeMultiFrameIdmlFromOverflowLayout(
  sourceIdmlBuffer: Buffer,
  overflowLayout: OverflowLayoutResult,
  options: ComposeFromOverflowLayoutOptions
): Promise<ComposeMultiFrameFromOverflowLayoutResult> {
  if (!Buffer.isBuffer(sourceIdmlBuffer)) {
    throw new Error('A source IDML Buffer is required.');
  }
  if (!options || typeof options !== 'object') {
    throw new Error('ComposeFromOverflowLayoutOptions is required.');
  }

  // R11-01: Always hash the actual sourceIdmlBuffer bytes before any XML/ZIP mutation.
  // Never trust caller-supplied expectedSourceDocumentSha256 as proof of buffer identity.
  const actualSourceSha256 = sha256(sourceIdmlBuffer);
  if (
    options.expectedSourceDocumentSha256 !== undefined &&
    options.expectedSourceDocumentSha256 !== actualSourceSha256
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller expectedSourceDocumentSha256 "${options.expectedSourceDocumentSha256}" does not match actual sourceIdmlBuffer SHA-256 "${actualSourceSha256}".`
    );
  }

  const candidateSourceSha = overflowLayout?.binding?.sourceDocumentSha256;
  if (typeof candidateSourceSha !== 'string' || !/^[a-f0-9]{64}$/.test(candidateSourceSha)) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: overflowLayout.binding.sourceDocumentSha256 is required (64-character lowercase hex SHA-256) for protected IDML composition.'
    );
  }
  if (candidateSourceSha !== actualSourceSha256) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: overflowLayout.binding.sourceDocumentSha256 "${candidateSourceSha}" does not match actual sourceIdmlBuffer SHA-256 "${actualSourceSha256}".`
    );
  }

  const { layout, blocks, binding } = validateOverflowLayoutBinding(overflowLayout, {
    ...options,
    expectedSourceDocumentSha256: actualSourceSha256,
  });

  // Reject any caller-supplied conflict with the verified solver result.
  if (options.storyId !== undefined && options.storyId !== layout.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller storyId "${options.storyId}" conflicts with solver storyId "${layout.storyId}".`
    );
  }
  if (options.orderedFrameIds !== undefined) {
    if (
      options.orderedFrameIds.length !== binding.orderedFrameIds.length ||
      options.orderedFrameIds.some((id, idx) => id !== binding.orderedFrameIds[idx])
    ) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Caller orderedFrameIds [${options.orderedFrameIds.join(', ')}] conflicts with solver orderedFrameIds [${binding.orderedFrameIds.join(', ')}].`
      );
    }
  }

  const frameSpecs = resolveOverflowFrameSpecs(layout, options);
  const paragraphs = resolveOverflowParagraphs(blocks, options);

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdmlBuffer,
    storyId: layout.storyId,
    paragraphs,
    paragraphStyleId: options.paragraphStyleId,
    characterStyleId: options.characterStyleId,
    frames: frameSpecs,
  });

  return {
    ...composed,
    binding,
  };
}
