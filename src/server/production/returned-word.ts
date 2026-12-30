import { inspectIdmlArchiveSession } from '../../../packages/idml-core/src/index.ts';
import { parseSafeDocxXml } from '../../../packages/docx-core/src/safe-xml-parser.ts';
import { eligibleStories } from '../agent-layout.ts';
import { wordReviewMaterial } from '../word-review-material.ts';
import type { ProjectRepository } from '../repository.ts';
import type { IrDocument } from './w01-note-review/types.ts';

// Only plain IDML text, rectangular cells and inline notes are comparable here.
// Unknown text-bearing elements invalidate the comparison, never skip them.
type Node = Record<string, unknown>;
const reject = (): never => {
  throw new Error('RETURNED_STORY_REQUIRES_REVIEW');
};
function children(n: Node, name: string): Node[] {
  const value = n[name];
  return Array.isArray(value) ? value : reject();
}
function attr(n: Node, name: string) {
  const attributes = n[':@'] as Record<string, string> | undefined;
  return attributes?.['@_' + name];
}
function elements(nodes: Node[]) {
  return nodes.filter((n) => !(typeof n['#text'] === 'string' && !n['#text'].trim()));
}
function inline(nodes: Node[]): Node[] {
  const result: Node[] = [];
  for (const n of elements(nodes)) {
    if ('CharacterStyleRange' in n) {
      for (const item of elements(children(n, 'CharacterStyleRange'))) result.push(item);
    } else result.push(n);
  }
  return result;
}
function content(node: Node) {
  return children(node, 'Content')
    .map((n) => (typeof n['#text'] === 'string' ? n['#text'] : reject()))
    .join('');
}
function paragraphParts(node: Node) {
  const parts = inline(children(node, 'ParagraphStyleRange'));
  const last = parts.at(-1);
  if (last && 'Br' in last) {
    if (children(last, 'Br').length) reject();
    parts.pop();
  }
  return parts;
}
function plainParagraphs(nodes: Node[]) {
  return elements(nodes)
    .map((p) => {
      const parts = paragraphParts(p);
      return parts.map(content).join('');
    })
    .join('\n');
}
type Block = IrDocument['blocks'][number];
type Table = Extract<Block, { kind: 'table' }>;
type Cell = Table['table']['rows'][number]['cells'][number];
type Paragraph = Extract<Block, { kind: 'paragraph' }>;
type Notes = Map<string, IrDocument['notes']['definitions'][number]>;

function readCells(node: Node) {
  const cells = new Map<string, string>();
  for (const part of elements(children(node, 'Table'))) {
    if ('Row' in part || 'Column' in part) {
      if (elements(children(part, 'Row' in part ? 'Row' : 'Column')).length) reject();
      continue;
    }
    const key = attr(part, 'Name');
    if (!key || cells.has(key)) return reject();
    if (['ColumnSpan', 'RowSpan'].some((name) => (attr(part, name) ?? '1') !== '1')) reject();
    cells.set(key, plainParagraphs(children(part, 'Cell')));
  }
  return cells;
}

function simpleCell(cell: Cell) {
  if (cell.gridSpan !== 1 || cell.nestedTables.length) return false;
  return cell.verticalMerge === 'none' && cell.horizontalMerge === 'none';
}

function compareTable(node: Node, block: Table) {
  const cells = readCells(node);
  const matches = block.table.rows.every((row, r) =>
    row.cells.every((cell) => {
      const key = cell.gridStart + ':' + r;
      if (!simpleCell(cell) || cells.get(key) !== cell.text) return false;
      return cells.delete(key);
    }),
  );
  return matches && cells.size === 0;
}

function consumeNote(
  part: Node,
  ref: Paragraph['noteReferences'][number] | undefined,
  offset: number,
  remaining: Notes,
) {
  const tag = 'Footnote' in part ? 'Footnote' : 'Endnote' in part ? 'Endnote' : reject();
  if (!ref || ref.kind !== tag.toLowerCase() || ref.anchorUtf16 !== offset) return false;
  const key = ref.kind + '/' + ref.noteId;
  const note = remaining.get(key);
  if (note?.resolution !== 'linked') return false;
  if (plainParagraphs(children(part, tag)) !== note.text) return false;
  return remaining.delete(key);
}

