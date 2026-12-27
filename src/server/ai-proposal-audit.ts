import crypto from 'node:crypto';
import {
  AIArticleProposalSchema,
  PersistedAIProposalAuditRecordSchema,
  SCHEMA_VERSION,
  type AIArticleProposal,
  type PersistedAIProposalAuditRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';

export interface AIProposalAuditStoreContext {
  projects: Map<string, ProjectRecord>;
  files: Map<string, UploadedFileRecord>;
  articles: Map<string, StructuredArticle>;
  aiProposalAuditLog: Map<string, PersistedAIProposalAuditRecord>;
  assertWritable: () => void;
  persist: () => void;
}

export function listProjectAIProposals(
  auditLog: Map<string, PersistedAIProposalAuditRecord>,
  projectId: string,
): PersistedAIProposalAuditRecord[] {
  return [...auditLog.values()]
    .filter((record) => record.projectId === projectId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function recordProjectAIProposal(
  ctx: AIProposalAuditStoreContext,
  input: {
    projectId: string;
    articleId: string;
    sourceDigest: string;
    consentGrantId: string;
    proposal: AIArticleProposal;
  },
): PersistedAIProposalAuditRecord {
  ctx.assertWritable();
  const project = ctx.projects.get(input.projectId);
  const candidateArticle = ctx.articles.get(input.articleId);
  const sourceFile = candidateArticle ? ctx.files.get(candidateArticle.sourceFileId) : undefined;
  const article = candidateArticle && sourceFile?.projectId === input.projectId ? candidateArticle : undefined;
  if (!project || !article) throw new Error('AI_ARTICLE_NOT_FOUND');
  const validatedProposal = AIArticleProposalSchema.parse(input.proposal);
  const now = new Date().toISOString();
  const record = PersistedAIProposalAuditRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    proposalId: `aiprop-${crypto.randomUUID()}`,
    projectId: input.projectId,
    articleId: input.articleId,
    sourceDigest: input.sourceDigest,
    consentGrantId: input.consentGrantId,
    proposal: validatedProposal,
    decisionStatus: 'pending',
    appliedArchetypeId: null,
    createdAt: now,
    updatedAt: now,
    decidedAt: null,
  });
  ctx.aiProposalAuditLog.set(record.proposalId, record);
  ctx.persist();
  return record;
}

export function recordProjectAIProposalDecision(
  ctx: AIProposalAuditStoreContext,
  input: {
    projectId: string;
    proposalId: string;
    decision: 'accepted' | 'dismissed';
    appliedArchetypeId?: string;
  },
): PersistedAIProposalAuditRecord {
  ctx.assertWritable();
  const existing = ctx.aiProposalAuditLog.get(input.proposalId);
  if (!existing || existing.projectId !== input.projectId) {
    throw new Error('AI_PROPOSAL_NOT_FOUND');
  }
  const candidateArticle = ctx.articles.get(existing.articleId);
  const sourceFile = candidateArticle ? ctx.files.get(candidateArticle.sourceFileId) : undefined;
  const article = candidateArticle && sourceFile?.projectId === input.projectId ? candidateArticle : undefined;
  if (input.decision === 'accepted') {
    if (!article || article.sourceSha256 !== existing.sourceDigest) {
      throw new Error('AI_PROPOSAL_STALE');
    }
    if (!input.appliedArchetypeId || !existing.proposal.recommendedArchetypeIds.includes(input.appliedArchetypeId)) {
      throw new Error('AI_PROPOSAL_ARCHETYPE_INVALID');
    }
  }
  const now = new Date().toISOString();
  const updated = PersistedAIProposalAuditRecordSchema.parse({
    ...existing,
    decisionStatus: input.decision,
    appliedArchetypeId: input.decision === 'accepted' ? (input.appliedArchetypeId ?? null) : null,
    updatedAt: now,
    decidedAt: now,
  });
  ctx.aiProposalAuditLog.set(updated.proposalId, updated);
  ctx.persist();
  return updated;
}
