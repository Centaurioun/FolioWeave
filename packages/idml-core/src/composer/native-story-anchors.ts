import { createHash } from 'node:crypto';
import { inspectIdmlArchiveSession, type ValidatedArchiveSession } from '../index.ts';
import type { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import { emitDeterministicIdmlArchive } from './r10/archive-emitter.ts';
import { storyXmlBuilder, storyXmlParser } from './r10/story-xml-guards.ts';
import type { OrderedXmlNode } from './r10/types.ts';

const anchorKey = 'FolioWeave.NativeStoryAnchor.v1';
const imageAnchorKey = 'FolioWeave.NativeImageAnchor.v1';

function findOrAppend(node: OrderedXmlNode[], name: string): OrderedXmlNode[] {
  const child = node.find((item) => Object.hasOwn(item, name));
  if (child) {
    if (!Array.isArray(child[name])) throw new Error('INVALID_NATIVE_ANCHOR_CONTAINER');
    return child[name] as OrderedXmlNode[];
  }
  const children: OrderedXmlNode[] = [];
  node.unshift({ [name]: children });
  return children;
}

function addAnchor(nodes: OrderedXmlNode[], token: string, key: string) {
  const label = findOrAppend(findOrAppend(nodes, 'Properties'), 'Label');
  if (label.some((item) => item[':@']?.['@_Key'] === key)) {
    throw new Error('RESERVED_NATIVE_STORY_ANCHOR_PRESENT');
  }
  label.push({ KeyValuePair: [], ':@': { '@_Key': key, '@_Value': token } });
}

type AnchorTargets = {
  element: 'TextFrame' | 'Rectangle';
  key: string;
  tokens: ReadonlyMap<string, string>;
  stamped: Set<string>;
};

function stampFrame(node: OrderedXmlNode, target: AnchorTargets) {
  const contents = node[target.element];
  if (!Array.isArray(contents)) return;
  const frameId = node[':@']?.['@_Self'];
  if (!frameId) return;
  const token = target.tokens.get(frameId);
  if (!token) return;
  if (target.stamped.has(frameId)) throw new Error('DUPLICATE_NATIVE_ANCHOR_FRAME');
  addAnchor(contents, token, target.key);
  target.stamped.add(frameId);
}

function stampFrames(nodes: OrderedXmlNode[], stories: AnchorTargets, images: AnchorTargets): void {
  for (const node of nodes) {
    if (images.tokens.size && node[':@']?.['@_Key'] === imageAnchorKey) {
      throw new Error('RESERVED_NATIVE_IMAGE_ANCHOR_PRESENT');
    }
    for (const child of Object.values(node).filter(Array.isArray)) {
      stampFrames(child, stories, images);
    }
    stampFrame(node, stories);
    if (images.tokens.size) stampFrame(node, images);
  }
}

function buildAnchorPlan(report: IdmlInspectionReport, sourceDigest: string, storyIds: readonly string[]) {
  const anchors = new Map<string, string>();
  const frameTokens = new Map<string, string>();
  for (const storyId of new Set(storyIds)) {
    const story = report.stories.find((candidate) => candidate.storyId === storyId);
    if (!story?.isActive || story.storyContext !== 'document-active') throw new Error('NATIVE_ANCHOR_INACTIVE_STORY');
    const frame = report.textFrames.find((item) => item.parentStoryId === storyId &&
      item.spreadType === 'document-spread' && item.isVisible && item.parentStoryResolved &&
      item.resolutionConfidence === 'exact' && story.referencedByFrameIds.includes(item.frameId));
    if (!frame || frameTokens.has(frame.frameId)) throw new Error('NATIVE_ANCHOR_FRAME_UNAVAILABLE');
    const token = createHash('sha256').update(JSON.stringify([sourceDigest, storyId, frame.frameId])).digest('hex');
    frameTokens.set(frame.frameId, token);
    anchors.set(storyId, token);
  }
  return { anchors, frameTokens };
}

function rewriteAnchoredSpreads(
  entries: ValidatedArchiveSession['entries'],
  frameTokens: ReadonlyMap<string, string>,
  imageFrameTokens: ReadonlyMap<string, string>,
) {
  const replacements = new Map<string, Buffer>();
  const stories: AnchorTargets = { element: 'TextFrame', key: anchorKey, tokens: frameTokens, stamped: new Set() };
  const images: AnchorTargets = { element: 'Rectangle', key: imageAnchorKey, tokens: imageFrameTokens, stamped: new Set() };
  for (const [name, entry] of entries) {
    if (!/^Spreads\/[^/]+\.xml$/.test(name)) continue;
    const xml = entry.buffer.toString('utf8');
    const nodes = storyXmlParser.parse<OrderedXmlNode[]>(xml, name);
    const count = stories.stamped.size + images.stamped.size;
    stampFrames(nodes, stories, images);
    if (stories.stamped.size + images.stamped.size !== count) replacements.set(name, Buffer.from(storyXmlBuilder.build(nodes)));
  }
  if (stories.stamped.size !== frameTokens.size) throw new Error('NATIVE_ANCHOR_FRAME_NOT_STAMPED');
  if (images.stamped.size !== imageFrameTokens.size) throw new Error('NATIVE_IMAGE_FRAME_NOT_STAMPED');
  return replacements;
}

export async function stampNativeStoryAnchors(
  bytes: Buffer,
  storyIds: readonly string[],
  imageFrameTokens: ReadonlyMap<string, string> = new Map(),
) {
  const tokens = new Set(imageFrameTokens.values());
  if (tokens.size !== imageFrameTokens.size || [...tokens].some(token => !/^[a-f0-9]{64}$/.test(token))) {
    throw new Error('INVALID_NATIVE_IMAGE_ANCHOR');
  }
  const { report, entries } = await inspectIdmlArchiveSession(bytes, { fileId: 'native-anchors', fileName: 'native.idml' });
  if (report.status !== 'parsed') throw new Error('NATIVE_ANCHOR_LAYOUT_UNREADABLE');
  const sourceDigest = createHash('sha256').update(bytes).digest('hex');
  const { anchors, frameTokens } = buildAnchorPlan(report, sourceDigest, storyIds);
  const replacements = rewriteAnchoredSpreads(entries, frameTokens, imageFrameTokens);
  return { bytes: await emitDeterministicIdmlArchive(entries, replacements), anchors };
}
