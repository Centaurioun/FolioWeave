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

export function classifyIdmlStories(params: {
  zipManifest: readonly ZipManifestEntry[];
  rawFiles: ReadonlyMap<string, string>;
  decodedXmlEntries?: ReadonlyMap<string, string>;
  storyReferences: StoryReferenceMaps;
  addFinding: AddFindingFn;
}): ClassifiedStoriesResult {
  const { zipManifest, rawFiles, decodedXmlEntries, storyReferences, addFinding } = params;
  const {
    docStoryToFramesMap,
    docStoryToSpreadsMap,
    visibleDocStoryToFramesMap,
    masterStoryToFramesMap,
    masterStoryToSpreadsMap,
  } = storyReferences;

  const stories: IdmlStoryRecord[] = [];
  const storyMap = new Map<string, IdmlStoryRecord>();
  const storyEntries = zipManifest.filter((e) => e.category === 'story');

  for (const entry of storyEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let analysis: ReturnType<typeof analyzeStoryXml>;
    try {
      analysis = analyzeStoryXml(xmlText, entry.path, {
        prevalidated: decodedXmlEntries?.has(entry.path),
      });
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes('GUVENLIK_IHLALI_XXE')) {
        throw err;
      }
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${message}).`);
    }

    if (!analysis) continue;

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
    const referencedByFrameIds = Array.from(docStoryToFramesMap.get(storyId) ?? []);
    const referencedOnSpreadIds = Array.from(docStoryToSpreadsMap.get(storyId) ?? []);
    const referencedByMasterFrameIds = Array.from(masterStoryToFramesMap.get(storyId) ?? []);
    const referencedOnMasterSpreadIds = Array.from(masterStoryToSpreadsMap.get(storyId) ?? []);

    // A Story is active for document editorial operations ONLY if referenced on a document-spread
    const isActive = (visibleDocStoryToFramesMap.get(storyId)?.size ?? 0) > 0;
    const isHiddenOnly = !isActive && referencedByFrameIds.length > 0;
    const isMasterOnly = !isActive && !isHiddenOnly && referencedByMasterFrameIds.length > 0;
    const storyContext: IdmlStoryRecord['storyContext'] = isActive
      ? 'document-active'
      : isMasterOnly
      ? 'master-spread-only'
      : isHiddenOnly
      ? 'hidden-only'
      : 'orphan';

    if (storyContext === 'master-spread-only') {
      addFinding(
        'warning',
        'MASTER_SPREAD_ONLY_STORY',
        `Öykü (Self="${storyId}") yalnızca MasterSpread (${referencedOnMasterSpreadIds.join(', ')}) kalıp çerçeveleri tarafından referans alınıyor; belge sayfası makale hedefi olarak kullanılamaz.`,
        storyId,
        entry.path
      );
    } else if (storyContext === 'hidden-only') {
      addFinding(
        'warning',
        'HIDDEN_STORY_REFERENCE',
        `Öykü (${storyId}) yalnızca gizli belge çerçevelerinde referans alınıyor; düzenleme hedefi olarak kullanılamaz.`,
        storyId,
        entry.path
      );
    } else if (storyContext === 'orphan') {
      addFinding(
        'warning',
        'ORPHAN_STORY',
        `Öykü (Self="${storyId}") arşivde mevcut ancak belge yayılımındaki hiçbir TextFrame tarafından referans alınmıyor (yetim öykü). Düzenleme işlemlerinde hedef alınmamalıdır.`,
        storyId,
        entry.path
      );
    }

    for (const construct of unsupportedConstructs) {
      addFinding(
        'warning',
        'UNSUPPORTED_CONSTRUCT',
        `Öykü (${storyId}) içinde karmaşık/desteklenmeyen InDesign yapısı tespit edildi: ${construct}. Otomatik öykü değiştirme için salt-okunur (unsupported-read-only) olarak işaretlendi.`,
        storyId,
        entry.path
      );
    }

    const editSafety: IdmlStoryRecord['editSafety'] =
      !isActive || unsupportedConstructs.length > 0
        ? 'unsupported-read-only'
        : 'safe-editable';

    const record: IdmlStoryRecord = {
      storyId,
      filePath: entry.path,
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

    stories.push(record);
    storyMap.set(storyId, record);
  }

  return { stories, storyMap };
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
    if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
    addFinding(
      'error',
      'BROKEN_THREAD_LINK',
      `TextFrame (${tf.frameId}) mevcut olmayan bir NextTextFrame ("${tf.nextFrameId}") çerçevesine işaret ediyor.`,
      tf.frameId,
      tf.spreadId
    );
    return;
  }

  // Track duplicate next targets
  const list = nextTargetToSources.get(tf.nextFrameId) ?? [];
  list.push(tf.frameId);
  nextTargetToSources.set(tf.nextFrameId, list);

  // Reciprocal check: nextFrame.previousFrameId must be tf.frameId
  if (nextFrame.previousFrameId !== tf.frameId) {
    if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
    if (nextFrame.parentStoryId) storiesWithThreadErrors.add(nextFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `TextFrame (${tf.frameId}) NextTextFrame olarak "${tf.nextFrameId}" gösteriyor, ancak "${tf.nextFrameId}" PreviousTextFrame olarak "${nextFrame.previousFrameId ?? 'n'}" gösteriyor.`,
      tf.frameId,
      tf.spreadId
    );
  }

  // Story consistency check across thread
  if (tf.parentStoryId !== nextFrame.parentStoryId) {
    if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
    if (nextFrame.parentStoryId) storiesWithThreadErrors.add(nextFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `Zincirli TextFrame çifti (${tf.frameId} -> ${nextFrame.frameId}) farklı ParentStory kimliklerine sahip ("${tf.parentStoryId}" vs "${nextFrame.parentStoryId}").`,
      tf.frameId,
      tf.spreadId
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
    if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
    addFinding(
      'error',
      'BROKEN_THREAD_LINK',
      `TextFrame (${tf.frameId}) mevcut olmayan bir PreviousTextFrame ("${tf.previousFrameId}") çerçevesine işaret ediyor.`,
      tf.frameId,
      tf.spreadId
    );
    return;
  }

  const list = prevTargetToSources.get(tf.previousFrameId) ?? [];
  list.push(tf.frameId);
  prevTargetToSources.set(tf.previousFrameId, list);

  if (prevFrame.nextFrameId !== tf.frameId) {
    if (tf.parentStoryId) storiesWithThreadErrors.add(tf.parentStoryId);
    if (prevFrame.parentStoryId) storiesWithThreadErrors.add(prevFrame.parentStoryId);
    addFinding(
      'error',
      'NON_RECIPROCAL_THREAD',
      `TextFrame (${tf.frameId}) PreviousTextFrame olarak "${tf.previousFrameId}" gösteriyor, ancak "${tf.previousFrameId}" NextTextFrame olarak "${prevFrame.nextFrameId ?? 'n'}" gösteriyor.`,
      tf.frameId,
      tf.spreadId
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
      if (storyMap.has(tf.parentStoryId)) {
        tf.parentStoryResolved = true;
      } else {
        tf.parentStoryResolved = false;
        addFinding(
          'error',
          'DANGLING_PARENT_STORY',
          `TextFrame (${tf.frameId}) mevcut olmayan bir ParentStory ("${tf.parentStoryId}") kimliğine referans veriyor.`,
          tf.frameId,
          tf.spreadId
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
    if (sources.length > 1) {
      const targetFrame = frameById.get(targetFrameId);
      if (targetFrame?.parentStoryId) storiesWithThreadErrors.add(targetFrame.parentStoryId);
      addFinding(
        'error',
        'DUPLICATE_THREAD_TARGET',
        `Birden fazla TextFrame (${sources.join(', ')}) aynı ${linkLabel} ("${targetFrameId}") hedefine işaret ediyor.`,
        targetFrameId,
        targetFrame?.spreadId
      );
    }
  }
}

function detectThreadCycles(params: {
  textFrames: readonly IdmlTextFrameRecord[];
  frameById: ReadonlyMap<string, IdmlTextFrameRecord>;
  storiesWithThreadErrors: Set<string>;
  findings: readonly IdmlValidationFinding[];
  addFinding: AddFindingFn;
}): void {
  const { textFrames, frameById, storiesWithThreadErrors, findings, addFinding } = params;

  const globallyVisitedNext = new Set<string>();
  for (const tf of textFrames) {
    if (globallyVisitedNext.has(tf.frameId)) continue;
    const pathVisited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = tf;
    while (curr && curr.nextFrameId) {
      if (pathVisited.has(curr.frameId)) {
        if (curr.parentStoryId) storiesWithThreadErrors.add(curr.parentStoryId);
        addFinding(
          'error',
          'THREAD_CYCLE_DETECTED',
          `Metin zincirinde (NextTextFrame thread) döngü tespit edildi: ${curr.frameId}.`,
          curr.frameId,
          curr.spreadId
        );
        break;
      }
      pathVisited.add(curr.frameId);
      globallyVisitedNext.add(curr.frameId);
      curr = frameById.get(curr.nextFrameId);
    }
  }

  const globallyVisitedPrev = new Set<string>();
  for (const tf of textFrames) {
    if (globallyVisitedPrev.has(tf.frameId)) continue;
    const pathVisited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = tf;
    while (curr && curr.previousFrameId) {
      if (pathVisited.has(curr.frameId)) {
        if (curr.parentStoryId) storiesWithThreadErrors.add(curr.parentStoryId);
        if (!findings.some((f) => f.code === 'THREAD_CYCLE_DETECTED' && f.targetId === curr!.frameId)) {
          addFinding(
            'error',
            'THREAD_CYCLE_DETECTED',
            `Metin zincirinde (PreviousTextFrame thread) döngü tespit edildi: ${curr.frameId}.`,
            curr.frameId,
            curr.spreadId
          );
        }
        break;
      }
      pathVisited.add(curr.frameId);
      globallyVisitedPrev.add(curr.frameId);
      curr = frameById.get(curr.previousFrameId);
    }
  }
}

export function validateStoryThreadingAndFinalizeSafety(params: {
  stories: IdmlStoryRecord[];
  storyMap: ReadonlyMap<string, IdmlStoryRecord>;
  textFrames: IdmlTextFrameRecord[];
  findings: readonly IdmlValidationFinding[];
  addFinding: AddFindingFn;
}): void {
  const { stories, storyMap, textFrames, findings, addFinding } = params;

  const frameById = new Map<string, IdmlTextFrameRecord>();
  for (const tf of textFrames) {
    frameById.set(tf.frameId, tf);
  }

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

  detectThreadCycles({
    textFrames,
    frameById,
    storiesWithThreadErrors,
    findings,
    addFinding,
  });

  // Finalize Story editSafety after thread & frame resolution checks
  for (const story of stories) {
    if (
      !story.isActive ||
      story.unsupportedConstructs.length > 0 ||
      storiesWithThreadErrors.has(story.storyId)
    ) {
      story.editSafety = 'unsupported-read-only';
    } else if (storiesWithNestedOrAmbiguousFrames.has(story.storyId)) {
      story.editSafety = 'review-required';
    } else {
      story.editSafety = 'safe-editable';
    }
  }
}
