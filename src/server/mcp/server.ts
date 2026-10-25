import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ProjectRepository } from '../repository.ts';

const ProjectId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const ProjectListOutput = z.array(z.object({
  projectId: z.string(), name: z.string(), publicationTitle: z.string(), createdAt: z.string(), isSampleData: z.boolean(),
}).strict());
const OverviewOutput = z.object({
  project: z.object({ projectId: z.string(), name: z.string(), publicationTitle: z.string(), createdAt: z.string(), isSampleData: z.boolean() }).strict(),
  files: z.array(z.object({ fileId: z.string(), projectId: z.string(), kind: z.string(), sizeBytes: z.number(), sha256: z.string(), status: z.string(), proofKind: z.string(), isSampleData: z.boolean() }).strict()),
  issuePlans: z.array(z.object({ planId: z.string(), projectId: z.string(), issueTitle: z.string(), issueNumber: z.string(), version: z.number(), status: z.string(), targetPageBudget: z.number(), nativeLayoutVerified: z.boolean(), isSampleData: z.boolean() }).strict()),
  counts: z.object({ idmlReports: z.number(), articles: z.number(), compositions: z.number() }).strict(),
}).strict();

/** Create a read-only MCP facade over the existing project repository. */
export function createFolioWeaveMcpServer(repository: ProjectRepository): McpServer {
  const server = new McpServer({ name: 'folioweave-services', version: '1.0.0' });

  server.registerTool('list_projects', {
    title: 'List FolioWeave projects',
    description: 'List projects visible to this local FolioWeave process. Returns names and project identity only.',
    inputSchema: z.object({}).strict(),
  }, async () => {
    const projects = repository.listProjects().map(({ projectId, name, publicationTitle, createdAt, isSampleData }) => ({
      projectId, name, publicationTitle, createdAt, isSampleData,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(ProjectListOutput.parse(projects)) }] };
  });

  server.registerTool('get_project_overview', {
    title: 'Get project structural overview',
    description: 'Return bounded project, file identity, and issue-plan metadata. Never returns manuscript text, source bytes, or binary assets.',
    inputSchema: z.object({ projectId: ProjectId }).strict(),
  }, async ({ projectId }) => {
    const snapshot = repository.getWorkspaceSnapshot(projectId);
    if (!snapshot) return { isError: true, content: [{ type: 'text', text: 'Project not found' }] };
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
    return { content: [{ type: 'text', text: JSON.stringify(OverviewOutput.parse(result)) }] };
  });
  return server;
}
