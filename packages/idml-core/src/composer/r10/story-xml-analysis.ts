import type { SafeXmlInput } from '../../xml-security-gate.ts';
import type { OrderedStoryAnalysis, OrderedXmlNode } from './types.ts';
import {
  decodeXmlEntities,
  getElementTagIfNotScalar,
  getLocalName,
  getOrderedChildren,
  getOrderedTagName,
  isTriviaNode,
  STORY_METADATA_LOCAL_TAGS,
  storyXmlParser,
  UNSUPPORTED_STORY_LOCAL_TAGS,
} from './story-xml-guards.ts';

interface StoryAnalysisAccumulator {
  appliedPStyles: Set<string>;
  appliedCStyles: Set<string>;
  unsupportedSet: Set<string>;
  textChunks: string[];
  paragraphRangeCount: number;
  paragraphMarkCount: number;
}

interface StyleRangeWalkSpec {
  styleAttrKey: string;
  getStyleSet: (acc: StoryAnalysisAccumulator) => Set<string>;
  directTextCode: string;
  primaryChildLocalName: 'Content' | 'CharacterStyleRange';
  onPrimaryChild: (child: OrderedXmlNode, childTag: string, acc: StoryAnalysisAccumulator) => void;
}

const METADATA_FORBIDDEN_STORY_TAGS = new Set([
  'ParagraphStyleRange',
  'CharacterStyleRange',
  'Content',
]);

function extractCdataItemText(item: unknown): string {
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (!item || typeof item !== 'object') return '';
  if ('#text' in item) {
    return String((item as Record<string, unknown>)['#text'] ?? '');
  }
  return '';
}

function extractCdataText(cdataValue: unknown): string {
  if (typeof cdataValue === 'string' || typeof cdataValue === 'number') {
    return String(cdataValue);
  }
  if (Array.isArray(cdataValue)) {
    return cdataValue.map(extractCdataItemText).join('');
  }
  return '';
}

function collectNonTriviaElements(nodes: OrderedXmlNode[]): Array<{ node: OrderedXmlNode; tagName: string }> {
  const elements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
  for (const node of nodes) {
    if (isTriviaNode(node)) continue;
    const tagName = getOrderedTagName(node);
    if (tagName) elements.push({ node, tagName });
  }
  return elements;
}

function locateStoryNodeForAnalysis(ast: OrderedXmlNode[]): {
  storyNode: OrderedXmlNode;
  storyTagName: string;
  ambiguousRoot: boolean;
} | null {
  const rootElements = collectNonTriviaElements(ast);
  if (rootElements.length === 0) return null;

  let ambiguousRoot = rootElements.length !== 1;
  const firstRoot = rootElements[0]!;
  if (firstRoot.tagName === 'idPkg:Story') {
    const pkgElements = collectNonTriviaElements(getOrderedChildren(firstRoot.node, firstRoot.tagName));
    const storyElements = pkgElements.filter((el) => el.tagName === 'Story');
    if (pkgElements.length !== storyElements.length || storyElements.length > 1) {
      ambiguousRoot = true;
    }
    if (storyElements.length === 0) return null;
    return {
      storyNode: storyElements[0]!.node,
      storyTagName: storyElements[0]!.tagName,
      ambiguousRoot,
    };
  }
  if (firstRoot.tagName === 'Story') {
    return { storyNode: firstRoot.node, storyTagName: firstRoot.tagName, ambiguousRoot };
  }
  return null;
}


function scanAnalysisMetadataSubtree(nodes: OrderedXmlNode[], acc: StoryAnalysisAccumulator): void {
  for (const node of nodes) {
    const tagName = getElementTagIfNotScalar(node);
    if (!tagName) continue;
    const localName = getLocalName(tagName);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) || METADATA_FORBIDDEN_STORY_TAGS.has(localName)) {
      acc.unsupportedSet.add(localName);
    }
    scanAnalysisMetadataSubtree(getOrderedChildren(node, tagName), acc);
  }
}

function recordAnalysisBreakNode(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  for (const child of getOrderedChildren(node, tagName)) {
    if (!isTriviaNode(child)) {
      acc.unsupportedSet.add('Br');
      break;
    }
  }
  acc.paragraphMarkCount++;
  acc.textChunks.push('\n');
}

function pushNonEmptyText(text: string, acc: StoryAnalysisAccumulator): void {
  if (text) acc.textChunks.push(text);
}

