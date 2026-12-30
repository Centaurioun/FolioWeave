import crypto from 'node:crypto';
import JSZip from 'jszip';
import { assertXmlSafeNoEntities } from '../xml-security-gate.ts';
import { inspectIdmlArchiveSession } from '../index.ts';
import type {
  OverflowLayoutBinding,
  OverflowLayoutResult,
} from '../../../story-flow/src/overflow-layout.ts';
import {
  rewriteStoryXml,
  type ComposeIdmlParagraph,
} from './index.ts';
import { assertSafeId } from './r09/frame-chain.ts';
import { buildNativeFrameGeometry } from './r09/geometry.ts';
import { validateOverflowLayoutBinding } from './r09/overflow-binding.ts';
import type {
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  NativeFrameGeometry,
  OrderedXmlNode,
} from './r09/types.ts';
import {
  buildNewSpreadXml,
  buildPageNode,
  buildTextFrameNode,
  extractStoryParagraphsFromXml,
  normalizeParagraphs,
  registerSpreadsInDesignMap,
  updateSpreadXml,
} from './r09/xml-emission.ts';

const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');
const NEW_SPREAD_PATH_REGEX = /^Spreads\/Spread_[A-Za-z0-9._-]+\.xml$/;

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function extractTableRowsFromXmlNode(input: {
  contentNode: OrderedXmlNode;
  contentTag: string;
  getOrderedChildren: (node: OrderedXmlNode, tag: string) => OrderedXmlNode[];
  getOrderedTagName: (node: OrderedXmlNode) => string | null;
  getLocalName: (tag: string) => string;
  unescapeXmlEntities: (value: string) => string;
}): { tableRows: string[][]; tableFlattened: string } {
  const {
    contentNode,
    contentTag,
    getOrderedChildren,
    getOrderedTagName,
    getLocalName,
    unescapeXmlEntities,
  } = input;
  const rowsByIndex = new Map<number, Array<{ col: number; text: string }>>();
  for (const tblChild of getOrderedChildren(contentNode, contentTag)) {
    const tblChildTag = getOrderedTagName(tblChild);
    if (!tblChildTag || getLocalName(tblChildTag) !== 'Cell') continue;
    const cellName = tblChild[':@']?.['@_Name'] ?? '0:0';
    const [colRaw, rowRaw] = cellName.split(':');
    const colIdx = Number.parseInt(colRaw ?? '0', 10) || 0;
    const rowIdx = Number.parseInt(rowRaw ?? '0', 10) || 0;
    const cellTexts: string[] = [];
    for (const cellPsr of getOrderedChildren(tblChild, tblChildTag)) {
      const cellPsrTag = getOrderedTagName(cellPsr);
      if (!cellPsrTag || getLocalName(cellPsrTag) !== 'ParagraphStyleRange') continue;
      let cellParaText = '';
      for (const cellCsr of getOrderedChildren(cellPsr, cellPsrTag)) {
        const cellCsrTag = getOrderedTagName(cellCsr);
        if (!cellCsrTag || getLocalName(cellCsrTag) !== 'CharacterStyleRange') continue;
        for (const cellContent of getOrderedChildren(cellCsr, cellCsrTag)) {
          const cellContentTag = getOrderedTagName(cellContent);
          if (!cellContentTag || getLocalName(cellContentTag) !== 'Content') continue;
          for (const inner of getOrderedChildren(cellContent, cellContentTag)) {
            if ('#text' in inner && typeof inner['#text'] === 'string') {
              cellParaText += unescapeXmlEntities(inner['#text']);
            }
          }
        }
      }
      cellTexts.push(cellParaText);
    }
    const bucket = rowsByIndex.get(rowIdx) ?? [];
    bucket.push({ col: colIdx, text: cellTexts.join(' / ') });
    rowsByIndex.set(rowIdx, bucket);
  }
  const sortedRowIndices = [...rowsByIndex.keys()].sort((a, b) => a - b);
  const tableRows = sortedRowIndices.map((rIdx) =>
    (rowsByIndex.get(rIdx) ?? [])
      .sort((a, b) => a.col - b.col)
      .map((entry) => entry.text)
  );
  const tableFlattened = tableRows.map((row) => row.join(' | ')).join('\u2028');
  return { tableRows, tableFlattened };
}

