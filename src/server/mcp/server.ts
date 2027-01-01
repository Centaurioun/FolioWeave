import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ISSUE_NUMBER_MAX_LENGTH,
  ISSUE_TITLE_MAX_LENGTH,
  normalizeBoundedDisplayText,
  PROJECT_NAME_MAX_LENGTH,
  PUBLICATION_TITLE_MAX_LENGTH,
  UploadedFileProofKindSchema,
} from '../../../packages/contracts/src/index.ts';
import type { ProjectRepository } from '../repository.ts';
import { READ_MAX_BYTES } from './read-contract.ts';
import { stripControlAndBidiChars } from './untrusted-label.ts';

const ProjectId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const MCP_MAX_RESPONSE_BYTES = READ_MAX_BYTES;
export const MCP_OUTPUT_LIMITS = Object.freeze({
  projects: 100,
  filesPerProject: 200,
  plansPerProject: 100,
  maxListBytes: READ_MAX_BYTES,
  maxOverviewBytes: READ_MAX_BYTES * 3,
});
const BoundedId = z.string().min(1).max(128);
const ProjectNameText = z.string().min(1).max(PROJECT_NAME_MAX_LENGTH);
const PublicationTitleText = z.string().min(1).max(PUBLICATION_TITLE_MAX_LENGTH);
const IssueTitleText = z.string().min(1).max(ISSUE_TITLE_MAX_LENGTH);
const IssueNumberText = z.string().min(1).max(ISSUE_NUMBER_MAX_LENGTH);
const Timestamp = z.string().min(1).max(64);
const ProjectListOutput = z.array(z.object({
  projectId: BoundedId, name: ProjectNameText, publicationTitle: PublicationTitleText, createdAt: Timestamp, isSampleData: z.boolean(),
}).strict());
const OverviewOutput = z.object({
  project: z.object({ projectId: BoundedId, name: ProjectNameText, publicationTitle: PublicationTitleText, createdAt: Timestamp, isSampleData: z.boolean() }).strict(),
  files: z.array(z.object({ fileId: BoundedId, projectId: BoundedId, kind: z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']), sizeBytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/i), status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']), proofKind: UploadedFileProofKindSchema, isSampleData: z.boolean() }).strict()),
  issuePlans: z.array(z.object({ planId: BoundedId, projectId: BoundedId, issueTitle: IssueTitleText, issueNumber: IssueNumberText, version: z.number().int().nonnegative(), status: z.enum(['proposed', 'approved', 'processing', 'structurally-validated', 'native-verified', 'failed']), targetPageBudget: z.number().int().nonnegative(), nativeLayoutVerified: z.boolean(), isSampleData: z.boolean() }).strict()),
  counts: z.object({ idmlReports: z.number(), articles: z.number(), compositions: z.number() }).strict(),
}).strict();

export function boundedProjectionReply(schema: z.ZodTypeAny, value: unknown, maxBytes: number) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return { isError: true, content: [{ type: 'text' as const, text: 'INVALID_PROJECTION' }] };
  }
  const text = JSON.stringify(parsed.data);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { isError: true, content: [{ type: 'text' as const, text: 'RESULT_TOO_LARGE' }] };
  }
  return { content: [{ type: 'text' as const, text }] };
}

/** Create a read-only MCP facade over the existing project repository. */
export function createFolioWeaveMcpServer(repository: ProjectRepository, read: () => Promise<ProjectRepository> = async () => repository): McpServer {
  const server = new McpServer({ name: 'folioweave-services', version: '1.0.0' });

  server.registerTool('list_projects', {
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    title: 'List FolioWeave projects',
    description: 'List projects visible to this local FolioWeave process. Returns names and project identity only.',
    inputSchema: z.object({}).strict(),
  }, async () => {
    const current = await read().catch(() => null);
    if (!current) return { isError: true, content: [{ type: 'text', text: 'WORKSPACE_UNAVAILABLE' }] };
    const records = current.listProjects();
    if (records.length > MCP_OUTPUT_LIMITS.projects) return { isError: true, content: [{ type: 'text', text: `Project result exceeds limit (${MCP_OUTPUT_LIMITS.projects})` }] };
    const projects = records.map(({ projectId, name, publicationTitle, createdAt, isSampleData }) => ({
      projectId,
      name: normalizeBoundedDisplayText(stripControlAndBidiChars(name), PROJECT_NAME_MAX_LENGTH),
      publicationTitle: normalizeBoundedDisplayText(stripControlAndBidiChars(publicationTitle), PUBLICATION_TITLE_MAX_LENGTH),
      createdAt,
      isSampleData,
    }));
    return boundedProjectionReply(ProjectListOutput, projects, MCP_OUTPUT_LIMITS.maxListBytes);
  });

  server.registerTool('get_project_overview', {
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    title: 'Get project structural overview',
    description: 'Return bounded project, file identity, and issue-plan metadata. Never returns manuscript text, source bytes, or binary assets.',
    inputSchema: z.object({ projectId: ProjectId }).strict(),
  }, async ({ projectId }) => {
    const current = await read().catch(() => null);
    if (!current) return { isError: true, content: [{ type: 'text', text: 'WORKSPACE_UNAVAILABLE' }] };
    const overview = current.getProjectOverview(projectId);
    if (!overview) return { isError: true, content: [{ type: 'text', text: 'Project not found' }] };
    if (overview.files.length > MCP_OUTPUT_LIMITS.filesPerProject || overview.issuePlans.length > MCP_OUTPUT_LIMITS.plansPerProject) {
      return { isError: true, content: [{ type: 'text', text: `Project overview exceeds result limits (files ${MCP_OUTPUT_LIMITS.filesPerProject}, plans ${MCP_OUTPUT_LIMITS.plansPerProject})` }] };
    }
    const result = {
      project: (({ projectId, name, publicationTitle, createdAt, isSampleData }) => ({
        projectId,
        name: normalizeBoundedDisplayText(stripControlAndBidiChars(name), PROJECT_NAME_MAX_LENGTH),
        publicationTitle: normalizeBoundedDisplayText(stripControlAndBidiChars(publicationTitle), PUBLICATION_TITLE_MAX_LENGTH),
        createdAt,
        isSampleData,
      }))(overview.project),
      files: overview.files.map(({ fileId, projectId: owner, kind, sizeBytes, sha256, status, proofKind, isSampleData }) => ({
        fileId, projectId: owner, kind, sizeBytes, sha256, status, proofKind, isSampleData,
      })),
      issuePlans: overview.issuePlans.map(({ planId, projectId: owner, issueTitle, issueNumber, version, status, targetPageBudget, nativeLayoutVerified, isSampleData }) => ({
        planId,
        projectId: owner,
        issueTitle: normalizeBoundedDisplayText(stripControlAndBidiChars(issueTitle), ISSUE_TITLE_MAX_LENGTH),
        issueNumber: normalizeBoundedDisplayText(stripControlAndBidiChars(issueNumber), ISSUE_NUMBER_MAX_LENGTH),
        version,
        status,
        targetPageBudget,
        nativeLayoutVerified,
        isSampleData,
      })),
      counts: overview.counts,
    };
    return boundedProjectionReply(OverviewOutput, result, MCP_OUTPUT_LIMITS.maxOverviewBytes);
  });
  return server;
}
