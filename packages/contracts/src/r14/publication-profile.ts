import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { EditorialContentRoleSchema } from './archetype-design-profile.ts';
import {
  ProvenanceRichLayoutArchetypeSchema,
  SynthesizedDesignRuleSchema,
} from './design-dna.ts';

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SafeLabelSchema = z.string().trim().min(1).max(160);

export const PublicationEraSummarySchema = z.object({
  eraId: z.string().trim().min(1).max(120),
  label: SafeLabelSchema,
  startIssueNumber: z.number().int().positive().nullable().default(null),
  endIssueNumber: z.number().int().positive().nullable().default(null),
  trimWidthMm: z.number().positive().finite().nullable().default(null),
  trimHeightMm: z.number().positive().finite().nullable().default(null),
  defaultColumns: z.number().int().min(1).max(12).nullable().default(null),
}).strict();
export type PublicationEraSummary = z.infer<typeof PublicationEraSummarySchema>;

export const PublicationSourceDigestSchema = z.object({
  sha256: Sha256HexSchema,
  role: z.enum(['interior', 'cover', 'proof', 'template']),
  issueLabel: z.string().trim().min(1).max(80).optional(),
  ingestedAt: z.string().datetime().optional(),
}).strict();
export type PublicationSourceDigest = z.infer<typeof PublicationSourceDigestSchema>;

export const PublicationRecurringSectionSchema = z.object({
  sectionId: z.string().trim().min(1).max(120),
  label: SafeLabelSchema,
  role: EditorialContentRoleSchema,
  expectedStartParity: z.enum(['recto', 'verso', 'any']).default('any'),
  preferredArchetypeIds: z.array(z.string().trim().min(1).max(160)).max(64).default([]),
  minPages: z.number().int().positive().optional(),
  maxPages: z.number().int().positive().optional(),
  recurringOpeningPattern: z.string().trim().min(1).max(256).optional(),
}).strict();
export type PublicationRecurringSection = z.infer<typeof PublicationRecurringSectionSchema>;

export const PublicationFixedPageSchema = z.object({
  pageId: z.string().trim().min(1).max(120),
  label: SafeLabelSchema,
  kind: z.enum([
    'cover',
    'masthead',
    'colophon',
    'toc',
    'ad',
    'back-cover',
    'divider',
    'other',
  ]),
  pageNumberOrRule: z.string().trim().min(1).max(120),
  parity: z.enum(['recto', 'verso', 'any']).default('any'),
  locked: z.boolean().default(true),
}).strict();
export type PublicationFixedPage = z.infer<typeof PublicationFixedPageSchema>;

export const PublicationAdSlotSchema = z.object({
  slotId: z.string().trim().min(1).max(120),
  label: SafeLabelSchema,
  placementRule: z.enum(['fixed-page', 'recto-only', 'verso-only', 'flexible-section-boundary']),
  preferredPageNumbers: z.array(z.number().int().positive()).max(64).default([]),
  fullPage: z.boolean().default(true),
  required: z.boolean().default(false),
}).strict();
export type PublicationAdSlot = z.infer<typeof PublicationAdSlotSchema>;

export const PublicationExceptionRuleSchema = z.object({
  exceptionId: z.string().trim().min(1).max(120),
  scope: z.enum(['section', 'archetype', 'typography', 'folio', 'imagery', 'issue']),
  condition: z.string().trim().min(1).max(512),
  action: z.string().trim().min(1).max(512),
  rationale: z.string().trim().min(1).max(512),
  approvedByEditor: z.boolean().default(false),
}).strict();
export type PublicationExceptionRule = z.infer<typeof PublicationExceptionRuleSchema>;

export const PublicationProfileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  profileId: z.string().trim().min(1).max(128),
  version: z.number().int().positive(),
  publicationId: z.string().trim().min(1).max(128),
  publicationName: SafeLabelSchema,
  era: PublicationEraSummarySchema,
  sourceDigests: z.array(PublicationSourceDigestSchema).max(256),
  layoutArchetypes: z.array(ProvenanceRichLayoutArchetypeSchema).max(512),
  typographyRules: z.array(SynthesizedDesignRuleSchema).max(512),
  recurringSections: z.array(PublicationRecurringSectionSchema).max(256),
  fixedPages: z.array(PublicationFixedPageSchema).max(256),
  adSlots: z.array(PublicationAdSlotSchema).max(256),
  exceptions: z.array(PublicationExceptionRuleSchema).max(256),
  invalidatedByReferenceChange: z.boolean(),
  referenceDigestSetHash: Sha256HexSchema.optional(),
  approvalStatus: z.enum(['draft', 'editor-reviewed', 'invalidated']).default('draft'),
  updatedAt: z.string().datetime(),
}).strict();
export type PublicationProfile = z.infer<typeof PublicationProfileSchema>;

export const PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT = 'folioweave-publication-profile-bundle-v1' as const;

export const PortablePublicationProfileBundleSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  bundleFormat: z.literal(PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT),
  exportedAt: z.string().datetime(),
  profileSha256: Sha256HexSchema,
  portableRulesOnly: z.literal(true),
  excludesPrivateAssets: z.literal(true),
  profile: PublicationProfileSchema,
}).strict();
export type PortablePublicationProfileBundle = z.infer<typeof PortablePublicationProfileBundleSchema>;
