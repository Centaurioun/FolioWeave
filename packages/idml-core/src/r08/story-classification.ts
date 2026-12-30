import type {
  IdmlStoryRecord,
  IdmlTextFrameRecord,
  IdmlValidationFinding,
  ZipManifestEntry,
} from '../../../contracts/src/index.ts';
import { analyzeStoryXml } from '../composer/index.ts';
import type { AddFindingFn, StoryReferenceMaps } from './shared.ts';

export interface ClassifiedStoriesResult {
  readonly stories: IdmlStoryRecord[];
  readonly storyMap: Map<string, IdmlStoryRecord>;
}

function parseStoryXmlSafely(
  xmlText: string,
  entryPath: string,
  prevalidated?: boolean,
): ReturnType<typeof analyzeStoryXml> {
  try {
    return analyzeStoryXml(xmlText, entryPath, { prevalidated });
  } catch (err) {
    const message = (err as Error).message;
    if (message.includes('GUVENLIK_IHLALI_XXE')) {
      throw err;
    }
    throw new Error(`XML_AYRISTIRMA_HATASI: "${entryPath}" ayrıştırılamadı (${message}).`);
  }
}

function resolveStoryContext(
  isActive: boolean,
  hasDocFrames: boolean,
  hasMasterFrames: boolean,
): IdmlStoryRecord['storyContext'] {
  if (isActive) return 'document-active';
  if (hasDocFrames) return 'hidden-only';
  if (hasMasterFrames) return 'master-spread-only';
  return 'orphan';
}

function reportStoryContextFinding(input: {
  storyContext: IdmlStoryRecord['storyContext'];
  storyId: string;
  entryPath: string;
  referencedOnMasterSpreadIds: readonly string[];
  addFinding: AddFindingFn;
}): void {
  const { storyContext, storyId, entryPath, referencedOnMasterSpreadIds, addFinding } = input;
  if (storyContext === 'master-spread-only') {
    addFinding(
      'warning',
      'MASTER_SPREAD_ONLY_STORY',
      `Öykü (Self="${storyId}") yalnızca MasterSpread (${referencedOnMasterSpreadIds.join(', ')}) kalıp çerçeveleri tarafından referans alınıyor; belge sayfası makale hedefi olarak kullanılamaz.`,
      storyId,
      entryPath,
    );
  } else if (storyContext === 'hidden-only') {
    addFinding(
      'warning',
      'HIDDEN_STORY_REFERENCE',
      `Öykü (${storyId}) yalnızca gizli belge çerçevelerinde referans alınıyor; düzenleme hedefi olarak kullanılamaz.`,
      storyId,
      entryPath,
    );
  } else if (storyContext === 'orphan') {
    addFinding(
      'warning',
      'ORPHAN_STORY',
      `Öykü (Self="${storyId}") arşivde mevcut ancak belge yayılımındaki hiçbir TextFrame tarafından referans alınmıyor (yetim öykü). Düzenleme işlemlerinde hedef alınmamalıdır.`,
      storyId,
      entryPath,
    );
  }
}

function buildClassifiedStoryRecord(
  entryPath: string,
  analysis: NonNullable<ReturnType<typeof analyzeStoryXml>>,
  storyReferences: StoryReferenceMaps,
  addFinding: AddFindingFn,
): IdmlStoryRecord {
  const {
    storyId,
    storyTitle,
    fullText,
    paragraphRangeCount,
    paragraphMarkCount,
    appliedParagraphStyles,
    appliedCharacterStyles,
    unsupportedConstructs,
  } = analysis;

  const words = fullText ? fullText.split(/\s+/).filter(Boolean) : [];
  const referencedByFrameIds = Array.from(storyReferences.docStoryToFramesMap.get(storyId) ?? []);
  const referencedOnSpreadIds = Array.from(storyReferences.docStoryToSpreadsMap.get(storyId) ?? []);
  const referencedByMasterFrameIds = Array.from(storyReferences.masterStoryToFramesMap.get(storyId) ?? []);
  const referencedOnMasterSpreadIds = Array.from(storyReferences.masterStoryToSpreadsMap.get(storyId) ?? []);

  // A Story is active for document editorial operations ONLY if referenced on a document-spread
  const isActive = (storyReferences.visibleDocStoryToFramesMap.get(storyId)?.size ?? 0) > 0;
  const storyContext = resolveStoryContext(
    isActive,
    referencedByFrameIds.length > 0,
    referencedByMasterFrameIds.length > 0,
  );
  reportStoryContextFinding({ storyContext, storyId, entryPath, referencedOnMasterSpreadIds, addFinding });

  for (const construct of unsupportedConstructs) {
    addFinding(
      'warning',
      'UNSUPPORTED_CONSTRUCT',
      `Öykü (${storyId}) içinde karmaşık/desteklenmeyen InDesign yapısı tespit edildi: ${construct}. Otomatik öykü değiştirme için salt-okunur (unsupported-read-only) olarak işaretlendi.`,
      storyId,
      entryPath,
    );
  }

  const editSafety: IdmlStoryRecord['editSafety'] =
    !isActive || unsupportedConstructs.length > 0 ? 'unsupported-read-only' : 'safe-editable';

  return {
    storyId,
    filePath: entryPath,
    storyTitle,
    characterCount: fullText.length,
    wordCount: words.length,
    paragraphCount: paragraphRangeCount === 0 ? 0 : paragraphMarkCount + 1,
    sampleExcerpt: fullText.slice(0, 260),
    appliedParagraphStyles,
    appliedCharacterStyles,
    referencedByFrameIds,
    referencedOnSpreadIds,
    referencedByMasterFrameIds,
    referencedOnMasterSpreadIds,
    isActive,
    storyContext,
    editSafety,
    unsupportedConstructs,
  };
}

