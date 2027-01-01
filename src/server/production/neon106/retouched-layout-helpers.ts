import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { inspectIdmlArchiveSession } from '../../../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../../../packages/idml-core/src/composer/index.ts';
import type { ProjectRepository } from '../../repository.ts';
import { fingerprint } from '../../agent-proposal-store.ts';
import { IssueError } from '../issue.ts';

export const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export const escapeXmlText = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function throwRevisionConflict(position: number, paragraph: number): never {
  throw new IssueError('MANUAL_REVISION_REQUIRED_' + position + '_' + paragraph);
}

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type ProjectFile = NonNullable<ReturnType<ProjectRepository['getFile']>>;
type IdmlSession = Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;

export interface RetouchEditRecord {
  fromParagraph?: number;
  position: number;
  paragraph: number;
  before: number;
  after: number;
  previousText?: string;
  revisedText?: string;
}

export interface RetouchPreservedRecord {
  position: number;
  paragraph: number;
}

function isValidBasePlan(
  base: ReturnType<ProjectRepository['getIssuePlan']>,
  origin: NonNullable<IssuePlan['derivedFrom']>,
  projectId: string,
): base is IssuePlan {
  if (!base || base.isSampleData) return false;
  return base.version === origin.version && base.projectId === projectId;
}

function isValidRetouchedFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
): file is ProjectFile {
  if (!file || file.isSampleData) return false;
  return file.kind === 'idml' && file.projectId === projectId && file.status === 'parsed';
}

function hasValidRetouchedBytes(bytes: Buffer | undefined, file: ProjectFile, layoutSha256: string): bytes is Buffer {
  if (!bytes || bytes.length !== file.sizeBytes) return false;
  return file.sha256 === layoutSha256 && sha256Hex(bytes) === file.sha256;
}

function reusesBaseLayoutFile(repo: ProjectRepository, base: IssuePlan, file: ProjectFile): boolean {
  return base.articles.some((a) => {
    if (a.targetIssueFileId === file.fileId) return true;
    return repo.getFile(a.targetIssueFileId ?? '')?.sha256 === file.sha256;
  });
}

export function validateDistinctRetouchedSource(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  origin: NonNullable<IssuePlan['derivedFrom']>;
  layoutFileId: string;
  layoutSha256: string;
}): { base: IssuePlan; file: ProjectFile; bytes: Buffer } {
  const { repo, plan, origin, layoutFileId, layoutSha256 } = ctx;
  const base = repo.getIssuePlan(origin.planId);
  const file = repo.getFile(layoutFileId);
  const bytes = repo.getFileBuffer(layoutFileId);
  if (!isValidBasePlan(base, origin, plan.projectId) || !isValidRetouchedFile(file, plan.projectId)) {
    throw new IssueError('DISTINCT_RETOUCHED_LAYOUT_REQUIRED');
  }
  if (!hasValidRetouchedBytes(bytes, file, layoutSha256) || reusesBaseLayoutFile(repo, base, file)) {
    throw new IssueError('DISTINCT_RETOUCHED_LAYOUT_REQUIRED');
  }
  return { base, file, bytes };
}

function isSectionLocked(plan: IssuePlan, sectionId: string | undefined): boolean {
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === sectionId && s.locked));
}

function isArticleTargetMatching(
  oldArticle: IssuePlan['articles'][number],
  revisedArticle: IssuePlan['articles'][number],
): boolean {
  if (!oldArticle.targetStoryId || oldArticle.bindingStatus !== 'confirmed') return false;
  return (
    revisedArticle.targetStoryId === oldArticle.targetStoryId &&
    revisedArticle.targetIssueFileId === oldArticle.targetIssueFileId
  );
}

