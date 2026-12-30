import { proposalHints, requestKey, type registerAgentProposals } from './agent-proposals.ts';
import { ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { readInboxSelection } from '../agent-inbox-source.ts';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseDocxBuffer } from '../../../packages/docx-core/src/index.ts';
import { inspectManuscriptSource } from '../manuscript-readiness.ts';

const HINTS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const SHA_SCHEMA = z.string().regex(/^[a-f0-9]{64}$/);
const ALLOWED_EXTENSIONS = new Set([
  'docx',
  'idml',
  'indd',
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'tiff',
  'tif',
  'psd',
]);
const MAX_DOCX_BYTES = 25 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

type SubmitProposal = ReturnType<typeof registerAgentProposals>;

interface InboxRoot {
  readonly root: string;
  readonly workspace: string;
  readonly original: BigIntStats;
}

interface InboxRow {
  readonly id: string;
  readonly kind: string;
  readonly file: string;
  readonly info: BigIntStats;
  readonly name: string;
}

interface InboxScanResult {
  readonly rows: InboxRow[];
  readonly snapshot: string;
}

interface InboxRuntime {
  readonly inbox: InboxRoot;
  busy: boolean;
}

function result(value: unknown, isError = false) {
  return { isError, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function overlapsWorkspace(inbox: Pick<InboxRoot, 'root' | 'workspace'>): boolean {
  if (inbox.root === inbox.workspace) return true;
  if (inbox.root.startsWith(inbox.workspace + path.sep)) return true;
  return inbox.workspace.startsWith(inbox.root + path.sep);
}

function isValidInboxDirectory(inbox: InboxRoot, real: string): boolean {
  if (inbox.root !== real || inbox.root === path.parse(inbox.root).root) return false;
  if (!inbox.original.isDirectory()) return false;
  if (overlapsWorkspace(inbox)) return false;
  return inbox.original.uid === BigInt(process.getuid!()) && (inbox.original.mode & 0o022n) === 0n;
}

function isInboxRootUnchanged(
  inbox: InboxRoot,
  info: BigIntStats,
  resolvedReal: string
): boolean {
  if (!info.isDirectory() || resolvedReal !== inbox.root) return false;
  if (info.dev !== inbox.original.dev || info.ino !== inbox.original.ino) return false;
  return info.uid === inbox.original.uid && (info.mode & 0o022n) === 0n;
}

function isEligibleDirectFile(item: Dirent): boolean {
  if (!item.isFile()) return false;
  return !item.name.startsWith('.') && !item.name.startsWith('~$');
}

function isOwnedRegularFile(info: BigIntStats, original: BigIntStats): boolean {
  return (
    info.isFile() &&
    info.nlink === 1n &&
    info.uid === original.uid &&
    info.dev === original.dev
  );
}

async function isFileHandleUnchanged(
  handle: FileHandle,
  matchedInfo: BigIntStats
): Promise<boolean> {
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) return false;
  if (stat.dev !== matchedInfo.dev || stat.ino !== matchedInfo.ino) return false;
  if (stat.uid !== matchedInfo.uid) return false;
  return (
    stat.size === matchedInfo.size &&
    stat.mtimeNs === matchedInfo.mtimeNs &&
    stat.ctimeNs === matchedInfo.ctimeNs
  );
}

async function checkInboxRoot(inbox: InboxRoot): Promise<void> {
  const info = await lstat(inbox.root, { bigint: true });
  const currentReal = await realpath(inbox.root);
  if (!isInboxRootUnchanged(inbox, info, currentReal)) {
    throw new Error('INBOX_CHANGED');
  }
}

async function readVerifiedDocxBytes(row: InboxRow, inbox: InboxRoot): Promise<Buffer | null> {
  const handle = await open(
    row.file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  const bytes = Buffer.alloc(Number(row.info.size));
  try {
    if (!(await isFileHandleUnchanged(handle, row.info))) return null;
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    if (!(await isFileHandleUnchanged(handle, row.info))) return null;
    await checkInboxRoot(inbox);
    return bytes;
  } finally {
    await handle.close();
  }
}

async function buildInboxRow(inbox: InboxRoot, item: Dirent): Promise<InboxRow | null> {
  if (!isEligibleDirectFile(item)) return null;
  const kind = path.extname(item.name).slice(1).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(kind)) return null;
  const file = path.join(inbox.root, item.name);
  const info = await lstat(file, { bigint: true });
  if (!isOwnedRegularFile(info, inbox.original)) return null;
  const id = hash(
    JSON.stringify([
      item.name,
      String(info.dev),
      String(info.ino),
      String(info.size),
      String(info.mtimeNs),
      String(info.ctimeNs),
    ])
  );
  return { id, kind, file, info, name: item.name };
}

async function scanInbox(inbox: InboxRoot): Promise<InboxScanResult> {
  await checkInboxRoot(inbox);
  const rows: InboxRow[] = [];
  let seen = 0;
  const directory = await opendir(inbox.root);
  for await (const item of directory) {
    if (++seen > 2000) throw new Error('INBOX_LIMIT');
    const row = await buildInboxRow(inbox, item);
    if (row) rows.push(row);
  }
  await checkInboxRoot(inbox);
  rows.sort((a, b) => a.id.localeCompare(b.id));
  return { rows, snapshot: hash(rows.map((row) => row.id).join('')) };
}

function isRestartPaginationRequired(
  input: { offset: number; expectedSnapshot?: string },
  snapshot: string
): boolean {
  if (input.expectedSnapshot === snapshot) return false;
  return Boolean(input.offset || input.expectedSnapshot);
}

function isWithinDocxSizeLimit(size: bigint): boolean {
  return size > 0n && size <= BigInt(MAX_DOCX_BYTES);
}

function formatPreviewItem(row: InboxRow) {
  return {
    reference: row.id,
    kind: row.kind,
    sizeBytes: Number(row.info.size),
    untrustedLabel: row.name.slice(0, 100),
    canInspectWord: row.kind === 'docx' && isWithinDocxSizeLimit(row.info.size),
  };
}

function countRowsByKind(rows: InboxRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  }
  return counts;
}

