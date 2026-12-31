export {
  SCHEMA_VERSION,
} from './r14/schema-version.ts';

export {
  ProvenanceStatusSchema,
  ArchetypeSourceEvidenceSchema,
  EditorialContentRoleSchema,
  LayoutArchetypeSchema,
  DesignRuleSchema,
  DesignProfileSchema,
  type ProvenanceStatus,
  type ArchetypeSourceEvidence,
  type EditorialContentRole,
  type LayoutArchetype,
  type DesignRule,
  type DesignProfile,
} from './r14/archetype-design-profile.ts';

export {
  CanonicalProofKindSchema,
  LegacyUploadedFileProofKindSchema,
  UploadedFileCanonicalProofKindSchema,
  UploadedFileProofKindInputSchema,
  normalizeProofKind,
  normalizeUploadedFileProofKind,
  UploadedFileProofKindSchema,
  UploadedFileKindSchema,
  isConsistentUploadedFileProofKind,
  UploadedFileRecordSchema,
  ProjectRecordSchema,
  AIArticleProposalSchema,
  type CanonicalProofKind,
  type LegacyUploadedFileProofKind,
  type UploadedFileCanonicalProofKind,
  type UploadedFileProofKindInput,
  type UploadedFileProofKind,
  type UploadedFileKind,
  type UploadedFileRecord,
  type NormalizedUploadedFileRecord,
  type ProjectRecord,
  type AIArticleProposal,
} from './r14/project-files-and-ai.ts';