export function validateChangeArticles(
  base: IssuePlan,
  plan: IssuePlan,
  position: number,
): { oldArticle: IssuePlan['articles'][number]; revisedArticle: IssuePlan['articles'][number] } {
  const oldArticle = base.articles.find((a) => a.position === position);
  const revisedArticle = plan.articles.find((a) => a.position === position);
  if (!oldArticle || !revisedArticle) throwRevisionConflict(position, 0);
  if (oldArticle.locked || revisedArticle.locked) throwRevisionConflict(position, 0);
  if (!isArticleTargetMatching(oldArticle, revisedArticle)) throwRevisionConflict(position, 0);
  if (isSectionLocked(base, oldArticle.sectionId) || isSectionLocked(plan, revisedArticle.sectionId)) {
    throwRevisionConflict(position, 0);
  }
  return { oldArticle, revisedArticle };
}

export function decodeSafeStoryXml(entryBuffer: Buffer, position: number): string {
  const xml = entryBuffer.toString('utf8');
  if (!Buffer.from(xml).equals(entryBuffer)) throwRevisionConflict(position, 0);
  const stripped = xml.replace(/^(?:\uFEFF)?\s*(?:<\?xml[^<>?]*\?>\s*)?(?:<\?aid\s[^<>?]*\?>\s*)*/, '');
  if (/<!|<\?(?!xml\s)/.test(stripped)) throwRevisionConflict(position, 0);
  return xml;
}

interface CompiledBlock {
  kind: string;
  styleName?: string | null;
  text: string;
  codePointCount: number;
  fieldReferences: unknown[];
  hyperlinks: unknown[];
  revisions: unknown[];
  media: unknown[];
  noteReferences: unknown[];
  unsupportedConstructs: unknown[];
  runs: Array<{ text: string; formatting: unknown }>;
}

export function hasUnsupportedParagraphFeatures(block: CompiledBlock): boolean {
  const collections = [
    block.fieldReferences,
    block.hyperlinks,
    block.revisions,
    block.media,
    block.noteReferences,
    block.unsupportedConstructs,
  ];
  return collections.some((items) => items.length > 0);
}

function isParagraphPairUnsupported(before: CompiledBlock, after: CompiledBlock): boolean {
  if (before.kind !== 'paragraph' || after.kind !== 'paragraph') return true;
  if (before.styleName !== after.styleName) return true;
  return hasUnsupportedParagraphFeatures(before) || hasUnsupportedParagraphFeatures(after);
}

// Word may split a continuous style across runs when saving. Compare spans
// without changing the source runs, source IDs or the InDesign style ranges.
function formattedSpans(block: CompiledBlock) {
  if (block.runs.map(run => run.text).join('') !== block.text) return null;
  const spans: {format: string; text: string}[] = [];
  for (const run of block.runs) {
    const format = fingerprint(run.formatting);
    const last = spans.at(-1);
    if (last?.format === format && last.text && run.text) last.text += run.text;
    else spans.push({format, text: run.text});
  }
  return spans;
}

function haveSameFormattedRuns(before: CompiledBlock, after: CompiledBlock): boolean {
  const left = formattedSpans(before);
  const right = formattedSpans(after);
  return !!left && !!right && fingerprint(left) === fingerprint(right);
}

function isPlainEditableParagraph(ctx: {
  currentText: string;
  before: CompiledBlock;
  after: CompiledBlock;
  part: string;
  nodes: RegExpMatchArray[];
}): boolean {
  const { currentText, before, after, part, nodes } = ctx;
  if (currentText !== before.text) return false;
  if (!before.text || !after.text) return false;
  if (nodes.length !== 1 || (part.match(/<CharacterStyleRange[\s>]/g) ?? []).length !== 1) return false;
  if (/[\u0000-\u001f\u2028\u2029]/u.test(before.text + after.text)) return false;
  const left = formattedSpans(before);
  const right = formattedSpans(after);
  return left?.length === 1 && right?.length === 1 && left[0].format === right[0].format;
}

interface ParagraphContentSplice {
  start: number;
  end: number;
  oldRaw: string;
  replacement: string;
}