function matchesBlock(block: Block, node: Node, remaining: Notes) {
  const parts = paragraphParts(node);
  if (block.kind === 'table') return parts.length === 1 && compareTable(parts[0], block);
  if (block.kind !== 'paragraph') return reject();
  let text = '',
    index = 0;
  for (const part of parts) {
    if ('Content' in part) text += content(part);
    else if (!consumeNote(part, block.noteReferences[index++], text.length, remaining)) return false;
  }
  return index === block.noteReferences.length && text === block.text;
}

function readStory(bytes: Buffer, storyId: string) {
  const doc = elements(parseSafeDocxXml<Node[]>(bytes, 'Story.xml')).filter(
    (n) => !('?xml' in n || '?aid' in n),
  );
  if (doc.length !== 1) reject();
  const stories = elements(children(doc[0], 'idPkg:Story'));
  if (stories.length !== 1 || attr(stories[0], 'Self') !== storyId) reject();
  const paragraphs = elements(children(stories[0], 'Story')).filter((n) => {
    if (!('StoryPreference' in n || 'InCopyExportOption' in n)) return true;
    if (elements(children(n, 'StoryPreference' in n ? 'StoryPreference' : 'InCopyExportOption')).length)
      reject();
    return false;
  });
  return paragraphs;
}

export function compareReturnedStory(ir: IrDocument, bytes: Buffer, storyId: string) {
  const paragraphs = readStory(bytes, storyId);
  const remaining: Notes = new Map(ir.notes.definitions.map((n) => [n.kind + '/' + n.id, n]));
  const differences: number[] = [];
  if (remaining.size !== ir.notes.definitions.length || !ir.blocks.length) reject();
  for (let i = 0; i < Math.max(ir.blocks.length, paragraphs.length); i++) {
    const block = ir.blocks[i];
    const node = paragraphs[i];
    if (!block || !node || !matchesBlock(block, node, remaining)) differences.push(i + 1);
  }
  return {
    scope: 'structural-idml-text-only',
    sourceBlocks: ir.blocks.length,
    returnedBlocks: paragraphs.length,
    textMatches: !differences.length && !remaining.size && !ir.notes.issues.length,
    unmatchedNotes: remaining.size,
    differenceCount: differences.length,
    firstDifferences: differences.slice(0, 20),
    nativeVerified: false,
    formattingVerified: false,
    editorReviewRequired: true,
    publicationApproved: false,
  };
}

export async function returnedWordReview(
  repo: ProjectRepository,
  input: {
    projectId: string;
    fileId: string;
    sourceSha256: string;
    layoutFileId: string;
    layoutSha256: string;
    storyRef: string;
  },
) {
  const file = repo.getFile(input.layoutFileId);
  if (!file || file.projectId !== input.projectId) return reject();
  if (file.kind !== 'idml' || file.isSampleData) return reject();
  if (file.status !== 'parsed' || file.sha256 !== input.layoutSha256) return reject();
  const bytes = repo.getFileBuffer(file.fileId);
  if (!bytes) return reject();
  const session = await inspectIdmlArchiveSession(bytes, { fileId: file.fileId, fileName: 'returned.idml' });
  const story = eligibleStories(session.report).get(input.storyRef)?.story;
  if (session.sha256 !== input.layoutSha256 || session.report.status !== 'parsed') return reject();
  if (!story || session.storiesById.get(story.storyId)?.length !== 1) return reject();
  const entry = session.entries.get(story.filePath);
  if (!entry) return reject();
  const material = await wordReviewMaterial(repo, input.projectId, input.fileId, input.sourceSha256);
  return {
    ...compareReturnedStory(material.ir, entry.buffer, story.storyId),
    sourceSha256: input.sourceSha256,
    layoutSha256: session.sha256,
    storyRef: input.storyRef,
    sourceDisposition: material.summary.disposition,
    editorialFindings: material.summary.editorialFindings.length,
    links: material.summary.links,
    assets: material.summary.assets,
  };
}
