import { createHash } from 'node:crypto';
import { inspectIdmlArchiveSession, type ValidatedArchiveSession } from '../index.ts';
import type { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import { emitDeterministicIdmlArchive } from './r10/archive-emitter.ts';
import { storyXmlBuilder, storyXmlParser } from './r10/story-xml-guards.ts';
import type { OrderedXmlNode } from './r10/types.ts';

const anchorKey = 'FolioWeave.NativeStoryAnchor.v1';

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

function addAnchor(nodes: OrderedXmlNode[], token: string) {
  const label = findOrAppend(findOrAppend(nodes, 'Properties'), 'Label');
  if (label.some((item) => item[':@']?.['@_Key'] === anchorKey)) {
    throw new Error('RESERVED_NATIVE_STORY_ANCHOR_PRESENT');
  }
  label.push({ KeyValuePair: [], ':@': { '@_Key': anchorKey, '@_Value': token } });
}

function stampFrame(node: OrderedXmlNode, targets: ReadonlyMap<string, string>, stamped: Set<string>) {
  if (!Array.isArray(node.TextFrame)) return;
  const frameId = node[':@']?.['@_Self'];
  if (!frameId) return;
  const token = targets.get(frameId);
  if (!token) return;
  if (stamped.has(frameId)) throw new Error('DUPLICATE_NATIVE_ANCHOR_FRAME');
  addAnchor(node.TextFrame as OrderedXmlNode[], token);
  stamped.add(frameId);
}

function stampFrames(
  nodes: OrderedXmlNode[],
  targets: ReadonlyMap<string, string>,
  stamped: Set<string>,
): void {
  for (const node of nodes) {
    stampFrame(node, targets, stamped);
    for (const child of Object.values(node).filter(Array.isArray)) {
      stampFrames(child, targets, stamped);
    }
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

function rewriteAnchoredSpreads(entries: ValidatedArchiveSession['entries'], frameTokens: ReadonlyMap<string, string>) {
  const replacements = new Map<string, Buffer>();
  const stamped = new Set<string>();
  for (const [name, entry] of entries) {
    if (!/^Spreads\/[^/]+\.xml$/.test(name)) continue;
    const xml = entry.buffer.toString('utf8');
    const nodes = storyXmlParser.parse<OrderedXmlNode[]>(xml, name);
    const count = stamped.size;
    stampFrames(nodes, frameTokens, stamped);
    if (stamped.size !== count) replacements.set(name, Buffer.from(storyXmlBuilder.build(nodes)));
  }
  if (stamped.size !== frameTokens.size) throw new Error('NATIVE_ANCHOR_FRAME_NOT_STAMPED');
  return replacements;
}

export async function stampNativeStoryAnchors(bytes: Buffer, storyIds: readonly string[]) {
  const { report, entries } = await inspectIdmlArchiveSession(bytes, { fileId: 'native-anchors', fileName: 'native.idml' });
  if (report.status !== 'parsed') throw new Error('NATIVE_ANCHOR_LAYOUT_UNREADABLE');
  const sourceDigest = createHash('sha256').update(bytes).digest('hex');
  const { anchors, frameTokens } = buildAnchorPlan(report, sourceDigest, storyIds);
  const replacements = rewriteAnchoredSpreads(entries, frameTokens);
  return { bytes: await emitDeterministicIdmlArchive(entries, replacements), anchors };
}