function resolveParagraphContentSplice(ctx: {
  span: RegExpMatchArray;
  currentText: string;
  before: CompiledBlock;
  after: CompiledBlock;
  position: number;
  paragraph: number;
}): ParagraphContentSplice {
  const { span, currentText, before, after, position, paragraph } = ctx;
  const part = span[0];
  const nodes = [...part.matchAll(/<Content>([^<]*)<\/Content>/g)];
  if (!isPlainEditableParagraph({ currentText, before, after, part, nodes })) {
    throwRevisionConflict(position, paragraph);
  }
  const start = span.index! + nodes[0].index! + 9;
  const oldRaw = nodes[0][1];
  return {
    start,
    end: start + oldRaw.length,
    oldRaw,
    replacement: escapeXmlText(after.text),
  };
}

function recordParagraphEdit(ctx: {
  before: CompiledBlock;
  after: CompiledBlock;
  position: number;
  paragraph: number;
  localReview: boolean;
  edits: RetouchEditRecord[];
  reviewBytes: number;
}): number {
  const { before, after, position, paragraph, localReview, edits } = ctx;
  const reviewBytes = ctx.reviewBytes + Buffer.byteLength(before.text) + Buffer.byteLength(after.text);
  if (reviewBytes > 2 * 1024 * 1024) throw new IssueError('REVISION_LIMIT');
  edits.push({
    ...(localReview ? { previousText: before.text, revisedText: after.text } : {}),
    position,
    paragraph,
    before: before.codePointCount,
    after: after.codePointCount,
  });
  return reviewBytes;
}

export function applyParagraphTextPatch(ctx: {
  xml: string;
  span: RegExpMatchArray;
  currentText: string;
  before: CompiledBlock;
  after: CompiledBlock;
  position: number;
  paragraph: number;
  localReview: boolean;
  edits: RetouchEditRecord[];
  reviewBytes: number;
}): { xml: string; reviewBytes: number } {
  const { span, currentText, before, after, position, paragraph, localReview, edits } = ctx;
  const splice = resolveParagraphContentSplice({ span, currentText, before, after, position, paragraph });
  const xml = ctx.xml.slice(0, splice.start) + splice.replacement + ctx.xml.slice(splice.end);
  const reviewBytes = recordParagraphEdit({ before, after, position, paragraph, localReview, edits, reviewBytes: ctx.reviewBytes });
  if (edits.length > 500 || Buffer.byteLength(xml) > 16 * 1024 * 1024) {
    throw new IssueError('REVISION_LIMIT');
  }
  return { xml, reviewBytes };
}

function preserveUnchangedParagraph(before: CompiledBlock, after: CompiledBlock, text: string,
  position: number, paragraph: number, preserved: RetouchPreservedRecord[]) {
  if (!haveSameFormattedRuns(before, after)) throwRevisionConflict(position, paragraph);
  if (text !== before.text) preserved.push({ position, paragraph });
}

function collectParagraphSplice(ctx: {
  span: RegExpMatchArray;
  currentText: string;
  before: CompiledBlock;
  after: CompiledBlock;
  position: number;
  paragraph: number;
  localReview: boolean;
  edits: RetouchEditRecord[];
  reviewBytes: number;
  xmlByteLength: number;
}): { splice: ParagraphContentSplice; reviewBytes: number; xmlByteLength: number } {
  const splice = resolveParagraphContentSplice({
    span: ctx.span,
    currentText: ctx.currentText,
    before: ctx.before,
    after: ctx.after,
    position: ctx.position,
    paragraph: ctx.paragraph,
  });
  const reviewBytes = recordParagraphEdit({
    before: ctx.before,
    after: ctx.after,
    position: ctx.position,
    paragraph: ctx.paragraph,
    localReview: ctx.localReview,
    edits: ctx.edits,
    reviewBytes: ctx.reviewBytes,
  });
  const xmlByteLength =
    ctx.xmlByteLength + Buffer.byteLength(splice.replacement) - Buffer.byteLength(splice.oldRaw);
  if (ctx.edits.length > 500 || xmlByteLength > 16 * 1024 * 1024) {
    throw new IssueError('REVISION_LIMIT');
  }
  return { splice, reviewBytes, xmlByteLength };
}

