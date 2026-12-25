import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ProjectRepository } from '../repository.ts';
import { READ_MAX_BYTES } from './read-contract.ts';

const ProjectId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const MCP_OUTPUT_LIMITS = Object.freeze({ projects: 100, filesPerProject: 200, plansPerProject: 100, maxBytes: READ_MAX_BYTES });
const BoundedId = z.string().min(1).max(128);
const ShortText = z.string().min(1).max(256);
const LongText = z.string().min(1).max(512);
const Timestamp = z.string().min(1).max(64);
const ProjectListOutput = z.array(z.object({
  projectId: BoundedId, name: ShortText, publicationTitle: LongText, createdAt: Timestamp, isSampleData: z.boolean(),
}).strict());
const OverviewOutput = z.object({
  project: z.object({ projectId: BoundedId, name: ShortText, publicationTitle: LongText, createdAt: Timestamp, isSampleData: z.boolean() }).strict(),
  files: z.array(z.object({ fileId: BoundedId, projectId: BoundedId, kind: z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']), sizeBytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/i), status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']), proofKind: z.enum(['source-proof-pdf', 'approximate-idml-preview', 'none']), isSampleData: z.boolean() }).strict()),
  issuePlans: z.array(z.object({ planId: BoundedId, projectId: BoundedId, issueTitle: LongText, issueNumber: z.string().min(1).max(32), version: z.number().int().nonnegative(), status: z.enum(['proposed', 'approved', 'processing', 'structurally-validated', 'native-verified', 'failed']), targetPageBudget: z.number().int().nonnegative(), nativeLayoutVerified: z.boolean(), isSampleData: z.boolean() }).strict()),
  counts: z.object({ idmlReports: z.number(), articles: z.number(), compositions: z.number() }).strict(),
}).strict();

function serializeBoundedOutput(schema: z.ZodTypeAny, value: unknown, validationErrorText: string, byteLimitErrorText: string) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return { isError: true as const, content: [{ type: 'text' as const, text: validationErrorText }] };
  }
  const text = JSON.stringify(parsed.data);
  if (Buffer.byteLength(text, 'utf8') > READ_MAX_BYTES) {
    return { isError: true as const, content: [{ type: 'text' as const, text: byteLimitErrorText }] };
  }
  return { content: [{ type: 'text' as const, text }] };
}

/** Create a read-only MCP facade over the existing project repository. */
export function createFolioWeaveMcpServer(repository: ProjectRepository): McpServer {
  const server = new McpServer({ name: 'folioweave-services', version: '1.0.0' });

  server.registerTool('list_projects', {
    title: 'List FolioWeave projects',
    description: 'List projects visible to this local FolioWeave process. Returns names and project identity only.',
    inputSchema: z.object({}).strict(),
  }, async () => {
    const records = repository.listProjects();
    if (records.length > MCP_OUTPUT_LIMITS.projects) return { isError: true, content: [{ type: 'text', text: `Project result exceeds limit (${MCP_OUTPUT_LIMITS.projects})` }] };
    const projects = records.map(({ projectId, name, publicationTitle, createdAt, isSampleData }) => ({
      projectId, name, publicationTitle, createdAt, isSampleData,
    }));
    return serializeBoundedOutput(
      ProjectListOutput,
      projects,
      'Project list output failed validation',
      'Project list result exceeds byte limit',
    );
  });

  server.registerTool('get_project_overview', {
    title: 'Get project structural overview',
    description: 'Return bounded project, file identity, and issue-plan metadata. Never returns manuscript text, source bytes, or binary assets.',
    inputSchema: z.object({ projectId: ProjectId }).strict(),
  }, async ({ projectId }) => {
    const snapshot = repository.getWorkspaceSnapshot(projectId);
    if (!snapshot) return { isError: true, content: [{ type: 'text', text: 'Project not found' }] };
    if (snapshot.files.length > MCP_OUTPUT_LIMITS.filesPerProject || snapshot.issuePlans.length > MCP_OUTPUT_LIMITS.plansPerProject) {
      return { isError: true, content: [{ type: 'text', text: `Project overview exceeds result limits (files ${MCP_OUTPUT_LIMITS.filesPerProject}, plans ${MCP_OUTPUT_LIMITS.plansPerProject})` }] };
    }
    const result = {
      project: (({ projectId, name, publicationTitle, createdAt, isSampleData }) => ({ projectId, name, publicationTitle, createdAt, isSampleData }))(snapshot.project),
      files: snapshot.files.map(({ fileId, projectId: owner, kind, sizeBytes, sha256, status, proofKind, isSampleData }) => ({
        fileId, projectId: owner, kind, sizeBytes, sha256, status, proofKind, isSampleData,
      })),
      issuePlans: snapshot.issuePlans.map(({ planId, projectId: owner, issueTitle, issueNumber, version, status, targetPageBudget, nativeLayoutVerified, isSampleData }) => ({
        planId, projectId: owner, issueTitle, issueNumber, version, status, targetPageBudget, nativeLayoutVerified, isSampleData,
      })),
      counts: { idmlReports: Object.keys(snapshot.idmlReports).length, articles: snapshot.articles.length, compositions: snapshot.issueCompositions.length },
    };
    return serializeBoundedOutput(
      OverviewOutput,
      result,
      'Project overview output failed validation',
      'Project overview result exceeds byte limit',
    );
  });
  return server;
}
