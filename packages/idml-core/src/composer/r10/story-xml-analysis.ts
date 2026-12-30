import type { OrderedStoryAnalysis, OrderedXmlNode } from './types.ts';
import {
  decodeXmlEntities,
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

function extractCdataText(cdataValue: unknown): string {
  if (typeof cdataValue === 'string' || typeof cdataValue === 'number') {
    return String(cdataValue);
  }
  if (Array.isArray(cdataValue)) {
    return cdataValue
      .map((item) => {
        if (typeof item === 'string' || typeof item === 'number') return String(item);
        if (item && typeof item === 'object' && '#text' in item) {
          return String((item as Record<string, unknown>)['#text'] ?? '');
        }
        return '';
      })
      .join('');
  }
  return '';
}

function locateStoryNodeForAnalysis(ast: OrderedXmlNode[]): {
  storyNode: OrderedXmlNode;
  storyTagName: string;
  ambiguousRoot: boolean;
} | null {
  const rootElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
  for (const node of ast) {
    if (isTriviaNode(node)) continue;
    const tagName = getOrderedTagName(node);
    if (tagName) rootElements.push({ node, tagName });
  }
  if (rootElements.length === 0) return null;

  let ambiguousRoot = rootElements.length !== 1;
  const firstRoot = rootElements[0]!;
  if (firstRoot.tagName === 'idPkg:Story') {
    const storyElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
    for (const child of getOrderedChildren(firstRoot.node, firstRoot.tagName)) {
      if (isTriviaNode(child)) continue;
      const childTag = getOrderedTagName(child);
      if (childTag === 'Story') {
        storyElements.push({ node: child, tagName: childTag });
      } else if (childTag) {
        ambiguousRoot = true;
      }
    }
    if (storyElements.length === 0) return null;
    if (storyElements.length > 1) ambiguousRoot = true;
    return {
      storyNode: storyElements[0]!.node,
      storyTagName: storyElements[0]!.tagName,
      ambiguousRoot,
    };
  }

  if (firstRoot.tagName === 'Story') {
    return {
      storyNode: firstRoot.node,
      storyTagName: firstRoot.tagName,
      ambiguousRoot,
    };
  }

  return null;
}

function scanAnalysisMetadataSubtree(nodes: OrderedXmlNode[], acc: StoryAnalysisAccumulator): void {
  for (const node of nodes) {
    if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
    const tagName = getOrderedTagName(node);
    if (!tagName || tagName.startsWith('?')) continue;
    const localName = getLocalName(tagName);
    if (
      UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
      localName === 'ParagraphStyleRange' ||
      localName === 'CharacterStyleRange' ||
      localName === 'Content'
    ) {
      acc.unsupportedSet.add(localName);
    }
    scanAnalysisMetadataSubtree(getOrderedChildren(node, tagName), acc);
  }
}

function inspectAnalysisBrChildren(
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
}

function walkAnalysisContent(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  for (const child of getOrderedChildren(node, tagName)) {
    if ('__comment' in child) continue;
    if ('#text' in child) {
      const raw = String(child['#text'] ?? '');
      if (raw) acc.textChunks.push(decodeXmlEntities(raw));
      continue;
    }
    if ('__cdata' in child) {
      const raw = extractCdataText(child['__cdata']);
      if (raw) acc.textChunks.push(raw);
      continue;
    }
    const childTag = getOrderedTagName(child);
    if (!childTag || childTag.startsWith('?')) continue;
    const localName = getLocalName(childTag);
    acc.unsupportedSet.add(localName);
    walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
  }
}

function walkAnalysisCharacterStyleRange(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  const attrs = node[':@'];
  if (attrs?.['@_AppliedCharacterStyle']) {
    acc.appliedCStyles.add(String(attrs['@_AppliedCharacterStyle']));
  }
  for (const child of getOrderedChildren(node, tagName)) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      acc.unsupportedSet.add('UncontainedCharacterText');
      continue;
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) continue;
    const localName = getLocalName(childTag);
    if (localName === 'Content') {
      walkAnalysisContent(child, childTag, acc);
    } else if (localName === 'Br') {
      inspectAnalysisBrChildren(child, childTag, acc);
      acc.paragraphMarkCount++;
      acc.textChunks.push('\n');
    } else if (localName === 'Properties') {
      scanAnalysisMetadataSubtree(getOrderedChildren(child, childTag), acc);
    } else {
      acc.unsupportedSet.add(localName);
      walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
    }
  }
}