function walkAnalysisContentChild(child: OrderedXmlNode, acc: StoryAnalysisAccumulator): void {
  if ('__comment' in child) return;
  if ('#text' in child) {
    pushNonEmptyText(decodeXmlEntities(String(child['#text'] ?? '')), acc);
    return;
  }
  if ('__cdata' in child) {
    pushNonEmptyText(extractCdataText(child['__cdata']), acc);
    return;
  }
  const childTag = getOrderedTagName(child);
  if (!childTag || childTag.startsWith('?')) return;
  acc.unsupportedSet.add(getLocalName(childTag));
  walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
}

function walkAnalysisContent(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  for (const child of getOrderedChildren(node, tagName)) {
    walkAnalysisContentChild(child, acc);
  }
}

function dispatchStyleRangeElement(
  child: OrderedXmlNode,
  childTag: string,
  acc: StoryAnalysisAccumulator,
  spec: StyleRangeWalkSpec,
): void {
  const localName = getLocalName(childTag);
  if (localName === spec.primaryChildLocalName) {
    spec.onPrimaryChild(child, childTag, acc);
  } else if (localName === 'Br') {
    recordAnalysisBreakNode(child, childTag, acc);
  } else if (localName === 'Properties') {
    scanAnalysisMetadataSubtree(getOrderedChildren(child, childTag), acc);
  } else {
    acc.unsupportedSet.add(localName);
    walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
  }
}

function walkAnalysisStyleRangeChild(
  child: OrderedXmlNode,
  acc: StoryAnalysisAccumulator,
  spec: StyleRangeWalkSpec,
): void {
  if (isTriviaNode(child)) return;
  if ('#text' in child || '__cdata' in child) {
    acc.unsupportedSet.add(spec.directTextCode);
    return;
  }
  const childTag = getOrderedTagName(child);
  if (!childTag) return;
  dispatchStyleRangeElement(child, childTag, acc, spec);
}

function walkAnalysisStyleRange(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
  spec: StyleRangeWalkSpec,
): void {
  const styleVal = node[':@']?.[spec.styleAttrKey];
  if (styleVal) spec.getStyleSet(acc).add(String(styleVal));

  for (const child of getOrderedChildren(node, tagName)) {
    walkAnalysisStyleRangeChild(child, acc, spec);
  }
}

const CHARACTER_STYLE_RANGE_SPEC: StyleRangeWalkSpec = {
  styleAttrKey: '@_AppliedCharacterStyle',
  getStyleSet: (acc) => acc.appliedCStyles,
  directTextCode: 'UncontainedCharacterText',
  primaryChildLocalName: 'Content',
  onPrimaryChild: walkAnalysisContent,
};

function walkAnalysisCharacterStyleRange(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  walkAnalysisStyleRange(node, tagName, acc, CHARACTER_STYLE_RANGE_SPEC);
}

const PARAGRAPH_STYLE_RANGE_SPEC: StyleRangeWalkSpec = {
  styleAttrKey: '@_AppliedParagraphStyle',
  getStyleSet: (acc) => acc.appliedPStyles,
  directTextCode: 'DirectParagraphText',
  primaryChildLocalName: 'CharacterStyleRange',
  onPrimaryChild: walkAnalysisCharacterStyleRange,
};

function walkAnalysisParagraphStyleRange(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  acc.paragraphRangeCount++;
  walkAnalysisStyleRange(node, tagName, acc, PARAGRAPH_STYLE_RANGE_SPEC);
}

function dispatchUnsupportedContainerNode(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  const localName = getLocalName(tagName);
  if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
    acc.unsupportedSet.add(localName);
    walkAnalysisUnsupportedContainer(getOrderedChildren(node, tagName), acc);
    return;
  }
  if (localName === 'ParagraphStyleRange') {
    walkAnalysisParagraphStyleRange(node, tagName, acc);
  } else if (localName === 'CharacterStyleRange') {
    walkAnalysisCharacterStyleRange(node, tagName, acc);
  } else if (localName === 'Content') {
    walkAnalysisContent(node, tagName, acc);
  } else if (localName === 'Br') {
    recordAnalysisBreakNode(node, tagName, acc);
  } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
    scanAnalysisMetadataSubtree(getOrderedChildren(node, tagName), acc);
  } else {
    walkAnalysisUnsupportedContainer(getOrderedChildren(node, tagName), acc);
  }
}