export function classifyIdmlStories(params: {
  zipManifest: readonly ZipManifestEntry[];
  rawFiles: ReadonlyMap<string, string>;
  decodedXmlEntries?: ReadonlyMap<string, string>;
  storyReferences: StoryReferenceMaps;
  addFinding: AddFindingFn;
}): ClassifiedStoriesResult {
  const { zipManifest, rawFiles, decodedXmlEntries, storyReferences, addFinding } = params;
  const stories: IdmlStoryRecord[] = [];
  const storyMap = new Map<string, IdmlStoryRecord>();

  for (const entry of zipManifest) {
    if (entry.category !== 'story') continue;
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;
    const analysis = parseStoryXmlSafely(xmlText, entry.path, decodedXmlEntries?.has(entry.path));
    if (!analysis) continue;
    const record = buildClassifiedStoryRecord(entry.path, analysis, storyReferences, addFinding);
    stories.push(record);
    storyMap.set(record.storyId, record);
  }

  return { stories, storyMap };
}

function recordStoryThreadError(
  storiesWithThreadErrors: Set<string>,
  firstStoryId: string | null | undefined,
  secondStoryId?: string | null,
): void {
  if (firstStoryId) storiesWithThreadErrors.add(firstStoryId);
  if (secondStoryId) storiesWithThreadErrors.add(secondStoryId);
}

function appendTargetSource(
  targetToSources: Map<string, string[]>,
  targetId: string,
  sourceId: string,
): void {
  const list = targetToSources.get(targetId) ?? [];
  list.push(sourceId);
  targetToSources.set(targetId, list);
}

function validateNextFrameLink(params: {
  tf: IdmlTextFrameRecord;
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storiesWithThreadErrors: Set<string>;
  nextTargetToSources: Map<string, string[]>;
  addFinding: AddFindingFn;
}): void {
  const { tf, frameById, storiesWithThreadErrors, nextTargetToSources, addFinding } = params;
  if (!tf.nextFrameId) return;

  const nextFrame = frameById.get(tf.nextFrameId);
  if (!nextFrame) {
    recordStoryThreadError(storiesWithThreadErrors, tf.parentStoryId);
    addFinding(
      'error',
      'BROKEN_THREAD_LINK',
      `TextFrame (${tf.frameId}) mevcut olmayan bir NextTextFrame ("${tf.nextFrameId}") çerçevesine işaret ediyor.`,
      tf.frameId,
      tf.spreadId,
    );
    return;
  }

  appendTargetSource(nextTargetToSources, tf.nextFrameId, tf.frameId);

  if (nextFrame.previousFrameId !== tf.frameId) {
    recordStoryThreadError(storiesWithThreadErrors, tf.parentStoryId, nextFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `TextFrame (${tf.frameId}) NextTextFrame olarak "${tf.nextFrameId}" gösteriyor, ancak "${tf.nextFrameId}" PreviousTextFrame olarak "${nextFrame.previousFrameId ?? 'n'}" gösteriyor.`,
      tf.frameId,
      tf.spreadId,
    );
  }

  if (tf.parentStoryId !== nextFrame.parentStoryId) {
    recordStoryThreadError(storiesWithThreadErrors, tf.parentStoryId, nextFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `Zincirli TextFrame çifti (${tf.frameId} -> ${nextFrame.frameId}) farklı ParentStory kimliklerine sahip ("${tf.parentStoryId}" vs "${nextFrame.parentStoryId}").`,
      tf.frameId,
      tf.spreadId,
    );
  }
}