function walkAnalysisParagraphStyleRange(
  node: OrderedXmlNode,
  tagName: string,
  acc: StoryAnalysisAccumulator,
): void {
  acc.paragraphRangeCount++;
  const attrs = node[':@'];
  if (attrs?.['@_AppliedParagraphStyle']) {
    acc.appliedPStyles.add(String(attrs['@_AppliedParagraphStyle']));
  }
  for (const child of getOrderedChildren(node, tagName)) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      acc.unsupportedSet.add('DirectParagraphText');
      continue;
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) continue;
    const localName = getLocalName(childTag);
    if (localName === 'CharacterStyleRange') {
      walkAnalysisCharacterStyleRange(child, childTag, acc);
    } else if (localName === 'Br') {
      inspectAnalysisBrChildren(child, childTag, acc);
      acc.paragraphMarkCount++;
      acc.textChunks.push('\n');
    } else if (localName === 'Properties') {
      scanAnalysisMetadataSubtree(getOrderedChildren(child, childTag), acc);
    } else {
      acc.unsupportedSet.add(localName);
      walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
    }
  }
}

function walkAnalysisUnsupportedContainer(
  nodes: OrderedXmlNode[],
  acc: StoryAnalysisAccumulator,
): void {
  for (const node of nodes) {
    if (isTriviaNode(node) || '#text' in node || '__cdata' in node) continue;
    const tagName = getOrderedTagName(node);
    if (!tagName || tagName.startsWith('?')) continue;
    const localName = getLocalName(tagName);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      acc.unsupportedSet.add(localName);
      walkAnalysisUnsupportedContainer(getOrderedChildren(node, tagName), acc);
    } else if (localName === 'ParagraphStyleRange') {
      walkAnalysisParagraphStyleRange(node, tagName, acc);
    } else if (localName === 'CharacterStyleRange') {
      walkAnalysisCharacterStyleRange(node, tagName, acc);
    } else if (localName === 'Content') {
      walkAnalysisContent(node, tagName, acc);
    } else if (localName === 'Br') {
      inspectAnalysisBrChildren(node, tagName, acc);
      acc.paragraphMarkCount++;
      acc.textChunks.push('\n');
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      scanAnalysisMetadataSubtree(getOrderedChildren(node, tagName), acc);
    } else {
      walkAnalysisUnsupportedContainer(getOrderedChildren(node, tagName), acc);
    }
  }
}

/**
 * Read-only ordered Story XML analyzer shared with `inspectIdmlBuffer`.
 * Walks the `preserveOrder: true` AST with `processEntities: false`, detects all
 * unsupported rich constructs (matching composer guards), and extracts `<Content>`
 * and `<Br/>` text in exact document order with XML entity decoding.
 */
export function analyzeStoryXml(
  sourceXml: string,
  entryPath = 'Story.xml',
  options?: { prevalidated?: boolean },
): OrderedStoryAnalysis | null {
  const ast = options?.prevalidated
    ? storyXmlParser.parsePrevalidated<OrderedXmlNode[]>(sourceXml)
    : storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, entryPath);
  const located = locateStoryNodeForAnalysis(ast);
  if (!located) return null;

  const { storyNode, storyTagName, ambiguousRoot } = located;
  const storyAttrs = storyNode[':@'] ?? {};
  const storyId = String(storyAttrs['@_Self'] || '');
  if (!storyId) return null;
  const storyTitle = storyAttrs['@_StoryTitle'] ? String(storyAttrs['@_StoryTitle']) : undefined;

  const acc: StoryAnalysisAccumulator = {
    appliedPStyles: new Set<string>(),
    appliedCStyles: new Set<string>(),
    unsupportedSet: new Set<string>(),
    textChunks: [],
    paragraphRangeCount: 0,
    paragraphMarkCount: 0,
  };

  if (ambiguousRoot) {
    acc.unsupportedSet.add('Story');
  }

  const storyChildren = getOrderedChildren(storyNode, storyTagName);
  let seenParagraph = false;
  let seenMetadataAfterParagraph = false;

  for (const child of storyChildren) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      acc.unsupportedSet.add('DirectStoryText');
      continue;
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) continue;
    const localName = getLocalName(childTag);

    if (localName === 'ParagraphStyleRange') {
      if (seenMetadataAfterParagraph) {
        acc.unsupportedSet.add('InterleavedStoryMetadata');
      }
      seenParagraph = true;
      walkAnalysisParagraphStyleRange(child, childTag, acc);
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      if (seenParagraph) {
        seenMetadataAfterParagraph = true;
      }
      scanAnalysisMetadataSubtree(getOrderedChildren(child, childTag), acc);
    } else {
      acc.unsupportedSet.add(localName);
      walkAnalysisUnsupportedContainer(getOrderedChildren(child, childTag), acc);
    }
  }

  return {
    storyId,
    storyTitle,
    fullText: acc.textChunks.join(''),
    paragraphRangeCount: acc.paragraphRangeCount,
    paragraphMarkCount: acc.paragraphMarkCount,
    appliedParagraphStyles: Array.from(acc.appliedPStyles),
    appliedCharacterStyles: Array.from(acc.appliedCStyles),
    unsupportedConstructs: Array.from(acc.unsupportedSet),
  };
}
