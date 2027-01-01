import { parseSafeDocxXml } from '../../../packages/docx-core/src/safe-xml-parser.ts';
import type { ValidatedArchiveSession } from '../../../packages/idml-core/src/index.ts';
import type { OrderedXmlNode as Node } from '../../../packages/idml-core/src/composer/r10/types.ts';
import type { ComposeMultiArticleBlockInput as Block } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import { decodeSafeStoryXml, throwRevisionConflict } from './neon106/retouched-layout-helpers.ts';
import { nativeRevisionText, revisionAnchors } from './revision-native-structures.ts';

function reject(): never {
  throw new Error('UNVERIFIED_RETURNED_STRUCTURE');
}

function children(node: Node, name: string): Node[] {
  const list = node[name];
  if (!Array.isArray(list)) return reject();
  return list.filter(n => !(typeof n['#text'] === 'string' && !n['#text'].trim()));
}

function readStory(session: ValidatedArchiveSession, storyId: string, position: number) {
  const stories = session.storiesById.get(storyId);
  if (stories?.length !== 1) return reject();
  const entry = session.entries.get(stories[0].filePath);
  if (!entry) return reject();
  const xml = decodeSafeStoryXml(entry.buffer, position);
  const roots = parseSafeDocxXml<Node[]>(xml, 'Story.xml').filter(n => !('?xml' in n || '?aid' in n));
  if (roots.length !== 1) return reject();
  const story = 'idPkg:Story' in roots[0] ? children(roots[0], 'idPkg:Story') : roots;
  if (story.length !== 1 || story[0][':@']?.['@_Self'] !== storyId) return reject();
  return children(story[0], 'Story').filter(n => !('StoryPreference' in n || 'InCopyExportOption' in n));
}

function paragraphParts(node: Node) {
  const ranges = children(node, 'ParagraphStyleRange').filter(n => !('Properties' in n));
  const parts = ranges.flatMap(range => children(range, 'CharacterStyleRange')).filter(n => !('Properties' in n));
  const last = parts.at(-1);
  const terminated = !!last && 'Br' in last;
  if (terminated && children(parts.pop()!, 'Br').length) reject();
  return { parts, terminated, rangeCount: ranges.length };
}

function content(node: Node) {
  if (!Array.isArray(node.Content)) return reject();
  return node.Content.map(n => typeof n['#text'] === 'string' ? n['#text'] : reject()).join('');
}

function plainParagraphs(nodes: Node[]): string[] {
  return nodes.map(node => paragraphParts(node).parts.map(content).join(''));
}

function tableCells(node: Node) {
  const cells = new Map<string, string>();
  for (const part of children(node, 'Table')) {
    if ('Row' in part || 'Column' in part) {
      if (children(part, 'Row' in part ? 'Row' : 'Column').length) reject();
      continue;
    }
    const key = part[':@']?.['@_Name'];
    if (!key || cells.has(key)) return reject();
    if (['ColumnSpan', 'RowSpan'].some(name => (part[':@']?.['@_' + name] ?? '1') !== '1')) reject();
    cells.set(key, plainParagraphs(children(part, 'Cell')).join('\n'));
  }
  return cells;
}

function verifyTable(node: Node, block: Block) {
  const cells = tableCells(node);
  if (!block.rows?.length) reject();
  block.rows!.forEach((row, r) => row.forEach((text, c) => {
    const key = c + ':' + r;
    if (cells.get(key) !== text || !cells.delete(key)) reject();
  }));
  if (cells.size) reject();
}

function verifyAnchor(part: Node, anchor: ReturnType<typeof revisionAnchors>[number], readBox: (id: string) => string[]) {
  if (anchor.kind === 'note') {
    if (plainParagraphs(children(part, 'Footnote')).join('\n') !== anchor.value.text) reject();
    return;
  }
  const id = part[':@']?.['@_ParentStory'];
  if (!id || !('TextFrame' in part)) return reject();
  if (JSON.stringify(readBox(id)) !== JSON.stringify(anchor.value.paragraphs)) reject();
}

function readAnchoredText(parts: Node[], block: Block, readBox: (id: string) => string[]) {
  const anchors = revisionAnchors(block);
  let text = '', index = 0;
  for (const part of parts) {
    if ('Content' in part) {
      text += content(part);
      continue;
    }
    const anchor = anchors[index++];
    if (!anchor || anchor.value.anchorUtf16 !== text.length) return reject();
    verifyAnchor(part, anchor, readBox);
  }
  if (index !== anchors.length) reject();
  return { text, anchored: anchors.length > 0 };
}

function readParagraph(
  parts: Node[],
  block: Block,
  readBox: (id: string) => string[],
): string {
  if (block.kind === 'table') {
    if (parts.length !== 1) reject();
    verifyTable(parts[0], block);
    return nativeRevisionText(block);
  }
  const { text, anchored } = readAnchoredText(parts, block, readBox);
  if (!anchored) return text;
  if (text !== block.text) reject();
  return nativeRevisionText(block);
}

type Flow = ReturnType<typeof analyzeStoryFlows>[number];

// The returned IDML is read-only evidence. It is never handed to the IDML
// composer as editable, even when all nested content matches the Word ledger.
function validateReferenceStory(session: ValidatedArchiveSession, storyId: string, flow: Flow | undefined) {
  const story = session.storiesById.get(storyId)?.[0];
  if (!story?.isActive || story.storyContext !== 'document-active') return reject();
  if (!flow?.observedFrameIds.length) return reject();
  if (flow.status === 'verified-structural-chain') return;
  requireAnchoredStructure(story.unsupportedConstructs, flow);
  verifyReferenceFrames(session, storyId, flow);
}

function requireAnchoredStructure(tags: readonly string[], flow: Flow) {
  if (!tags.length ||
      tags.some(tag => !['Table', 'Footnote', 'TextFrame'].includes(tag))) reject();
  if (flow.diagnostics.length !== 1 || flow.diagnostics[0].code !== 'ineligible-story') reject();
}

function verifyReferenceFrames(session: ValidatedArchiveSession, storyId: string, flow: Flow) {
  const frames = session.report.textFrames.filter(frame => frame.parentStoryId === storyId);
  if (frames.length !== flow.observedFrameIds.length) reject();
  for (const frame of frames) {
    if (!frame.isVisible || !frame.parentStoryResolved) reject();
    if (frame.spreadType !== 'document-spread' || frame.resolutionConfidence === 'ambiguous') reject();
  }
}

export function readStructuredRevisionReference(params: {
  session: ValidatedArchiveSession;
  storyId: string;
  flow: Flow | undefined;
  position: number;
  blocks: readonly Block[];
}) {
  const { session, storyId, flow, position, blocks } = params;
  const boxes = new Set([storyId]);
  function readBox(id: string) {
    if (boxes.has(id)) reject();
    boxes.add(id);
    return plainParagraphs(readStory(session, id, position));
  }
  let paragraph = 0;
  try {
    validateReferenceStory(session, storyId, flow);
    const rows = readStory(session, storyId, position);
    if (rows.length !== blocks.length) reject();
    return rows.map((row, i) => {
      paragraph = i + 1;
      const { parts, terminated, rangeCount } = paragraphParts(row);
      if (!terminated && paragraph < rows.length) reject();
      const plain = rangeCount === 1 && parts.length === 1 && 'Content' in parts[0];
      return { text: readParagraph(parts, blocks[i], readBox), plain };
    });
  } catch {
    throwRevisionConflict(position, paragraph);
  }
}