function applyParagraphSplices(xml: string, splices: ParagraphContentSplice[]): string {
  if (splices.length === 0) return xml;
  const chunks: string[] = [];
  let cursor = 0;
  for (let k = splices.length - 1; k >= 0; k--) {
    const splice = splices[k];
    chunks.push(xml.slice(cursor, splice.start), splice.replacement);
    cursor = splice.end;
  }
  chunks.push(xml.slice(cursor));
  return chunks.join('');
}

export function patchStoryParagraphs(ctx: {
  xml: string;
  beforeBlocks: CompiledBlock[];
  afterBlocks: CompiledBlock[];
  current: ReturnType<typeof extractStoryParagraphsFromXml>;
  spans: RegExpMatchArray[];
  position: number;
  localReview: boolean;
  edits: RetouchEditRecord[];
  preserved: RetouchPreservedRecord[];
  reviewBytes: number;
}): { xml: string; expected: string[]; reviewBytes: number } {
  const { beforeBlocks, afterBlocks, current, spans, position, localReview, edits, preserved } = ctx;
  let { reviewBytes } = ctx;
  const expected = current.map((p) => p.text);
  let xmlByteLength = Buffer.byteLength(ctx.xml);
  const splices: ParagraphContentSplice[] = [];

  for (let i = beforeBlocks.length - 1; i >= 0; i--) {
    const before = beforeBlocks[i];
    const after = afterBlocks[i];
    const paragraph = i + 1;
    if (isParagraphPairUnsupported(before, after)) throwRevisionConflict(position, paragraph);

    if (before.text === after.text) {
      preserveUnchangedParagraph(before, after, current[i].text, position, paragraph, preserved);
      continue;
    }

    const step = collectParagraphSplice({
      span: spans[i],
      currentText: current[i].text,
      before,
      after,
      position,
      paragraph,
      localReview,
      edits,
      reviewBytes,
      xmlByteLength,
    });
    reviewBytes = step.reviewBytes;
    xmlByteLength = step.xmlByteLength;
    splices.push(step.splice);
    expected[i] = after.text;
  }

  return { xml: applyParagraphSplices(ctx.xml, splices), expected, reviewBytes };
}

function doReopenedEntriesMatch(
  reopened: IdmlSession,
  entries: Array<[string, { buffer: Buffer }]>,
  patched: Map<string, Buffer>,
): boolean {
  if (reopened.report.status !== 'parsed' || reopened.entries.size !== entries.length) return false;
  return !entries.some(([name, e]) => !reopened.entries.get(name)?.buffer.equals(patched.get(name) ?? e.buffer));
}

function arePlansAtSameVersion(repo: ProjectRepository, plan: IssuePlan, base: IssuePlan): boolean {
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) return false;
  return repo.getIssuePlan(base.planId)?.version === base.version;
}

export async function packageAndVerifyRetouchedCopy(ctx: {
  repo: ProjectRepository;
  session: IdmlSession;
  patched: Map<string, Buffer>;
  plan: IssuePlan;
  base: IssuePlan;
}): Promise<{ kind: 'copy'; bytes: Buffer; sha256: string; validationStatus: 'structural' }> {
  const { repo, session, patched, plan, base } = ctx;
  const zip = new JSZip();
  const entries = [...session.entries].sort(([x], [y]) => Number(y === 'mimetype') - Number(x === 'mimetype'));
  for (const [name, item] of entries) {
    zip.file(name, patched.get(name) ?? item.buffer, {
      createFolders: false,
      date: new Date('2000-01-01T00:00:00Z'),
      compression: name === 'mimetype' ? 'STORE' : 'DEFLATE',
    });
  }
  const output = await zip.generateAsync({ type: 'nodebuffer' });
  const reopened = await inspectIdmlArchiveSession(output, { fileId: 'revision-copy', fileName: 'revision.idml' });
  if (!doReopenedEntriesMatch(reopened, entries, patched) || !arePlansAtSameVersion(repo, plan, base)) {
    throw new IssueError('REVISION_COPY_CHANGED');
  }
  return { kind: 'copy' as const, bytes: output, sha256: sha256Hex(output), validationStatus: 'structural' as const };
}
