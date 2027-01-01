import { createHash } from 'node:crypto';
import { validateStoryTarget, type IdmlStoryRecord, type IdmlInspectionReport } from '../../../packages/contracts/src/index.ts';
import type { NativeStageContext } from './neon106/native-stage-executor.ts';

const CONTENTS_MARKER = '[[FOLIOWEAVE_CONTENTS]]';

export function isContentsPlaceholder(story: IdmlStoryRecord): boolean {
  return story.sampleExcerpt === CONTENTS_MARKER && story.characterCount === CONTENTS_MARKER.length
    && story.paragraphCount === 1;
}

type ContentsContext = Pick<NativeStageContext, 'repo' | 'plan' | 'composition'>;

function invalidTarget(): never {
  const code = 'NATIVE_CONTENTS_TARGET_INVALID';
  throw Object.assign(new Error(code), { code });
}

function requireVisibleDocumentFrame(frame: IdmlInspectionReport['textFrames'][number]) {
  if (!frame.parentStoryResolved || !frame.isVisible) invalidTarget();
  if (frame.spreadType !== 'document-spread' || frame.resolutionConfidence !== 'exact') invalidTarget();
  if (frame.previousFrameId || frame.nextFrameId) invalidTarget();
}

function requireDedicatedFrame(report: IdmlInspectionReport, story: IdmlStoryRecord) {
  const { storyId, referencedByFrameIds: [frameId] } = story;
  const frames = report.textFrames.filter(frame => frame.parentStoryId === storyId || frame.frameId === frameId);
  const [frame] = frames;
  if (frames.length !== 1) invalidTarget();
  if (frame.frameId !== frameId || frame.parentStoryId !== storyId) invalidTarget();
  requireVisibleDocumentFrame(frame);
  return frame;
}

function requireDedicatedStory(report: IdmlInspectionReport, plan: ContentsContext['plan']) {
  const candidates = report.stories.filter(isContentsPlaceholder);
  if (!candidates.length) return null;
  if (candidates.length !== 1 || report.status !== 'parsed' || report.isSampleData) invalidTarget();
  const [story] = candidates;
  if (report.stories.filter(s => s.storyId === story.storyId).length !== 1) invalidTarget();
  if (plan.articles.some(article => article.targetStoryId === story.storyId)) invalidTarget();
  if (!story.isActive || story.storyContext !== 'document-active') invalidTarget();
  if (story.editSafety !== 'safe-editable' || story.unsupportedConstructs.length) invalidTarget();
  if (story.referencedByMasterFrameIds.length || story.referencedByFrameIds.length !== 1) invalidTarget();
  return story;
}

function resolveReservedTarget({ repo, plan, composition }: ContentsContext) {
  const report = repo.getIdmlReport(composition.idmlSourceFileId);
  if (!report || report.fileId !== composition.idmlSourceFileId) invalidTarget();
  if (report.sha256 !== composition.idmlSourceSha256) invalidTarget();
  const story = requireDedicatedStory(report, plan);
  if (!story) return null;
  const { storyId } = story;
  const frame = requireDedicatedFrame(report, story);
  const { frameId } = frame;

  // The pinned, single-purpose template slot binds generated metadata only. It
  // never substitutes for approval of a manuscript binding or a native run.
  validateStoryTarget({
    schemaVersion: '1.0.0', operationId: 'reserved-contents',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content', target: { storyId, frameId }, bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: composition.idmlSourceSha256 }],
    preserve: [], requiresApproval: false,
  }, {
    fingerprint: report.documentFingerprint, sourceSha256: report.sha256,
    activeStoryIds: new Set([storyId]), orphanStoryIds: new Set(),
    knownFrameIds: new Set([frameId]), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    resolvedFieldSnapshot: new Map([
      ['document.sha256', report.sha256], ['frame:' + frameId + '.parentStoryId', frame.parentStoryId],
    ]),
  });
  return { storyId, frameId };
}

export function reservedContentsStoryId(ctx: ContentsContext): string | undefined {
  return resolveReservedTarget(ctx)?.storyId;
}

export function reservedContentsAnchor(ctx: ContentsContext): string | undefined {
  const target = resolveReservedTarget(ctx);
  if (!target) return;
  // Matches stampNativeStoryAnchors on the derivative before IDML conversion.
  // IDML Self and InDesign's numeric Story ID are different namespaces.
  const identity = [ctx.composition.derivativeSha256, target.storyId, target.frameId];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