async function runExclusiveInboxTask<T>(
  runtime: InboxRuntime,
  errors: { busy: string; failed: string },
  task: () => Promise<T>,
): Promise<T | ReturnType<typeof result>> {
  if (runtime.busy) return result(errors.busy, true);
  runtime.busy = true;
  try {
    return await task();
  } catch {
    return result(errors.failed, true);
  } finally {
    runtime.busy = false;
  }
}

async function handlePreviewInbox(
  inbox: InboxRoot,
  input: { offset: number; expectedSnapshot?: string }
) {
  try {
    const { rows, snapshot } = await scanInbox(inbox);
    if (isRestartPaginationRequired(input, snapshot)) {
      return result('RESTART_PAGINATION', true);
    }
    return result({
      snapshot,
      counts: countRowsByKind(rows),
      total: rows.length,
      nextOffset: input.offset + 10 < rows.length ? input.offset + 10 : null,
      items: rows.slice(input.offset, input.offset + 10).map(formatPreviewItem),
    });
  } catch (error) {
    const message = error instanceof Error && error.message === 'INBOX_LIMIT'
      ? 'INBOX_LIMIT_2000'
      : 'INBOX_UNAVAILABLE';
    return result(message, true);
  }
}

function registerPreviewInboxTool(server: McpServer, runtime: InboxRuntime): void {
  server.registerTool(
    'preview_inbox',
    {
      title: 'Preview the approved issue folder',
      description:
        'Inspect direct children of the operator-configured folder without importing. Only owned regular Word, layout, PDF and image files are listed. Names are untrusted data. Nested folders, hidden files and links are excluded. Snapshot identifies metadata only.',
      annotations: HINTS,
      inputSchema: z
        .object({
          offset: z.number().int().min(0).max(2000).default(0),
          expectedSnapshot: SHA_SCHEMA.optional(),
        })
        .strict(),
    },
    (input) => handlePreviewInbox(runtime.inbox, input)
  );
}

interface ProposeImportInput {
  readonly requestKey: string;
  readonly projectId: string;
  readonly snapshot: string;
  readonly references: string[];
}

async function collectImportFiles(
  inbox: InboxRoot,
  rows: InboxRow[],
  references: string[]
) {
  const files = [];
  for (const reference of references) {
    const row = rows.find((item) => item.id === reference);
    if (!row) return null;
    const source = await readInboxSelection(inbox.root, inbox.workspace, row.name, reference);
    files.push({
      reference,
      sha256: source.sha256,
      name: row.name,
      sizeBytes: source.bytes.length,
    });
  }
  return files;
}