function validatePreviousFrameLink(params: {
  tf: IdmlTextFrameRecord;
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storiesWithThreadErrors: Set<string>;
  prevTargetToSources: Map<string, string[]>;
  addFinding: AddFindingFn;
}): void {
  const { tf, frameById, storiesWithThreadErrors, prevTargetToSources, addFinding } = params;
  if (!tf.previousFrameId) return;

  const prevFrame = frameById.get(tf.previousFrameId);
  if (!prevFrame) {
    recordStoryThreadError(storiesWithThreadErrors, tf.parentStoryId);
    addFinding(
      'error',
      'BROKEN_THREAD_LINK',
      `TextFrame (${tf.frameId}) mevcut olmayan bir PreviousTextFrame ("${tf.previousFrameId}") çerçevesine işaret ediyor.`,
      tf.frameId,
      tf.spreadId,
    );
    return;
  }

  appendTargetSource(prevTargetToSources, tf.previousFrameId, tf.frameId);

  if (prevFrame.nextFrameId !== tf.frameId) {
    recordStoryThreadError(storiesWithThreadErrors, tf.parentStoryId, prevFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `TextFrame (${tf.frameId}) PreviousTextFrame olarak "${tf.previousFrameId}" gösteriyor, ancak "${tf.previousFrameId}" NextTextFrame olarak "${prevFrame.nextFrameId ?? 'n'}" gösteriyor.`,
      tf.frameId,
      tf.spreadId,
    );
  }
}

function validateFrameReferencesAndLinks(params: {
  textFrames: IdmlTextFrameRecord[];
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storyMap: ReadonlyMap<string, IdmlStoryRecord>;
  storiesWithThreadErrors: Set<string>;
  storiesWithNestedOrAmbiguousFrames: Set<string>;
  nextTargetToSources: Map<string, string[]>;
  prevTargetToSources: Map<string, string[]>;
  addFinding: AddFindingFn;
}): void {
  const {
    textFrames,
    frameById,
    storyMap,
    storiesWithThreadErrors,
    storiesWithNestedOrAmbiguousFrames,
    nextTargetToSources,
    prevTargetToSources,
    addFinding,
  } = params;

  for (const tf of textFrames) {
    if (tf.parentStoryId) {
      tf.parentStoryResolved = storyMap.has(tf.parentStoryId);
      if (!tf.parentStoryResolved) {
        addFinding(
          'error',
          'DANGLING_PARENT_STORY',
          `TextFrame (${tf.frameId}) mevcut olmayan bir ParentStory ("${tf.parentStoryId}") kimliğine referans veriyor.`,
          tf.frameId,
          tf.spreadId,
        );
      }
      if (tf.resolutionConfidence !== 'exact') {
        storiesWithNestedOrAmbiguousFrames.add(tf.parentStoryId);
      }
    }

    validateNextFrameLink({ tf, frameById, storiesWithThreadErrors, nextTargetToSources, addFinding });
    validatePreviousFrameLink({ tf, frameById, storiesWithThreadErrors, prevTargetToSources, addFinding });
  }
}

function reportDuplicateThreadTargets(params: {
  targetToSources: ReadonlyMap<string, string[]>;
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storiesWithThreadErrors: Set<string>;
  linkLabel: 'NextTextFrame' | 'PreviousTextFrame';
  addFinding: AddFindingFn;
}): void {
  const { targetToSources, frameById, storiesWithThreadErrors, linkLabel, addFinding } = params;
  for (const [targetFrameId, sources] of targetToSources.entries()) {
    if (sources.length <= 1) continue;
    const targetFrame = frameById.get(targetFrameId);
    recordStoryThreadError(storiesWithThreadErrors, targetFrame?.parentStoryId);
    addFinding(
      'error',
      'DUPLICATE_THREAD_TARGET',
      `Birden fazla TextFrame (${sources.join(', ')}) aynı ${linkLabel} ("${targetFrameId}") hedefine işaret ediyor.`,
      targetFrameId,
      targetFrame?.spreadId,
    );
  }
}