export interface ComposeMultiArticleStoryInput {
  storyId: string;
  layout: OverflowLayoutResult;
  paragraphs: Array<string | ComposeIdmlParagraph>;
  paragraphStyleId?: string;
  characterStyleId?: string;
  expectedPlanRevision?: number;
}

export interface ComposeMultiArticleOverflowIdmlRequest {
  source: Buffer;
  stories: ComposeMultiArticleStoryInput[];
  allowStructuredTablesAndEndnotes?: boolean;
}

export interface ComposeMultiArticleStoryResult {
  storyId: string;
  orderedFrameIds: string[];
  pageIds: string[];
  spreadIds: string[];
  extractedParagraphs: Array<{
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns?: ComposeIdmlParagraph['characterRuns'];
    tableRows?: string[][];
  }>;
  extractedText: string;
  extractedTextSha256: string;
  binding: OverflowLayoutBinding;
}

export interface ComposeMultiArticleOverflowIdmlResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryIds: string[];
  stories: ComposeMultiArticleStoryResult[];
  addedSpreadPaths: string[];
  modifiedPaths: string[];
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

/**
 * Compose multiple disjoint stories in a single pass with shared spread/page
 * allocation, collision-free Self IDs, preserved table/endnote Story XML,
 * byte-identical `Resources/Styles.xml`, and independent structural QC.
 */