function walkAnalysisUnsupportedContainer(
  nodes: OrderedXmlNode[],
  acc: StoryAnalysisAccumulator,
): void {
  for (const node of nodes) {
    if (isTriviaNode(node)) continue;
    const tagName = getElementTagIfNotScalar(node);
    if (tagName) dispatchUnsupportedContainerNode(node, tagName, acc);
  }
}

interface StoryWalkState {
  seenParagraph: boolean;
  seenMetadataAfterParagraph: boolean;
}

function handleStoryParagraphRange(
  child: OrderedXmlNode,
  childTag: string,
  state: StoryWalkState,
  acc: StoryAnalysisAccumulator,
): void {
  if (state.seenMetadataAfterParagraph) acc.unsupportedSet.add('InterleavedStoryMetadata');
  state.seenParagraph = true;
  walkAnalysisParagraphStyleRange(child, childTag, acc);
}

function handleStoryMetadata(
  child: OrderedXmlNode,
  childTag: string,
  state: StoryWalkState,
  acc: StoryAnalysisAccumulator,
): void {
  if (state.seenParagraph) state.seenMetadataAfterParagraph = true;
  scanAnalysisMetadataSubtree(getOrderedChildren(child, childTag), acc);
}

function processStoryChild(
  child: OrderedXmlNode,
  state: StoryWalkState,
  acc: StoryAnalysisAccumulator,
): void {
  if (isTriviaNode(child)) return;
  if ('#text' in child || '__cdata' in child) {
    acc.unsupportedSet.add('DirectStoryText');
    return;
  }
  const childTag = getOrderedTagName(child);
  if (!childTag) return;
  const localName = getLocalName(childTag);
  if (localName === 'ParagraphStyleRange') {
    handleStoryParagraphRange(child, childTag, state, acc);
    return;
  }
  if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
    handleStoryMetadata(child, childTag, state, acc);
    return;
  }
  acc.unsupportedSet.add(localName);
  walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
}

/**
 * Read-only ordered Story XML analyzer shared with `inspectIdmlBuffer`.
 * Walks the `preserveOrder: true` AST with `processEntities: false`, detects all
 * unsupported rich constructs (matching composer guards), and extracts `<Content>`
 * and `<Br/>` text in exact document order with XML entity decoding.
 */
function createStoryAnalysisAccumulator(ambiguousRoot: boolean): StoryAnalysisAccumulator {
  const unsupportedSet = new Set<string>();
  if (ambiguousRoot) unsupportedSet.add('Story');
  return {
    appliedPStyles: new Set<string>(),
    appliedCStyles: new Set<string>(),
    unsupportedSet,
    textChunks: [],
    paragraphRangeCount: 0,
    paragraphMarkCount: 0,
  };
}

function toOrderedStoryAnalysis(
  storyId: string,
  storyAttrs: Record<string, string>,
  acc: StoryAnalysisAccumulator,
): OrderedStoryAnalysis {
  return {
    storyId,
    storyTitle: storyAttrs['@_StoryTitle'] ? String(storyAttrs['@_StoryTitle']) : undefined,
    fullText: acc.textChunks.join(''),
    paragraphRangeCount: acc.paragraphRangeCount,
    paragraphMarkCount: acc.paragraphMarkCount,
    appliedParagraphStyles: Array.from(acc.appliedPStyles),
    appliedCharacterStyles: Array.from(acc.appliedCStyles),
    unsupportedConstructs: Array.from(acc.unsupportedSet),
  };
}

export function analyzeStoryXml(
  sourceXml: SafeXmlInput,
  entryPath = 'Story.xml',
  options?: { prevalidated?: boolean },
): OrderedStoryAnalysis | null {
  const ast =
    options?.prevalidated && typeof sourceXml === 'string'
      ? storyXmlParser.parsePrevalidated<OrderedXmlNode[]>(sourceXml)
      : storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, entryPath);
  const located = locateStoryNodeForAnalysis(ast);
  if (!located) return null;

  const { storyNode, storyTagName, ambiguousRoot } = located;
  const storyAttrs = storyNode[':@'] ?? {};
  const storyId = String(storyAttrs['@_Self'] || '');
  if (!storyId) return null;

  const acc = createStoryAnalysisAccumulator(ambiguousRoot);
  const walkState: StoryWalkState = { seenParagraph: false, seenMetadataAfterParagraph: false };
  for (const child of getOrderedChildren(storyNode, storyTagName)) {
    processStoryChild(child, walkState, acc);
  }
  return toOrderedStoryAnalysis(storyId, storyAttrs, acc);
}