function traceCycleFromFrame(params: {
  startFrame: IdmlTextFrameRecord;
  direction: 'next' | 'prev';
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  globallyVisited: Set<string>;
}): IdmlTextFrameRecord | null {
  const { startFrame, direction, frameById, globallyVisited } = params;
  const pathVisited = new Set<string>();
  let curr: IdmlTextFrameRecord | undefined = startFrame;
  while (curr) {
    const nextId = direction === 'next' ? curr.nextFrameId : curr.previousFrameId;
    if (!nextId) return null;
    if (pathVisited.has(curr.frameId)) return curr;
    pathVisited.add(curr.frameId);
    globallyVisited.add(curr.frameId);
    curr = frameById.get(nextId);
  }
  return null;
}

function detectDirectedThreadCycles(params: {
  textFrames: readonly IdmlTextFrameRecord[];
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storiesWithThreadErrors: Set<string>;
  findings: readonly IdmlValidationFinding[];
  addFinding: AddFindingFn;
  direction: 'next' | 'prev';
}): void {
  const { textFrames, frameById, storiesWithThreadErrors, findings, addFinding, direction } = params;
  const globallyVisited = new Set<string>();
  const label = direction === 'next' ? 'NextTextFrame' : 'PreviousTextFrame';

  for (const tf of textFrames) {
    if (globallyVisited.has(tf.frameId)) continue;
    const cycleFrame = traceCycleFromFrame({ startFrame: tf, direction, frameById, globallyVisited });
    if (!cycleFrame) continue;
    recordStoryThreadError(storiesWithThreadErrors, cycleFrame.parentStoryId);
    const alreadyReported =
      direction === 'prev' &&
      findings.some((f) => f.code === 'THREAD_CYCLE_DETECTED' && f.targetId === cycleFrame.frameId);
    if (!alreadyReported) {
      addFinding(
        'error',
        'THREAD_CYCLE_DETECTED',
        `Metin zincirinde (${label} thread) döngü tespit edildi: ${cycleFrame.frameId}.`,
        cycleFrame.frameId,
        cycleFrame.spreadId,
      );
    }
  }
}

function resolveStoryEditSafety(
  story: IdmlStoryRecord,
  storiesWithThreadErrors: ReadonlySet<string>,
  storiesWithNestedOrAmbiguousFrames: ReadonlySet<string>,
): IdmlStoryRecord['editSafety'] {
  if (
    !story.isActive ||
    story.unsupportedConstructs.length > 0 ||
    storiesWithThreadErrors.has(story.storyId)
  ) {
    return 'unsupported-read-only';
  }
  if (storiesWithNestedOrAmbiguousFrames.has(story.storyId)) {
    return 'review-required';
  }
  return 'safe-editable';
}

export function validateStoryThreadingAndFinalizeSafety(params: {
  stories: IdmlStoryRecord[];
  storyMap: ReadonlyMap<string, IdmlStoryRecord>;
  textFrames: IdmlTextFrameRecord[];
  findings: readonly IdmlValidationFinding[];
  addFinding: AddFindingFn;
}): void {
  const { stories, storyMap, textFrames, findings, addFinding } = params;
  const frameById = new Map(textFrames.map((tf) => [tf.frameId, tf]));
  const storiesWithThreadErrors = new Set<string>();
  const storiesWithNestedOrAmbiguousFrames = new Set<string>();
  const nextTargetToSources = new Map<string, string[]>();
  const prevTargetToSources = new Map<string, string[]>();

  validateFrameReferencesAndLinks({
    textFrames,
    frameById,
    storyMap,
    storiesWithThreadErrors,
    storiesWithNestedOrAmbiguousFrames,
    nextTargetToSources,
    prevTargetToSources,
    addFinding,
  });

  reportDuplicateThreadTargets({
    targetToSources: nextTargetToSources,
    frameById,
    storiesWithThreadErrors,
    linkLabel: 'NextTextFrame',
    addFinding,
  });

  reportDuplicateThreadTargets({
    targetToSources: prevTargetToSources,
    frameById,
    storiesWithThreadErrors,
    linkLabel: 'PreviousTextFrame',
    addFinding,
  });

  detectDirectedThreadCycles({
    textFrames,
    frameById,
    storiesWithThreadErrors,
    findings,
    addFinding,
    direction: 'next',
  });

  detectDirectedThreadCycles({
    textFrames,
    frameById,
    storiesWithThreadErrors,
    findings,
    addFinding,
    direction: 'prev',
  });

  for (const story of stories) {
    story.editSafety = resolveStoryEditSafety(
      story,
      storiesWithThreadErrors,
      storiesWithNestedOrAmbiguousFrames,
    );
  }
}