export async function composeMultiArticleOverflowIdmlPackage(
  request: ComposeMultiArticleOverflowIdmlRequest
): Promise<ComposeMultiArticleOverflowIdmlResult> {
  if (!Buffer.isBuffer(request.source)) {
    throw new Error('A source IDML Buffer is required.');
  }
  if (!Array.isArray(request.stories) || request.stories.length === 0) {
    throw new Error('stories must be a non-empty ordered array.');
  }

  const actualSourceSha256 = sha256(request.source);
  const seenStoryIds = new Set<string>();
  for (const item of request.stories) {
    assertSafeId(item.storyId, 'Story');
    if (seenStoryIds.has(item.storyId)) {
      throw new Error(`Duplicate target Story ID in multi-article composition: ${item.storyId}`);
    }
    seenStoryIds.add(item.storyId);
  }

  const sourceSession = await inspectIdmlArchiveSession(request.source, {
    fileId: 'multiarticle-source',
    fileName: 'source.idml',
  });
  const sourceEntries = sourceSession.entries;
  if (sourceSession.duplicateSpreadPageIds.size > 0) {
    const duplicatePageId = sourceSession.duplicateSpreadPageIds.values().next().value!;
    throw new Error(`Duplicate Page ID in source IDML: ${duplicatePageId}`);
  }

  const existingFramesById = sourceSession.textFramesById;
  const existingSpreadsById = sourceSession.spreadsById;
  const existingPagesById = sourceSession.pagesById;
  const pageTransformsById = sourceSession.spreadPageTransforms;

  interface SpreadMutation {
    spreadId: string;
    existingPath: string | null;
    updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string; geometry: NativeFrameGeometry | null }>;
    newPages: Map<string, OrderedXmlNode>;
    newFrames: OrderedXmlNode[];
  }
  const spreadMutations = new Map<string, SpreadMutation>();
  const getOrCreateSpreadMutation = (spreadId: string): SpreadMutation => {
    let mut = spreadMutations.get(spreadId);
    if (!mut) {
      const existingSpread = existingSpreadsById.get(spreadId);
      if (existingSpread && existingSpread.spreadType !== 'document-spread') {
        throw new Error(`Cannot place document frames on non-document spread: ${spreadId}`);
      }
      mut = {
        spreadId,
        existingPath: existingSpread?.filePath ?? null,
        updates: [],
        newPages: new Map(),
        newFrames: [],
      };
      spreadMutations.set(spreadId, mut);
    }
    return mut;
  };

  const globalSeenFrameIds = new Set<string>();
  const addedPageIds = new Set<string>();
  const replacementEntries = new Map<string, Buffer>();
  const allowedModifiedPaths = new Set<string>();

  const perStoryPrepared: Array<{
    storyId: string;
    storyFilePath: string;
    binding: OverflowLayoutBinding;
    frameSpecs: MultiFrameSlotSpec[];
    paragraphs: ComposeIdmlParagraph[];
    extractedParagraphs: ReturnType<typeof extractStoryParagraphsFromXml>;
    hasStructuredTable: boolean;
  }> = [];

  for (const item of request.stories) {
    const candidateSourceSha = item.layout?.binding?.sourceDocumentSha256;
    if (candidateSourceSha !== actualSourceSha256) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" sourceDocumentSha256 mismatch.`
      );
    }
    const { layout, blocks, binding } = validateOverflowLayoutBinding(item.layout, {
      expectedStoryId: item.storyId,
      expectedSourceDocumentSha256: actualSourceSha256,
      ...(item.expectedPlanRevision !== undefined ? { expectedPlanRevision: item.expectedPlanRevision } : {}),
    });

    const normalizedParagraphs = normalizeParagraphs(
      item.paragraphs,
      item.paragraphStyleId,
      item.characterStyleId
    );
    if (normalizedParagraphs.length !== blocks.length) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" paragraph count (${normalizedParagraphs.length}) !== solver block count (${blocks.length}).`
      );
    }
    for (let i = 0; i < normalizedParagraphs.length; i++) {
      if (normalizedParagraphs[i]!.text !== blocks[i]!.text) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" paragraph[${i}] text conflicts with solver block "${blocks[i]!.sourceBlockId}".`
        );
      }
    }

    const matchingStories = sourceSession.storiesById.get(item.storyId) ?? [];
    if (matchingStories.length !== 1) {
      throw new Error(`Target Story ID not found or ambiguous in source IDML: ${item.storyId}`);
    }
    const targetStory = matchingStories[0]!;
    if (!targetStory.isActive || targetStory.storyContext !== 'document-active' || targetStory.editSafety !== 'safe-editable') {
      throw new Error(`Target Story "${item.storyId}" is not active and safe-editable.`);
    }

    for (const paragraph of normalizedParagraphs) {
      if (!sourceSession.paragraphStyleIds.has(paragraph.paragraphStyleId)) {
        throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
      }
      if (paragraph.characterStyleId && !sourceSession.characterStyleIds.has(paragraph.characterStyleId)) {
        throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
      }
      for (const run of paragraph.characterRuns ?? []) {
        if (run.characterStyleId && !sourceSession.characterStyleIds.has(run.characterStyleId)) {
          throw new Error(`Character style ID does not resolve to a document character style: ${run.characterStyleId}`);
        }
      }
    }

    const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));
    const frameSpecs: MultiFrameSlotSpec[] = layout.frameAssignments.map((assignment, idx) => {
      const geomBounds: GeometricBoundsTuple | undefined =
        assignment.isGenerated && assignment.boundsPt
          ? [assignment.boundsPt.top, assignment.boundsPt.left, assignment.boundsPt.bottom, assignment.boundsPt.right]
          : undefined;
      if (assignment.isGenerated && !geomBounds) {
        throw new Error(`OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`);
      }
      const genPage = generatedPagesById.get(assignment.pageId);
      const pageBounds: GeometricBoundsTuple | undefined = genPage
        ? [0, 0, genPage.heightPt, genPage.widthPt]
        : undefined;
      return {
        frameId: assignment.frameId,
        spreadId: assignment.spreadId,
        pageId: assignment.pageId,
        pageName: String(assignment.pageIndex + 1),
        ...(geomBounds ? { geometricBounds: geomBounds } : {}),
        ...(pageBounds ? { pageBounds } : {}),
        itemTransform: '1 0 0 1 0 0',
        columnCount: assignment.capacity.columnCount,
        name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
      };
    });

    const storyFrameIdSet = new Set<string>();
    for (const slot of frameSpecs) {
      assertSafeId(slot.frameId, 'TextFrame');
      assertSafeId(slot.spreadId, 'Spread');
      assertSafeId(slot.pageId, 'Page');
      if (globalSeenFrameIds.has(slot.frameId)) {
        throw new Error(`Duplicate or colliding TextFrame ID across multi-article issue: ${slot.frameId}`);
      }
      globalSeenFrameIds.add(slot.frameId);
      storyFrameIdSet.add(slot.frameId);
    }

    for (const existingRefId of targetStory.referencedByFrameIds) {
      if (!storyFrameIdSet.has(existingRefId)) {
        throw new Error(
          `Existing frame "${existingRefId}" owned by Story "${item.storyId}" is missing from the requested frame chain.`
        );
      }
    }

    for (let i = 0; i < frameSpecs.length; i++) {
      const slot = frameSpecs[i]!;
      const prevFrameId = i === 0 ? 'n' : frameSpecs[i - 1]!.frameId;
      const nextFrameId = i === frameSpecs.length - 1 ? 'n' : frameSpecs[i + 1]!.frameId;
      const existingFrame = existingFramesById.get(slot.frameId);
      const mut = getOrCreateSpreadMutation(slot.spreadId);

      if (existingFrame) {
        if (existingFrame.parentStoryId !== item.storyId) {
          throw new Error(
            `TextFrame "${slot.frameId}" belongs to a different Story ("${existingFrame.parentStoryId ?? 'none'}").`
          );
        }
        if (existingFrame.spreadId !== slot.spreadId) {
          throw new Error(
            `Existing TextFrame "${slot.frameId}" belongs to spread "${existingFrame.spreadId}", not "${slot.spreadId}".`
          );
        }
        if (existingFrame.nestingDepth > 0) {
          throw new Error(`TextFrame "${slot.frameId}" is nested; geometry rewrite is unsupported for grouped frames.`);
        }
        const pageTransform = pageTransformsById.get(slot.pageId);
        if (slot.geometricBounds && !pageTransform) {
          throw new Error(`Existing Page "${slot.pageId}" is missing a source ItemTransform.`);
        }
        mut.updates.push({
          frameId: slot.frameId,
          prevFrameId,
          nextFrameId,
          geometry: slot.geometricBounds ? buildNativeFrameGeometry(slot, pageTransform) : null,
        });
      } else {
        if (!slot.geometricBounds) {
          throw new Error(`New TextFrame "${slot.frameId}" requires geometricBounds.`);
        }
        const existingPage = existingPagesById.get(slot.pageId);
        if (existingPage) {
          if (existingPage.spreadId !== slot.spreadId) {
            throw new Error(`Page "${slot.pageId}" already exists on spread "${existingPage.spreadId}", not "${slot.spreadId}".`);
          }
        } else if (!addedPageIds.has(slot.pageId)) {
          if (!slot.pageBounds) {
            throw new Error(`New Page "${slot.pageId}" requires pageBounds.`);
          }
          mut.newPages.set(slot.pageId, buildPageNode(slot));
          addedPageIds.add(slot.pageId);
        } else if (!mut.newPages.has(slot.pageId)) {
          throw new Error(`New Page "${slot.pageId}" collided across multiple spreads.`);
        }
        const pageTransform = pageTransformsById.get(slot.pageId) ?? '1 0 0 1 0 0';
        mut.newFrames.push(buildTextFrameNode(slot, item.storyId, prevFrameId, nextFrameId, pageTransform));
      }
    }

    const storyEntry = sourceEntries.get(targetStory.filePath);
    if (!storyEntry) {
      throw new Error(`Target Story package entry is missing: ${targetStory.filePath}`);
    }
    const updatedStoryXml = rewriteStoryXml(storyEntry.buffer.toString('utf8'), normalizedParagraphs);
    assertXmlSafeNoEntities(updatedStoryXml, targetStory.filePath);
    const extractedParagraphs = extractStoryParagraphsFromXml(updatedStoryXml);
    if (extractedParagraphs.length !== normalizedParagraphs.length) {
      throw new Error(
        `Story "${item.storyId}" round-trip paragraph count mismatch: expected ${normalizedParagraphs.length}, got ${extractedParagraphs.length}.`
      );
    }
    for (let i = 0; i < normalizedParagraphs.length; i++) {
      const expectedText = normalizedParagraphs[i]!.text.replace(/\r\n?|\n/g, '\u2028');
      if (extractedParagraphs[i]!.text !== expectedText) {
        throw new Error(`Story "${item.storyId}" round-trip text mismatch at paragraph ${i}.`);
      }
      if (extractedParagraphs[i]!.paragraphStyleId !== normalizedParagraphs[i]!.paragraphStyleId) {
        throw new Error(`Story "${item.storyId}" paragraph style mismatch at paragraph ${i}.`);
      }
    }

    replacementEntries.set(targetStory.filePath, Buffer.from(updatedStoryXml, 'utf8'));
    allowedModifiedPaths.add(targetStory.filePath);

    perStoryPrepared.push({
      storyId: item.storyId,
      storyFilePath: targetStory.filePath,
      binding,
      frameSpecs,
      paragraphs: normalizedParagraphs,
      extractedParagraphs,
      hasStructuredTable: normalizedParagraphs.some((p) => Boolean(p.table && p.table.rows.length > 0)),
    });
  }

  // Register newly added spreads in designmap.xml
  const addedSpreadPaths: string[] = [];
  const existingTargetSpreadPaths: string[] = [];
  for (const mut of spreadMutations.values()) {
    if (mut.existingPath === null) {
      const spreadPath = `Spreads/Spread_${mut.spreadId}.xml`;
      if (!NEW_SPREAD_PATH_REGEX.test(spreadPath)) {
        throw new Error(`Unsafe generated spread path: ${spreadPath}`);
      }
      if (sourceEntries.has(spreadPath)) {
        throw new Error(`Generated spread path collides with existing archive entry: ${spreadPath}`);
      }
      addedSpreadPaths.push(spreadPath);
    } else {
      existingTargetSpreadPaths.push(mut.existingPath);
    }
  }
  addedSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));
  existingTargetSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));

  const designMapEntry = sourceEntries.get('designmap.xml');
  if (!designMapEntry) {
    throw new Error('designmap.xml entry is missing from source IDML archive.');
  }
  const { xml: updatedDesignMapXml, domVersion } = registerSpreadsInDesignMap(
    designMapEntry.buffer.toString('utf8'),
    addedSpreadPaths,
    existingTargetSpreadPaths
  );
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
  const output = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  // Independent structural re-inspection & byte-identical Resources/Styles.xml verification
  const outputSession = await inspectIdmlArchiveSession(output, {
    fileId: 'multiarticle-output',
    fileName: 'composed-multiarticle.idml',
  });
  const addedSpreadSet = new Set(addedSpreadPaths);
  const modifiedPaths: string[] = [];

  for (const [entryPath, entry] of sourceEntries) {
    const outEntry = outputSession.entries.get(entryPath);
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
  for (const entryPath of outputSession.entries.keys()) {
    if (!sourceEntries.has(entryPath)) {
      if (!addedSpreadSet.has(entryPath)) {
        throw new Error(`Disallowed output package entry was added: ${entryPath}`);
      }
      if (!outputSession.entries.get(entryPath)!.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Added spread entry failed byte-level verification: ${entryPath}`);
      }
    }
  }
  if (sourceEntries.has('Resources/Styles.xml')) {
    const beforeStyles = sourceEntries.get('Resources/Styles.xml')!.buffer;
    const afterStyles = outputSession.entries.get('Resources/Styles.xml')!.buffer;
    if (!beforeStyles.equals(afterStyles)) {
      throw new Error('TYPOGRAPHY_MUTATION_FORBIDDEN: Resources/Styles.xml was modified.');
    }
  }

  const outFrameById = outputSession.textFramesById;
  const storyResults: ComposeMultiArticleStoryResult[] = [];

  for (const prepared of perStoryPrepared) {
    const afterStoryMatches = outputSession.storiesById.get(prepared.storyId) ?? [];
    const outStory = afterStoryMatches[0];
    const allowedTableOnly =
      Boolean(request.allowStructuredTablesAndEndnotes) &&
      prepared.hasStructuredTable &&
      outStory !== undefined &&
      outStory.unsupportedConstructs.every((c) => c === 'Table');
    if (
      afterStoryMatches.length !== 1 ||
      !outStory ||
      !outStory.isActive ||
      outStory.storyContext !== 'document-active' ||
      (outStory.editSafety !== 'safe-editable' && !allowedTableOnly)
    ) {
      throw new Error(`Output Story failed independent structural reinspection: ${prepared.storyId}`);
    }

    const expectedOrderedIds = prepared.frameSpecs.map((f) => f.frameId);
    const pageIdSet = new Set<string>();
    const spreadIdSet = new Set<string>();
    for (let i = 0; i < expectedOrderedIds.length; i++) {
      const frameId = expectedOrderedIds[i]!;
      const expectedPrev = i === 0 ? null : expectedOrderedIds[i - 1]!;
      const expectedNext = i === expectedOrderedIds.length - 1 ? null : expectedOrderedIds[i + 1]!;
      const tf = outFrameById.get(frameId);
      if (!tf) {
        throw new Error(`Output frame missing from reinspection: ${frameId}`);
      }
      if (tf.parentStoryId !== prepared.storyId || !tf.isVisible) {
        throw new Error(`Output frame "${frameId}" failed ownership or visibility check.`);
      }
      if (tf.previousFrameId !== expectedPrev || tf.nextFrameId !== expectedNext) {
        throw new Error(
          `Output frame "${frameId}" link mismatch: expected (${expectedPrev}, ${expectedNext}), got (${tf.previousFrameId}, ${tf.nextFrameId}).`
        );
      }
      if (!tf.pageId || tf.geometry?.pageAssignment?.status === 'ambiguous') {
        throw new Error(`Output frame "${frameId}" failed unambiguous page resolution.`);
      }
      pageIdSet.add(tf.pageId);
      spreadIdSet.add(tf.spreadId);
    }

    const extractedText = prepared.extractedParagraphs.map((p) => p.text).join('\n');
    storyResults.push({
      storyId: prepared.storyId,
      orderedFrameIds: expectedOrderedIds,
      pageIds: [...pageIdSet],
      spreadIds: [...spreadIdSet],
      extractedParagraphs: prepared.extractedParagraphs,
      extractedText,
      extractedTextSha256: sha256(extractedText),
      binding: prepared.binding,
    });
  }

  modifiedPaths.sort((a, b) => a.localeCompare(b, 'en'));

  return {
    buffer: output,
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
    changedStoryIds: perStoryPrepared.map((p) => p.storyId),
    stories: storyResults,
    addedSpreadPaths,
    modifiedPaths,
    warnings: [
      'Structural validation only; native InDesign layout and overset were not measured.',
    ],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}