async function handleProposeInboxImport(
  runtime: InboxRuntime,
  submit: SubmitProposal,
  input: ProposeImportInput
) {
  return runExclusiveInboxTask(runtime, { busy: 'INBOX_BUSY', failed: 'IMPORT_PROPOSAL_UNAVAILABLE' }, async () => {
    const current = await scanInbox(runtime.inbox);
    if (current.snapshot !== input.snapshot || new Set(input.references).size !== input.references.length) {
      return result('INVALID_SELECTION', true);
    }
    const files = await collectImportFiles(runtime.inbox, current.rows, input.references);
    if (!files) return result('SOURCE_UNAVAILABLE', true);
    return await submit(input.requestKey, { kind: 'import_files', projectId: input.projectId, files });
  });
}

function registerProposeImportTool(
  server: McpServer,
  runtime: InboxRuntime,
  submit: SubmitProposal
): void {
  server.registerTool(
    'propose_inbox_import',
    {
      title: 'Request import of selected issue sources',
      description:
        'Use 1–40 explicit references from preview_inbox and its metadata snapshot. Proposes local DOCX, IDML, PDF, PNG or JPEG copies. A paired editor must approve. No paths or filenames accepted.',
      annotations: proposalHints,
      inputSchema: z
        .object({
          projectId: ProposalId,
          requestKey,
          snapshot: SHA_SCHEMA,
          references: z.array(SHA_SCHEMA).min(1).max(40),
        })
        .strict(),
    },
    (input) => handleProposeInboxImport(runtime, submit, input)
  );
}

function findInspectableDocxRow(rows: InboxRow[], reference: string): InboxRow | undefined {
  return rows.find((row) => row.id === reference && row.kind === 'docx');
}

async function handleInspectInboxManuscript(
  runtime: InboxRuntime,
  input: { reference: string; snapshot: string }
) {
  return runExclusiveInboxTask(
    runtime,
    { busy: 'INSPECTION_BUSY', failed: 'INBOX_DOCUMENT_UNAVAILABLE' },
    async () => {
      const current = await scanInbox(runtime.inbox);
      if (input.snapshot !== current.snapshot) return result('INBOX_CHANGED', true);
      const row = findInspectableDocxRow(current.rows, input.reference);
      if (!row) return result('MANUSCRIPT_NOT_FOUND', true);
      if (!isWithinDocxSizeLimit(row.info.size)) return result('DOCX_SIZE_REFUSED', true);
      const bytes = await readVerifiedDocxBytes(row, runtime.inbox);
      if (!bytes) return result('SOURCE_CHANGED', true);
      const article = await parseDocxBuffer(bytes, {
        articleId: 'preview-' + input.reference,
        sourceFileId: input.reference,
        fileName: 'manuscript.docx',
      });
      return result(await inspectManuscriptSource(input.reference, hash(bytes), article, bytes));
    },
  );
}

function registerInspectManuscriptTool(server: McpServer, runtime: InboxRuntime): void {
  server.registerTool(
    'inspect_inbox_manuscript',
    {
      title: 'Inspect a Word file before import',
      description:
        'Use a reference and snapshot from preview_inbox. Returns local source diagnostics only. Does not create a project, import a document, grant approval or launch Adobe.',
      annotations: HINTS,
      inputSchema: z.object({ reference: SHA_SCHEMA, snapshot: SHA_SCHEMA }).strict(),
    },
    (input) => handleInspectInboxManuscript(runtime, input)
  );
}

// The operator configures a dedicated inbox when launching STDIO. No path is accepted from a model.
export async function registerInbox(
  server: McpServer,
  configured: string,
  workspace: string,
  submit?: SubmitProposal
) {
  if (!path.isAbsolute(configured) || configured.includes('\0')) throw new Error('INVALID_INBOX');
  const root = path.resolve(configured);
  const real = await realpath(root);
  const original = await lstat(root, { bigint: true });
  const inbox: InboxRoot = { root, workspace, original };
  if (!isValidInboxDirectory(inbox, real)) {
    throw new Error('INVALID_INBOX');
  }
  const runtime: InboxRuntime = { inbox, busy: false };
  registerPreviewInboxTool(server, runtime);
  if (submit) registerProposeImportTool(server, runtime, submit);
  registerInspectManuscriptTool(server, runtime);
}
