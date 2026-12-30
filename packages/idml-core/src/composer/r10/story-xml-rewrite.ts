import { XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  decodeAndValidateXmlBuffer,
} from '../../xml-security-gate.ts';
import type {
  ComposeIdmlParagraph,
  OrderedXmlNode,
} from './types.ts';
import { buildTableParagraphStyleRangeNode } from '../story-xml-structured.ts';
import {
  assertNoUnsupportedRichDescendants,
  ComposerRichObjectGuardError,
  escapeXml,
  getLocalName,
  getOrderedChildren,
  getOrderedTagName,
  isTriviaNode,
  locateSingleStoryNode,
  normalizeStyleIdForXmlAttribute,
  STORY_METADATA_LOCAL_TAGS,
  storyXmlBuilder,
  storyXmlParser,
  toIdmlText,
  UNSUPPORTED_STORY_LOCAL_TAGS,
  validateParagraphStyleRangeNode,
} from './story-xml-guards.ts';

function findParagraphRangeBounds(storyChildren: OrderedXmlNode[]): {
  firstParagraphIdx: number;
  lastParagraphIdx: number;
} {
  let firstParagraphIdx = -1;
  let lastParagraphIdx = -1;
  let seenNonParagraphAfterParagraph = false;

  for (let i = 0; i < storyChildren.length; i++) {
    const child = storyChildren[i]!;
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story has non-paragraph direct text.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story XML boundaries are ambiguous.');
    const localName = getLocalName(childTag);

    if (localName === 'ParagraphStyleRange') {
      if (seenNonParagraphAfterParagraph) {
        throw new Error('Target Story has interleaved non-paragraph elements between paragraphs.');
      }
      validateParagraphStyleRangeNode(child, childTag);
      if (firstParagraphIdx === -1) firstParagraphIdx = i;
      lastParagraphIdx = i;
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      if (firstParagraphIdx !== -1) {
        seenNonParagraphAfterParagraph = true;
      }
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    } else {
      throw new Error(`Target Story has non-paragraph direct children (${childTag}).`);
    }
  }

  if (firstParagraphIdx === -1) {
    throw new Error('Target Story contains no supported paragraph runs.');
  }

  return { firstParagraphIdx, lastParagraphIdx };
}

function buildReplacementParagraphNodes(paragraphs: ComposeIdmlParagraph[]): OrderedXmlNode[] {
  return paragraphs.map((paragraph, index) => {
    const pStyleAttr = normalizeStyleIdForXmlAttribute(paragraph.paragraphStyleId);
    if (paragraph.table && paragraph.table.rows.length > 0) {
      return buildTableParagraphStyleRangeNode({
        table: paragraph.table,
        index,
        totalParagraphs: paragraphs.length,
        pStyleAttr,
        characterStyleId: paragraph.characterStyleId,
        normalizeStyleIdForXmlAttribute,
        escapeXml,
        toIdmlText,
      });
    }
    const runs = paragraph.characterRuns?.length
      ? paragraph.characterRuns
      : [{ text: paragraph.text, characterStyleId: paragraph.characterStyleId }];
    const charNodes: OrderedXmlNode[] = runs.map((run) => {
      const charAttrs: Record<string, string> = {};
      const styleId = run.characterStyleId ?? paragraph.characterStyleId;
      if (styleId) {
        charAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(styleId);
      }
      return {
        CharacterStyleRange: [{ Content: [{ '#text': escapeXml(toIdmlText(run.text)) }] }],
        ...(Object.keys(charAttrs).length > 0 ? { ':@': charAttrs } : {}),
      };
    });
    const lastRun = charNodes[charNodes.length - 1]!;
    const lastRunTag = getOrderedTagName(lastRun)!;
    if (index < paragraphs.length - 1) {
      lastRun[lastRunTag] = [...getOrderedChildren(lastRun, lastRunTag), { Br: [] }];
    }
    return {
      ParagraphStyleRange: charNodes,
      ':@': {
        '@_AppliedParagraphStyle': pStyleAttr,
      },
    };
  });
}

/**
 * Replace an active simple Story's paragraphs using an order-preserving XML AST.
 * Preserves XML declarations, processing instructions, root/Story attributes,
 * and Story metadata siblings (Properties, StoryPreference, InCopyExportOption),
 * while strictly failing closed on DOCTYPE/ENTITY or unsupported rich markup.
 */
export function rewriteStoryXml(sourceXml: string, paragraphs: ComposeIdmlParagraph[]): string {
  assertXmlSafeNoEntities(sourceXml, 'Story.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Target Story XML is malformed: ${validation.err.msg}`);
  }

  const ast = storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, 'Story.xml');
  const { storyNode, storyTagName } = locateSingleStoryNode(ast);
  const storyChildren = getOrderedChildren(storyNode, storyTagName);
  const { firstParagraphIdx, lastParagraphIdx } = findParagraphRangeBounds(storyChildren);
  const replacementNodes = buildReplacementParagraphNodes(paragraphs);

  const updatedChildren: OrderedXmlNode[] = [
    ...storyChildren.slice(0, firstParagraphIdx),
    ...replacementNodes,
    ...storyChildren.slice(lastParagraphIdx + 1),
  ];
  storyNode[storyTagName] = updatedChildren;

  const built = storyXmlBuilder.build(ast);
  const builtValidation = XMLValidator.validate(built, { allowBooleanAttributes: false });
  if (builtValidation !== true) {
    throw new Error(`Composed Story XML failed validation: ${builtValidation.err.msg}`);
  }
  return built;
}

export function rewriteStoryEntryBuffer(
  sourceBuffer: Buffer,
  filePath: string,
  paragraphs: ComposeIdmlParagraph[],
): Buffer {
  const decodedXml = decodeAndValidateXmlBuffer(sourceBuffer, filePath);
  return Buffer.from(rewriteStoryXml(decodedXml, paragraphs), 'utf8');
}
