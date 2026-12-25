import crypto from 'node:crypto';
import JSZip from 'jszip';
import { z } from 'zod';
import {
  EditorialContentRoleSchema,
  ProjectRecordSchema,
  SCHEMA_VERSION,
  UploadedFileRecordSchema,
  type UploadedFileRecord,
} from '../../contracts/src/common.ts';
import type { StructuredArticle } from '../../contracts/src/docx.ts';
import type { IdmlInspectionReport } from '../../contracts/src/idml.ts';
import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../../contracts/src/issue-plan.ts';
import { validateStoryTarget, type EditOperation, type SemanticDocumentContext } from '../../contracts/src/native-authority.ts';
import { inspectIdmlBuffer } from '../../idml-core/src/index.ts';
import {
  compileDocxFidelity,
  type DocxFidelityCompilationResult,
  parseDocxBuffer,
} from '../../docx-core/src/index.ts';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from '../../renderer-contracts/src/index.ts';
import {
  evaluateSyntheticPilotObservation,
  PILOT_READ_ONLY_CAPABILITIES,
  type PilotHostObservation,
  type PilotProbeRequest,
  PilotProbeRequestSchema,
  type PilotTrustedContext,
} from '../../native-bridge/src/pilot-protocol.ts';
import {
  buildIssueProductionOutput,
  type IssueProductionOutput,
} from '../../../src/server/production-output.ts';

/**
 * FW-6.1.1 — Production Corpus Protocol, Admission Schemas & Redistributable
 * Synthetic Multi-Article Golden Issue Fixtures.
 *
 * PRIVACY & HONESTY INVARIANTS (AGENTS.md #4 & #7):
 * - All fixtures produced by this module are 100% synthetic and redistributable.
 * - Never embeds private manuscripts, commercial fonts, `.indd` binaries, or
 *   fabricated real-magazine evaluation timings.
 * - Deterministic ZIP timestamps ensure reproducible byte-for-byte SHA-256 digests.
 */

const FIXED_ZIP_DATE = new Date('2026-01-01T00:00:00.000Z');
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
const SAFE_ENTRY_ID_REGEX = /^[A-Za-z0-9._:-]+$/;
const SAFE_ERA_REGEX = /^[A-Za-z0-9._:-]+$/;

export function computeSha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// 1. CORPUS ADMISSION & PARTITION ISOLATION SCHEMAS
// ---------------------------------------------------------------------------

export const CorpusArtifactKindSchema = z.enum([
  'idml',
  'indd',
  'pdf',
  'docx',
  'image',
  'timing-sheet',
]);
export type CorpusArtifactKind = z.infer<typeof CorpusArtifactKindSchema>;

export const CorpusRightsStatusSchema = z.enum([
  'synthetic-redistributable',
  'owner-held-restricted',
  'cleared-research-only',
]);
export type CorpusRightsStatus = z.infer<typeof CorpusRightsStatusSchema>;

export const CorpusHoldoutPartitionSchema = z.enum([
  'synthetic-dev',
  'synthetic-golden',
  'private-dev',
  'private-holdout',
  'owner-timing-eval',
]);
export type CorpusHoldoutPartition = z.infer<typeof CorpusHoldoutPartitionSchema>;

export const CorpusStorageScopeSchema = z.enum([
  'tracked-synthetic',
  'gitignored-local-private',
]);
export type CorpusStorageScope = z.infer<typeof CorpusStorageScopeSchema>;

export const CorpusContentRoleSchema = z.union([
  EditorialContentRoleSchema,
  z.literal('multi-article-issue'),
  z.literal('timing-baseline'),
]);
export type CorpusContentRole = z.infer<typeof CorpusContentRoleSchema>;

export const CorpusExpectedStoryGuardsSchema = z
  .object({
    activeStoryIds: z.array(z.string().min(1)),
    orphanStoryIds: z.array(z.string().min(1)),
    masterOnlyStoryIds: z.array(z.string().min(1)),
    hiddenStoryIds: z.array(z.string().min(1)),
  })
  .strict();

export const CorpusManifestEntrySchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    entryId: z.string().min(1).max(128).regex(SAFE_ENTRY_ID_REGEX),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (name) =>
          !name.includes('/') &&
          !name.includes('\\') &&
          !name.includes('..') &&
          !name.includes('\0'),
        'Corpus manifest fileName must be a safe basename without path separators or traversal.'
      ),
    artifactKind: CorpusArtifactKindSchema,
    rightsStatus: CorpusRightsStatusSchema,
    publicationEra: z.string().min(1).max(128).regex(SAFE_ERA_REGEX),
    sourceSha256: z.string().regex(SHA256_HEX_REGEX),
    byteLength: z.number().int().nonnegative(),
    syntheticVsReal: z.enum(['synthetic', 'real']),
    holdoutPartition: CorpusHoldoutPartitionSchema,
    storageScope: CorpusStorageScopeSchema,
    locale: z.string().min(2).max(32),
    contentRoles: z.array(CorpusContentRoleSchema).min(1),
    expectedStoryGuards: CorpusExpectedStoryGuardsSchema.optional(),
    notes: z.string().max(1000).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.syntheticVsReal === 'synthetic') {
      if (entry.rightsStatus !== 'synthetic-redistributable') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rightsStatus'],
          message: 'CORPUS_ISOLATION_VIOLATION: synthetic entries must have rightsStatus "synthetic-redistributable".',
        });
      }
      if (entry.holdoutPartition !== 'synthetic-dev' && entry.holdoutPartition !== 'synthetic-golden') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['holdoutPartition'],
          message: 'CORPUS_ISOLATION_VIOLATION: synthetic entries cannot enter private or owner-timing partitions.',
        });
      }
      if (entry.storageScope !== 'tracked-synthetic') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['storageScope'],
          message: 'CORPUS_ISOLATION_VIOLATION: synthetic entries must use storageScope "tracked-synthetic".',
        });
      }
      if (entry.artifactKind === 'indd') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['artifactKind'],
          message: 'CORPUS_HONESTY_VIOLATION: synthetic fixtures must never fabricate native .indd binaries.',
        });
      }
    } else {
      if (entry.rightsStatus === 'synthetic-redistributable') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rightsStatus'],
          message: 'CORPUS_ISOLATION_VIOLATION: real entries cannot be marked "synthetic-redistributable".',
        });
      }
      if (entry.holdoutPartition === 'synthetic-dev' || entry.holdoutPartition === 'synthetic-golden') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['holdoutPartition'],
          message: 'CORPUS_ISOLATION_VIOLATION: real entries cannot enter synthetic partitions.',
        });
      }
      if (entry.storageScope !== 'gitignored-local-private') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['storageScope'],
          message: 'CORPUS_ISOLATION_VIOLATION: real entries must use storageScope "gitignored-local-private".',
        });
      }
    }
  });

export type CorpusManifestEntry = z.infer<typeof CorpusManifestEntrySchema>;

export const CorpusManifestSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    manifestId: z.string().min(1).max(128).regex(SAFE_ENTRY_ID_REGEX),
    corpusKind: z.enum(['synthetic-only', 'local-private-only']),
    generatedAt: z.string().datetime(),
    entries: z.array(CorpusManifestEntrySchema).min(1),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenIds = new Set<string>();
    const seenScopedFiles = new Set<string>();
    for (const [idx, entry] of manifest.entries.entries()) {
      if (seenIds.has(entry.entryId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', idx, 'entryId'],
          message: `Duplicate entryId in corpus manifest: ${entry.entryId}`,
        });
      }
      seenIds.add(entry.entryId);

      const scopedFile = `${entry.holdoutPartition}:${entry.publicationEra}:${entry.fileName}`;
      if (seenScopedFiles.has(scopedFile)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', idx, 'fileName'],
          message: `Duplicate fileName in partition/era scope: ${scopedFile}`,
        });
      }
      seenScopedFiles.add(scopedFile);

      if (manifest.corpusKind === 'synthetic-only' && entry.syntheticVsReal !== 'synthetic') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', idx, 'syntheticVsReal'],
          message: 'CORPUS_ISOLATION_VIOLATION: synthetic-only manifest cannot admit real entries.',
        });
      }
      if (manifest.corpusKind === 'local-private-only' && entry.syntheticVsReal !== 'real') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', idx, 'syntheticVsReal'],
          message: 'CORPUS_ISOLATION_VIOLATION: local-private-only manifest must admit only real entries.',
        });
      }
    }
  });

export type CorpusManifest = z.infer<typeof CorpusManifestSchema>;

export const DesignerTimingRecordSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    trialId: z.string().min(1).max(128).regex(SAFE_ENTRY_ID_REGEX),
    issueEra: z.string().min(1).max(128).regex(SAFE_ERA_REGEX),
    holdoutEntryId: z.string().min(1).max(128).regex(SAFE_ENTRY_ID_REGEX),
    condition: z.enum(['manual-baseline', 'folioweave-assisted']),
    taskScope: z.enum([
      'issue-plan',
      'manuscript-intake',
      'story-binding',
      'native-placement',
      'preflight-qc',
    ]),
    activeMinutes: z.number().finite().nonnegative(),
    editorialProseMismatchCount: z.number().int().nonnegative(),
    orphanOrWrongStoryBindCount: z.number().int().nonnegative(),
    oversetAndPreflightErrorCount: z.number().int().nonnegative(),
    operatorNotes: z.string().min(1).max(2000),
    recordedAt: z.string().datetime(),
  })
  .strict();

export type DesignerTimingRecord = z.infer<typeof DesignerTimingRecordSchema>;

// ---------------------------------------------------------------------------
// 2. DETERMINISTIC ZIP PACKAGING HELPER
// ---------------------------------------------------------------------------

interface DeterministicZipEntry {
  path: string;
  data: string | Buffer;
  compression?: 'STORE' | 'DEFLATE';
}

async function buildDeterministicZip(entries: ReadonlyArray<DeterministicZipEntry>): Promise<Buffer> {
  const zip = new JSZip();
  for (const entry of entries) {
    const comp = entry.compression ?? 'DEFLATE';
    zip.file(entry.path, entry.data, {
      date: FIXED_ZIP_DATE,
      createFolders: false,
      compression: comp,
      compressionOptions: comp === 'STORE' ? undefined : { level: 6 },
    });
  }
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/zip',
    platform: 'UNIX',
  });
}

// ---------------------------------------------------------------------------
// 3. SYNTHETIC MULTI-SPREAD GOLDEN IDML TEMPLATES
// ---------------------------------------------------------------------------

const SYNTHETIC_IDML_CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="designmap.xml" media-type="text/xml"/>
  </rootfiles>
</container>`;

const SYNTHETIC_IDML_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_pstyle_root">
    <ParagraphStyle Self="ParagraphStyle/Baslik_Ana" Name="Baslik_Ana" PointSize="32">
      <Properties>
        <AppliedFont type="string">FolioWeaveSynthetic Serif</AppliedFont>
        <Leading type="unit">36</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Alt_Baslik" Name="Alt_Baslik" PointSize="14">
      <Properties>
        <AppliedFont type="string">FolioWeaveSynthetic Sans</AppliedFont>
        <Leading type="unit">19</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="9.5">
      <Properties>
        <AppliedFont type="string">FolioWeaveSynthetic Serif</AppliedFont>
        <Leading type="unit">13.5</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Alinti_Blok" Name="Alinti_Blok" PointSize="11">
      <Properties>
        <AppliedFont type="string">FolioWeaveSynthetic Serif</AppliedFont>
        <Leading type="unit">15</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Dipnot_Metni" Name="Dipnot_Metni" PointSize="7.5">
      <Properties>
        <AppliedFont type="string">FolioWeaveSynthetic Sans</AppliedFont>
        <Leading type="unit">10</Leading>
      </Properties>
    </ParagraphStyle>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="u_cstyle_root">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="$ID/[No character style]"/>
    <CharacterStyle Self="CharacterStyle/Vurgu_Italik" Name="Vurgu_Italik" FontStyle="Italic"/>
    <CharacterStyle Self="CharacterStyle/Konusmaci_Kalin" Name="Konusmaci_Kalin" FontStyle="Bold"/>
    <CharacterStyle Self="CharacterStyle/Atif_UstSimge" Name="Atif_UstSimge" Position="Superscript"/>
  </RootCharacterStyleGroup>
  <RootObjectStyleGroup Self="u_ostyle_root">
    <ObjectStyle Self="ObjectStyle/Metin_Sutunu" Name="Metin_Sutunu"/>
    <ObjectStyle Self="ObjectStyle/Gorsel_Cercevesi" Name="Gorsel_Cercevesi"/>
  </RootObjectStyleGroup>
</idPkg:Styles>`;

const SYNTHETIC_IDML_GRAPHIC_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Graphic xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Color Self="Color/Paper" Name="Paper" Model="Process" Space="CMYK" ColorValue="0 0 0 0"/>
  <Color Self="Color/Black" Name="Black" Model="Process" Space="CMYK" ColorValue="0 0 0 100"/>
  <Color Self="Color/Kiremit_Vurgu" Name="Kiremit_Vurgu" Model="Process" Space="CMYK" ColorValue="12 76 88 6"/>
  <Color Self="Color/Deniz_Lacivert" Name="Deniz_Lacivert" Model="Process" Space="CMYK" ColorValue="90 68 12 4"/>
</idPkg:Graphic>`;

const SYNTHETIC_IDML_FONTS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Fonts xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <FontFamily Self="ff_synth_serif" Name="FolioWeaveSynthetic Serif">
    <Font Self="fn_synth_serif_reg" FontFamily="ff_synth_serif" Name="FolioWeaveSynthetic Serif Regular" PostScriptName="FolioWeaveSynthetic-Serif-Regular" Status="NotAvailable" FontStyleName="Regular" FontStyleNameNative="Regular" FontType="Unknown" FullName="FolioWeaveSynthetic Serif Regular" FullNameNative="FolioWeaveSynthetic Serif Regular" PlatformName="FolioWeaveSynthetic" Version="1.0" WritingScript="0"/>
  </FontFamily>
  <FontFamily Self="ff_synth_sans" Name="FolioWeaveSynthetic Sans">
    <Font Self="fn_synth_sans_reg" FontFamily="ff_synth_sans" Name="FolioWeaveSynthetic Sans Regular" PostScriptName="FolioWeaveSynthetic-Sans-Regular" Status="NotAvailable" FontStyleName="Regular" FontStyleNameNative="Regular" FontType="Unknown" FullName="FolioWeaveSynthetic Sans Regular" FullNameNative="FolioWeaveSynthetic Sans Regular" PlatformName="FolioWeaveSynthetic" Version="1.0" WritingScript="0"/>
  </FontFamily>
</idPkg:Fonts>`;

const SYNTHETIC_IDML_LAYERS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Layer xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Layer Self="layer_main" Name="Ana Dizgi Katmanı" Visible="true" Locked="false" Printable="true"/>
  <Layer Self="layer_hidden" Name="Gizli Editoryal Notlar" Visible="false" Locked="true" Printable="false"/>
</idPkg:Layer>`;

function buildStoryXml(storyId: string, storyTitle: string, paragraphStyle: string, content: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${storyId}" StoryTitle="${storyTitle}">
    <ParagraphStyleRange AppliedParagraphStyle="${paragraphStyle}">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>${content}</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;
}

/**
 * Builds the deterministic multi-spread synthetic magazine golden IDML template:
 * - 3 document spreads (6 pages: 10–15) + 1 master spread
 * - 4 active document stories (including cross-spread threaded stories)
 * - 1 master-spread-only story (`story_master_folio`)
 * - 1 hidden-layer-only story (`story_hidden_note`)
 * - 1 orphan story guard (`Self="uc29"`, unreferenced by any TextFrame)
 */
export async function buildGoldenMagazineMultiSpreadIdmlBuffer(): Promise<Buffer> {
  return buildDeterministicZip([
    { path: 'mimetype', data: 'application/vnd.adobe.indesign-idml-package', compression: 'STORE' },
    { path: 'META-INF/container.xml', data: SYNTHETIC_IDML_CONTAINER_XML },
    { path: 'Resources/Graphic.xml', data: SYNTHETIC_IDML_GRAPHIC_XML },
    { path: 'Resources/Fonts.xml', data: SYNTHETIC_IDML_FONTS_XML },
    { path: 'Resources/Styles.xml', data: SYNTHETIC_IDML_STYLES_XML },
    { path: 'Resources/Layers.xml', data: SYNTHETIC_IDML_LAYERS_XML },
    {
      path: 'designmap.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="doc_golden_mag">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Layer src="Resources/Layers.xml"/>
  <idPkg:MasterSpread src="MasterSpreads/MasterSpread_u_master_A.xml"/>
  <idPkg:Spread src="Spreads/Spread_u_sp1.xml"/>
  <idPkg:Spread src="Spreads/Spread_u_sp2.xml"/>
  <idPkg:Spread src="Spreads/Spread_u_sp3.xml"/>
  <idPkg:Story src="Stories/Story_story_essay_lead.xml"/>
  <idPkg:Story src="Stories/Story_story_academic_main.xml"/>
  <idPkg:Story src="Stories/Story_story_interview_qa.xml"/>
  <idPkg:Story src="Stories/Story_story_review_short.xml"/>
  <idPkg:Story src="Stories/Story_story_master_folio.xml"/>
  <idPkg:Story src="Stories/Story_story_hidden_note.xml"/>
  <idPkg:Story src="Stories/Story_uc29.xml"/>
</Document>`,
    },
    {
      path: 'MasterSpreads/MasterSpread_u_master_A.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="u_master_A">
    <Page Self="mp_A_left" Name="A-Sol" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="mp_A_right" Name="A-Sag" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_master_folio" ParentStory="story_master_folio" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_main" GeometricBounds="800 56 824 280" ItemTransform="1 0 0 1 0 0"/>
  </MasterSpread>
</idPkg:MasterSpread>`,
    },
    {
      path: 'Spreads/Spread_u_sp1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u_sp1">
    <Page Self="p10" Name="10" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p11" Name="11" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_essay_1" ParentStory="story_essay_lead" PreviousTextFrame="n" NextTextFrame="tf_essay_2" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 56 420 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <Rectangle Self="rect_essay_hero" ContentType="GraphicType" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Gorsel_Cercevesi" GeometricBounds="440 56 760 540" ItemTransform="1 0 0 1 0 0">
      <Image Self="img_essay_hero">
        <Link Self="lnk_essay_hero" LinkResourceURI="file:/FolioWeaveSynthetic/Links/marmara_kiyisi_01.tif"/>
      </Image>
    </Rectangle>
    <TextFrame Self="tf_interview_1" ParentStory="story_interview_qa" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 640 760 1135" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`,
    },
    {
      path: 'Spreads/Spread_u_sp2.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u_sp2">
    <Page Self="p12" Name="12" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p13" Name="13" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_essay_2" ParentStory="story_essay_lead" PreviousTextFrame="tf_essay_1" NextTextFrame="n" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_acad_1" ParentStory="story_academic_main" PreviousTextFrame="n" NextTextFrame="tf_acad_2" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 640 760 1135" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_hidden_note" ParentStory="story_hidden_note" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_hidden" GeometricBounds="24 640 60 1135" ItemTransform="1 0 0 1 0 0"/>
  </Spread>
</idPkg:Spread>`,
    },
    {
      path: 'Spreads/Spread_u_sp3.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u_sp3">
    <Page Self="p14" Name="14" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p15" Name="15" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_acad_2" ParentStory="story_academic_main" PreviousTextFrame="tf_acad_1" NextTextFrame="n" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_review_1" ParentStory="story_review_short" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 640 760 1135" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`,
    },
    {
      path: 'Stories/Story_story_essay_lead.xml',
      data: buildStoryXml(
        'story_essay_lead',
        'Açılış Denemesi (Zincirli)',
        'ParagraphStyle/Baslik_Ana',
        'Çağdaş Şiirde Iğdır ve İstanbul İmgeleri: Öğle Gölgesinde Çoğul Üslup.'
      ),
    },
    {
      path: 'Stories/Story_story_academic_main.xml',
      data: buildStoryXml(
        'story_academic_main',
        'Akademik Dosya Metni (Zincirli)',
        'ParagraphStyle/Govde_Metin',
        'Türkçe süreli yayıncılıkta tipografik ölçümler, dipnot hiyerarşisi ve tablo düzeni üzerine sentetik örnek metin.'
      ),
    },
    {
      path: 'Stories/Story_story_interview_qa.xml',
      data: buildStoryXml(
        'story_interview_qa',
        'Atölye Söyleşisi',
        'ParagraphStyle/Govde_Metin',
        'Prof. Dr. Güneş Çağlar ile kurşun hurufattan çağdaş dijital dizgiye geçiş üzerine söyleşi yer tutucusu.'
      ),
    },
    {
      path: 'Stories/Story_story_review_short.xml',
      data: buildStoryXml(
        'story_review_short',
        'Kitap Değerlendirmesi',
        'ParagraphStyle/Govde_Metin',
        'Kısa eleştiri ve kaynakça bölümü için ayrılmış tek sütun etkin öykü.'
      ),
    },
    {
      path: 'Stories/Story_story_master_folio.xml',
      data: buildStoryXml(
        'story_master_folio',
        'Kalıp Sayfa Künyesi',
        'ParagraphStyle/Dipnot_Metni',
        'MİZAN & BELLEK · SENTETİK ALTIN SAYI · SAYFA #'
      ),
    },
    {
      path: 'Stories/Story_story_hidden_note.xml',
      data: buildStoryXml(
        'story_hidden_note',
        'Gizli Katman Üretim Notu',
        'ParagraphStyle/Dipnot_Metni',
        'GİZLİ KATMAN NOTU: Baskıya girmeyen iç kontrol çerçevesi.'
      ),
    },
    {
      path: 'Stories/Story_uc29.xml',
      data: buildStoryXml(
        'uc29',
        'Yetim Öykü Koruması (Self=uc29)',
        'ParagraphStyle/Govde_Metin',
        'UYARI: Self="uc29" yetim öyküsüdür; hiçbir TextFrame tarafından referans alınmaz ve değiştirilmemelidir.'
      ),
    },
  ]);
}

/**
 * Builds the deterministic synthetic academic issue IDML template with 2 document spreads,
 * 1 master spread, 2 active stories, 1 master-only story, and 1 orphan story (`Self="uc29"`).
 */
export async function buildGoldenAcademicIssueIdmlBuffer(): Promise<Buffer> {
  return buildDeterministicZip([
    { path: 'mimetype', data: 'application/vnd.adobe.indesign-idml-package', compression: 'STORE' },
    { path: 'META-INF/container.xml', data: SYNTHETIC_IDML_CONTAINER_XML },
    { path: 'Resources/Graphic.xml', data: SYNTHETIC_IDML_GRAPHIC_XML },
    { path: 'Resources/Fonts.xml', data: SYNTHETIC_IDML_FONTS_XML },
    { path: 'Resources/Styles.xml', data: SYNTHETIC_IDML_STYLES_XML },
    { path: 'Resources/Layers.xml', data: SYNTHETIC_IDML_LAYERS_XML },
    {
      path: 'designmap.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="doc_golden_acad">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Layer src="Resources/Layers.xml"/>
  <idPkg:MasterSpread src="MasterSpreads/MasterSpread_u_acad_master.xml"/>
  <idPkg:Spread src="Spreads/Spread_u_acad_sp1.xml"/>
  <idPkg:Spread src="Spreads/Spread_u_acad_sp2.xml"/>
  <idPkg:Story src="Stories/Story_story_acad_article_1.xml"/>
  <idPkg:Story src="Stories/Story_story_acad_article_2.xml"/>
  <idPkg:Story src="Stories/Story_story_acad_running.xml"/>
  <idPkg:Story src="Stories/Story_uc29.xml"/>
</Document>`,
    },
    {
      path: 'MasterSpreads/MasterSpread_u_acad_master.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="u_acad_master">
    <Page Self="mp_acad_1" Name="A-Akademik" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_acad_running" ParentStory="story_acad_running" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_main" GeometricBounds="28 56 50 540" ItemTransform="1 0 0 1 0 0"/>
  </MasterSpread>
</idPkg:MasterSpread>`,
    },
    {
      path: 'Spreads/Spread_u_acad_sp1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u_acad_sp1">
    <Page Self="ap1" Name="1" AppliedMaster="u_acad_master" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="ap2" Name="2" AppliedMaster="u_acad_master" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_acad_p1_a" ParentStory="story_acad_article_1" PreviousTextFrame="n" NextTextFrame="tf_acad_p1_b" ItemLayer="layer_main" GeometricBounds="72 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <TextFrame Self="tf_acad_p1_b" ParentStory="story_acad_article_1" PreviousTextFrame="tf_acad_p1_a" NextTextFrame="n" ItemLayer="layer_main" GeometricBounds="72 640 760 1135" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`,
    },
    {
      path: 'Spreads/Spread_u_acad_sp2.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u_acad_sp2">
    <Page Self="ap3" Name="3" AppliedMaster="u_acad_master" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_acad_p2_a" ParentStory="story_acad_article_2" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="layer_main" GeometricBounds="72 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`,
    },
    {
      path: 'Stories/Story_story_acad_article_1.xml',
      data: buildStoryXml(
        'story_acad_article_1',
        'Birinci Hakemli Makale',
        'ParagraphStyle/Govde_Metin',
        'Akademik makale birinci yayılım yer tutucusu: yöntem, bulgular ve kaynakça.'
      ),
    },
    {
      path: 'Stories/Story_story_acad_article_2.xml',
      data: buildStoryXml(
        'story_acad_article_2',
        'İkinci Hakemli Makale',
        'ParagraphStyle/Govde_Metin',
        'İkinci akademik makale yer tutucusu: eleştirel değerlendirme ve dizin.'
      ),
    },
    {
      path: 'Stories/Story_story_acad_running.xml',
      data: buildStoryXml(
        'story_acad_running',
        'Üstbilgi Kalıp Öyküsü',
        'ParagraphStyle/Dipnot_Metni',
        'ANADOLU ARAŞTIRMALARI · CİLT 12 · SENTETİK ŞABLON'
      ),
    },
    {
      path: 'Stories/Story_uc29.xml',
      data: buildStoryXml(
        'uc29',
        'Akademik Şablon Yetim Öykü',
        'ParagraphStyle/Govde_Metin',
        'Self="uc29" yetim öyküsü akademik şablonda da değiştirilemez olarak korunmalıdır.'
      ),
    },
  ]);
}

// ---------------------------------------------------------------------------
// 4. TURKISH DIACRITICS & EDITORIAL / ACADEMIC GOLDEN DOCX FIXTURES
// ---------------------------------------------------------------------------

const DOCX_CONTENT_TYPES_WITH_NOTES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
  <Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>
</Types>`;

/**
 * Article 1: Turkish diacritic essay exercising all 12 Turkish special characters
 * (ç/Ç, ğ/Ğ, ı/İ, ö/Ö, ş/Ş, ü/Ü), untrimmed whitespace, and tracked revisions.
 */
export async function buildGoldenTurkishEssayDocxBuffer(): Promise<Buffer> {
  return buildDeterministicZip([
    {
      path: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    },
    {
      path: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Çağdaş Şiirde Iğdır ve İstanbul İmgeleri: Öğle Gölgesinde Çoğul Üslup</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Subtitle"/></w:pPr>
      <w:r><w:t>Ğ, ğ, Ş, ş, İ, ı, Ç, ç, Ö, ö, Ü, ü harflerinin dizgi bütünlüğü sınaması</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Byline"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Yazar: Dr. Öğr. Üyesi Çağrı Şahin</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Lead"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>Iğdır ovasından İstanbul kıyılarına uzanan düşünsel çizgide, güneş ışığı ve şehir gürültüsü biçem çözümlemesinin temel eksenini oluşturur.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. Sözcük Başında ve Sonunda Korunan Boşluklar</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">  Sözcük başı ve sonu boşluğu korunmuş dize: “İyi düşünülmüş ölçü”  </w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Quote"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>“Özgün Türkçe imlâ, büyük İ ile küçük ı arasındaki ince sınırı hiçbir aşamada kaybetmemelidir.”</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Bu çalışmada </w:t></w:r>
      <w:del w:id="21" w:author="Yayım Kurulu" w:date="2026-01-10T10:00:00Z">
        <w:r><w:delText>eski taslak ifade </w:delText></w:r>
      </w:del>
      <w:ins w:id="22" w:author="Yayım Kurulu" w:date="2026-01-10T10:05:00Z">
        <w:r><w:t>doğrulanmış sentetik örnek </w:t></w:r>
      </w:ins>
      <w:r><w:t>ölçüt olarak kullanılmıştır.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`,
    },
  ]);
}

/**
 * Article 2: Academic paper fixture exercising tables, linked + unlinked footnotes,
 * endnotes, external hyperlink relationships, and HYPERLINK / REF / PAGEREF citations.
 */
export async function buildGoldenAcademicPaperDocxBuffer(): Promise<Buffer> {
  return buildDeterministicZip([
    { path: '[Content_Types].xml', data: DOCX_CONTENT_TYPES_WITH_NOTES },
    {
      path: 'word/_rels/document.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdDoi1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://doi.org/10.5555/folioweave.2026.01" TargetMode="External"/>
</Relationships>`,
    },
    {
      path: 'word/footnotes.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="0" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:id="1">
    <w:p><w:r><w:t>Birinci dipnot: Çağdaş Tipografi Yıllığı, Cilt 4, s. 112–118 (İstanbul, 2024).</w:t></w:r></w:p>
  </w:footnote>
  <w:footnote w:id="2">
    <w:p><w:r><w:t>İkinci dipnot: Ayrıntılı istatistiksel ölçüm tablosu sentetik veri kümesinden üretilmiştir.</w:t></w:r></w:p>
  </w:footnote>
  <w:footnote w:id="99">
    <w:p><w:r><w:t>Bağsız arşiv dipnotu (#99): Kayıp muhasebesinde açıkça raporlanmalıdır.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`,
    },
    {
      path: 'word/endnotes.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="0" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>
  <w:endnote w:id="3">
    <w:p><w:r><w:t>Sonnot 3: Yazarların çıkar çatışması beyanı bulunmamaktadır.</w:t></w:r></w:p>
  </w:endnote>
</w:endnotes>`,
    },
    {
      path: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Süreli Yayınlarda Öğe Yerleşimi, Çeşitlilik ve Tipografik Süreklilik</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Byline"/></w:pPr>
      <w:r><w:t>Doç. Dr. İpek Yılmaz · Öğr. Gör. Özgür Çelik</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Kültür dergilerinde sayfa ızgarası, metin yoğunluğu ve dipnot dağılımı arasındaki ilişki tarihsel dönemlere göre ölçülebilir örüntüler sergiler.</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. Yöntem ve Kaynakça Atıfları</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Atıf bağlantısı: </w:t></w:r>
      <w:hyperlink r:id="rIdDoi1"><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>Yılmaz ve Çelik (2026)</w:t></w:r></w:hyperlink>
      <w:r><w:t>; ikincil alan atfı: </w:t></w:r>
      <w:fldSimple w:instr='HYPERLINK "https://doi.org/10.5555/folioweave.2026.02"'><w:r><w:t>DOI:10.5555/fw.02</w:t></w:r></w:fldSimple>
      <w:r><w:t>, bölüm: </w:t></w:r>
      <w:fldSimple w:instr="REF Sec_Yontem \\h"><w:r><w:t>Bölüm 1</w:t></w:r></w:fldSimple>
      <w:r><w:t>, sayfa: </w:t></w:r>
      <w:fldSimple w:instr="PAGEREF Tablo_1"><w:r><w:t>14</w:t></w:r></w:fldSimple>
      <w:r><w:footnoteReference w:id="2"/></w:r>
      <w:r><w:endnoteReference w:id="3"/></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Dönem</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Ölçüt</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Sonuç</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1980–1995</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Gövde Puntosu</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>10 pt / 13 pt</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1996–2015</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Çeşitlilik Oranı</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>2 Sütun · %34 Boşluk</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>2016–2026</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Şehirleşme ve İstatistik</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>9.5 pt / 13.5 pt</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r><w:t>Tablo 1: Sentetik dönemler arası tipografik süreklilik özeti.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`,
    },
  ]);
}

/**
 * Article 3: Interview fixture with Turkish diacritics and embedded synthetic media.
 */
export async function buildGoldenInterviewMediaDocxBuffer(): Promise<Buffer> {
  return buildDeterministicZip([
    { path: '[Content_Types].xml', data: DOCX_CONTENT_TYPES_WITH_NOTES },
    {
      path: 'word/_rels/document.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdInterviewPhoto" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/atolye_ornek_01.jpg"/>
</Relationships>`,
    },
    {
      path: 'word/media/atolye_ornek_01.jpg',
      data: Buffer.from('FFD8FFE000104A46494600010101004800480000FFD9', 'hex'),
    },
    {
      path: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Mürettiphaneden Sayısal Forma: Prof. Dr. Güneş Çağlar ile Söyleşi</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Byline"/></w:pPr>
      <w:r><w:t>Söyleşi: Şule Güngör · Fotoğraf: Sentetik Örnek</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Şule Güngör: </w:t></w:r>
      <w:r><w:t>Genç tasarımcılar için sayfa boşluğu ve ışık dengesi neden ölçülebilir kurallar gerektirir?</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Güneş Çağlar: </w:t></w:r>
      <w:r><w:t>Çünkü özenli dizgi okurun gözünü yormadan düşünce akışını taşır; körü körüne otomatik küçültme metnin sesini boğar.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r>
        <w:drawing>
          <a:graphic>
            <a:blip r:embed="rIdInterviewPhoto"/>
          </a:graphic>
        </w:drawing>
      </w:r>
      <w:r><w:t>Şekil 1: Sentetik atölye görseli yer tutucusu.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`,
    },
  ]);
}

// ---------------------------------------------------------------------------
// 5. GOLDEN SUITE BUILDER & MANIFEST VERIFICATION
// ---------------------------------------------------------------------------

export interface SyntheticGoldenIssueSuite {
  projectId: string;
  publicationEra: string;
  manifest: CorpusManifest;
  buffers: {
    magazineIdml: Buffer;
    academicIdml: Buffer;
    essayDocx: Buffer;
    academicDocx: Buffer;
    interviewDocx: Buffer;
  };
  artifactBytesByEntryId: ReadonlyMap<string, Buffer>;
  layoutFile: UploadedFileRecord;
  issuePlanTemplate: VersionedIssuePlan;
  pilotProbeRequest: PilotProbeRequest;
}

const GOLDEN_EPOCH_ISO = '2026-01-01T00:00:00.000Z';

export async function buildSyntheticGoldenIssueSuite(): Promise<SyntheticGoldenIssueSuite> {
  const [magazineIdml, academicIdml, essayDocx, academicDocx, interviewDocx] = await Promise.all([
    buildGoldenMagazineMultiSpreadIdmlBuffer(),
    buildGoldenAcademicIssueIdmlBuffer(),
    buildGoldenTurkishEssayDocxBuffer(),
    buildGoldenAcademicPaperDocxBuffer(),
    buildGoldenInterviewMediaDocxBuffer(),
  ]);

  const publicationEra = 'synthetic-era-2026';
  const projectId = 'proj-fw611-synthetic-golden';
  ProjectRecordSchema.parse({
    projectId,
    name: 'FW-6.1.1 Sentetik Altın Sayı',
    publicationTitle: 'Mizan & Bellek (Sentetik Altın Korpus)',
    createdAt: GOLDEN_EPOCH_ISO,
    isSampleData: true,
  });

  const entries: CorpusManifestEntry[] = [
    {
      schemaVersion: SCHEMA_VERSION,
      entryId: 'synth-golden-magazine-idml',
      fileName: 'golden-magazine-multi-spread.idml',
      artifactKind: 'idml',
      rightsStatus: 'synthetic-redistributable',
      publicationEra,
      sourceSha256: computeSha256(magazineIdml),
      byteLength: magazineIdml.byteLength,
      syntheticVsReal: 'synthetic',
      holdoutPartition: 'synthetic-golden',
      storageScope: 'tracked-synthetic',
      locale: 'tr-TR',
      contentRoles: ['multi-article-issue', 'essay', 'interview', 'dossier', 'review'],
      expectedStoryGuards: {
        activeStoryIds: [
          'story_essay_lead',
          'story_academic_main',
          'story_interview_qa',
          'story_review_short',
        ],
        orphanStoryIds: ['uc29'],
        masterOnlyStoryIds: ['story_master_folio'],
        hiddenStoryIds: ['story_hidden_note'],
      },
      notes: 'Synthetic multi-spread magazine IDML with uc29 orphan, master-only, and hidden-layer guards.',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      entryId: 'synth-golden-academic-idml',
      fileName: 'golden-academic-issue.idml',
      artifactKind: 'idml',
      rightsStatus: 'synthetic-redistributable',
      publicationEra,
      sourceSha256: computeSha256(academicIdml),
      byteLength: academicIdml.byteLength,
      syntheticVsReal: 'synthetic',
      holdoutPartition: 'synthetic-golden',
      storageScope: 'tracked-synthetic',
      locale: 'tr-TR',
      contentRoles: ['multi-article-issue', 'dossier'],
      expectedStoryGuards: {
        activeStoryIds: ['story_acad_article_1', 'story_acad_article_2'],
        orphanStoryIds: ['uc29'],
        masterOnlyStoryIds: ['story_acad_running'],
        hiddenStoryIds: [],
      },
      notes: 'Synthetic multi-spread academic issue IDML with uc29 orphan guard.',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      entryId: 'synth-golden-essay-docx',
      fileName: 'article-01-essay-diacritics.docx',
      artifactKind: 'docx',
      rightsStatus: 'synthetic-redistributable',
      publicationEra,
      sourceSha256: computeSha256(essayDocx),
      byteLength: essayDocx.byteLength,
      syntheticVsReal: 'synthetic',
      holdoutPartition: 'synthetic-golden',
      storageScope: 'tracked-synthetic',
      locale: 'tr-TR',
      contentRoles: ['essay'],
      notes: 'Synthetic Turkish diacritic (ğ/ş/ı/İ/ç/ö/ü) essay with tracked changes and preserved whitespace.',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      entryId: 'synth-golden-academic-docx',
      fileName: 'article-02-academic-tables-footnotes-citations.docx',
      artifactKind: 'docx',
      rightsStatus: 'synthetic-redistributable',
      publicationEra,
      sourceSha256: computeSha256(academicDocx),
      byteLength: academicDocx.byteLength,
      syntheticVsReal: 'synthetic',
      holdoutPartition: 'synthetic-golden',
      storageScope: 'tracked-synthetic',
      locale: 'tr-TR',
      contentRoles: ['dossier'],
      notes: 'Synthetic Turkish academic paper with table, linked/unlinked footnotes, endnote, and citation fields.',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      entryId: 'synth-golden-interview-docx',
      fileName: 'article-03-interview-media.docx',
      artifactKind: 'docx',
      rightsStatus: 'synthetic-redistributable',
      publicationEra,
      sourceSha256: computeSha256(interviewDocx),
      byteLength: interviewDocx.byteLength,
      syntheticVsReal: 'synthetic',
      holdoutPartition: 'synthetic-golden',
      storageScope: 'tracked-synthetic',
      locale: 'tr-TR',
      contentRoles: ['interview'],
      notes: 'Synthetic Turkish interview manuscript with embedded image reference.',
    },
  ];

  const manifest: CorpusManifest = CorpusManifestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    manifestId: 'fw-6.1.1-synthetic-golden-v1',
    corpusKind: 'synthetic-only',
    generatedAt: GOLDEN_EPOCH_ISO,
    entries,
  });

  const artifactBytesByEntryId = new Map<string, Buffer>([
    ['synth-golden-magazine-idml', magazineIdml],
    ['synth-golden-academic-idml', academicIdml],
    ['synth-golden-essay-docx', essayDocx],
    ['synth-golden-academic-docx', academicDocx],
    ['synth-golden-interview-docx', interviewDocx],
  ]);

  const layoutFile: UploadedFileRecord = UploadedFileRecordSchema.parse({
    fileId: 'file-golden-mag-idml',
    projectId,
    originalName: 'golden-magazine-multi-spread.idml',
    sanitizedName: 'golden-magazine-multi-spread.idml',
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: magazineIdml.byteLength,
    sha256: computeSha256(magazineIdml),
    uploadedAt: GOLDEN_EPOCH_ISO,
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: true,
  });

  const issuePlanTemplate: VersionedIssuePlan = VersionedIssuePlanSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-golden-issue-1',
    projectId,
    publicationId: 'pub-synthetic-mizan',
    issueTitle: 'Sentetik Altın Sayı 2026',
    issueNumber: 'GOLDEN-01',
    version: 1,
    updatedAt: GOLDEN_EPOCH_ISO,
    status: 'approved',
    targetPageBudget: 16,
    articles: [
      {
        articleId: 'art-golden-essay',
        position: 1,
        sectionLabel: 'Açılış Denemesi',
        archetypeCandidates: ['sample-essay-two-col'],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        targetIssueFileId: layoutFile.fileId,
        targetStoryId: 'story_essay_lead',
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      },
      {
        articleId: 'art-golden-interview',
        position: 2,
        sectionLabel: 'Söyleşi',
        archetypeCandidates: ['sample-interview-opener'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        targetIssueFileId: layoutFile.fileId,
        targetStoryId: 'story_interview_qa',
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      },
      {
        articleId: 'art-golden-academic',
        position: 3,
        sectionLabel: 'Akademik Dosya',
        archetypeCandidates: ['sample-dossier-table-spread'],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        targetIssueFileId: layoutFile.fileId,
        targetStoryId: 'story_academic_main',
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: true,
      },
    ],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  });

  const planDigest = computeSha256(JSON.stringify(issuePlanTemplate));
  const pilotProbeRequest: PilotProbeRequest = PilotProbeRequestSchema.parse({
    protocolVersion: 'folio-native-pilot-v1',
    projectId,
    sourceArtifactId: layoutFile.fileId,
    sourceSha256: layoutFile.sha256,
    sourceSizeBytes: layoutFile.sizeBytes,
    sourceDevice: 1,
    sourceInode: 1001,
    derivativeArtifactId: 'deriv-golden-mag-idml',
    derivativeSha256: layoutFile.sha256,
    derivativeSizeBytes: layoutFile.sizeBytes,
    derivativeDevice: 1,
    derivativeInode: 1002,
    materializationId: 'mat-golden-01',
    jobId: 'job-golden-probe-01',
    issuePlanId: issuePlanTemplate.planId,
    issuePlanVersion: issuePlanTemplate.version,
    issuePlanDigest: planDigest,
    expectedPath: '/tmp/folioweave-synthetic/golden-magazine-multi-spread.idml',
    expectedProbeSha256: computeSha256('pilot-probe-v1-synthetic'),
    requestId: 'req-golden-probe-01',
    sessionId: 'a'.repeat(32),
    nonce: 'b'.repeat(64),
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:05:00.000Z',
    probeVersion: '1.0.0',
    capabilities: [...PILOT_READ_ONLY_CAPABILITIES],
  });

  return {
    projectId,
    publicationEra,
    manifest,
    buffers: {
      magazineIdml,
      academicIdml,
      essayDocx,
      academicDocx,
      interviewDocx,
    },
    artifactBytesByEntryId,
    layoutFile,
    issuePlanTemplate,
    pilotProbeRequest,
  };
}

export interface ManifestVerificationResult {
  valid: boolean;
  verifiedEntryCount: number;
  digestsByEntryId: Record<string, string>;
}

/**
 * Validates a CorpusManifest against its schema and verifies exact SHA-256 and
 * byteLength of every admitted artifact buffer. Fails closed on any mismatch.
 */
export function verifyCorpusManifestIntegrity(
  manifest: CorpusManifest,
  artifactBytesByEntryId: ReadonlyMap<string, Buffer>
): ManifestVerificationResult {
  const parsed = CorpusManifestSchema.parse(manifest);
  const digestsByEntryId: Record<string, string> = {};

  for (const entry of parsed.entries) {
    const bytes = artifactBytesByEntryId.get(entry.entryId);
    if (!bytes) {
      throw new Error(`CORPUS_MISSING_ARTIFACT: "${entry.entryId}" (${entry.fileName}) baytları bulunamadı.`);
    }
    if (bytes.byteLength !== entry.byteLength) {
      throw new Error(
        `CORPUS_SIZE_MISMATCH: "${entry.entryId}" beklenen=${entry.byteLength}, gerçek=${bytes.byteLength}.`
      );
    }
    const actualSha = computeSha256(bytes);
    if (actualSha !== entry.sourceSha256) {
      throw new Error(
        `CORPUS_SHA256_MISMATCH: "${entry.entryId}" beklenen=${entry.sourceSha256}, gerçek=${actualSha}.`
      );
    }
    digestsByEntryId[entry.entryId] = actualSha;
  }

  return {
    valid: true,
    verifiedEntryCount: parsed.entries.length,
    digestsByEntryId,
  };
}

// ---------------------------------------------------------------------------
// 6. CANONICAL TRACK A BASELINE EVALUATION HARNESS (SYNTHETIC READINESS)
// ---------------------------------------------------------------------------

export interface SyntheticEvaluationReport {
  schemaVersion: typeof SCHEMA_VERSION;
  track: 'track-a-synthetic-readiness';
  syntheticReadinessPassed: boolean;
  realCorpusQualified: false;
  nativeLayoutVerified: false;
  manifestId: string;
  verifiedEntryCount: number;
  idmlReports: {
    magazine: IdmlInspectionReport;
    academic: IdmlInspectionReport;
  };
  articles: StructuredArticle[];
  fidelityCompilations: DocxFidelityCompilationResult[];
  productionOutput: IssueProductionOutput;
  rendererStatuses: {
    dryRun: string;
    uxp: string;
  };
  pilotProbeEvaluationStatus: string;
  blockedGuardAssertions: {
    orphanUc29Blocked: boolean;
    masterOnlyBlocked: boolean;
    hiddenLayerBlocked: boolean;
  };
}

/**
 * Executes Track A (Synthetic Readiness) across the entire golden issue suite and
 * C:FW-0.4.2>FW-6.1.1 contracts. Explicitly reports `realCorpusQualified: false` and
 * `nativeLayoutVerified: false` so synthetic success is never conflated with Track B.
 */
export async function evaluateSyntheticCorpusReadiness(): Promise<SyntheticEvaluationReport> {
  const suite = await buildSyntheticGoldenIssueSuite();
  const manifestCheck = verifyCorpusManifestIntegrity(
    suite.manifest,
    suite.artifactBytesByEntryId
  );

  const [magReport, acadReport] = await Promise.all([
    inspectIdmlBuffer(suite.buffers.magazineIdml, {
      fileId: suite.layoutFile.fileId,
      fileName: 'golden-magazine-multi-spread.idml',
      isSampleData: true,
    }),
    inspectIdmlBuffer(suite.buffers.academicIdml, {
      fileId: 'file-golden-acad-idml',
      fileName: 'golden-academic-issue.idml',
      isSampleData: true,
    }),
  ]);

  const [essayArticle, interviewArticle, academicArticle] = await Promise.all([
    parseDocxBuffer(suite.buffers.essayDocx, {
      articleId: 'art-golden-essay',
      sourceFileId: 'file-golden-essay-docx',
      fileName: 'article-01-essay-diacritics.docx',
      isSampleData: true,
    }),
    parseDocxBuffer(suite.buffers.interviewDocx, {
      articleId: 'art-golden-interview',
      sourceFileId: 'file-golden-interview-docx',
      fileName: 'article-03-interview-media.docx',
      isSampleData: true,
    }),
    parseDocxBuffer(suite.buffers.academicDocx, {
      articleId: 'art-golden-academic',
      sourceFileId: 'file-golden-academic-docx',
      fileName: 'article-02-academic-tables-footnotes-citations.docx',
      isSampleData: true,
    }),
  ]);

  const fidelityCompilations = await Promise.all([
    compileDocxFidelity(suite.buffers.essayDocx, {
      articleId: 'art-golden-essay',
      sourceFileId: 'file-golden-essay-docx',
      fileName: 'article-01-essay-diacritics.docx',
    }),
    compileDocxFidelity(suite.buffers.interviewDocx, {
      articleId: 'art-golden-interview',
      sourceFileId: 'file-golden-interview-docx',
      fileName: 'article-03-interview-media.docx',
    }),
    compileDocxFidelity(suite.buffers.academicDocx, {
      articleId: 'art-golden-academic',
      sourceFileId: 'file-golden-academic-docx',
      fileName: 'article-02-academic-tables-footnotes-citations.docx',
    }),
  ]);

  // Verify Story target guards on the magazine template
  const docContext: SemanticDocumentContext = {
    fingerprint: magReport.documentFingerprint,
    activeStoryIds: new Set(magReport.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(
      magReport.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)
    ),
    masterOnlyStoryIds: new Set(
      magReport.stories
        .filter((s) => s.storyContext === 'master-spread-only')
        .map((s) => s.storyId)
    ),
    hiddenStoryIds: new Set(
      magReport.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)
    ),
    knownFrameIds: new Set(magReport.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(['sample-essay-two-col', 'sample-interview-opener']),
    approvedOperationIds: new Set(['op-active-check', 'op-uc29', 'op-master', 'op-hidden']),
  };

  const makeStoryOp = (operationId: string, storyId: string): EditOperation => ({
    schemaVersion: SCHEMA_VERSION,
    operationId,
    documentFingerprint: magReport.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  });

  validateStoryTarget(makeStoryOp('op-active-check', 'story_essay_lead'), docContext);

  const expectBlocked = (storyId: string, pattern: RegExp): boolean => {
    try {
      validateStoryTarget(makeStoryOp(`op-${storyId}`, storyId), docContext);
      return false;
    } catch (err) {
      return pattern.test((err as Error).message);
    }
  };

  const orphanUc29Blocked = expectBlocked('uc29', /YETIM_OYKU_HEDEFLENDI/);
  const masterOnlyBlocked = expectBlocked('story_master_folio', /MASTER_SPREAD_OYKUSU_HEDEFLENDI/);
  const hiddenLayerBlocked = expectBlocked('story_hidden_note', /GIZLI_OYKU_HEDEFLENDI/);

  const sourceDocxBytesByFileId = new Map<string, Buffer>([
    ['file-golden-essay-docx', suite.buffers.essayDocx],
    ['file-golden-interview-docx', suite.buffers.interviewDocx],
    ['file-golden-academic-docx', suite.buffers.academicDocx],
  ]);

  const productionOutput = await buildIssueProductionOutput({
    projectId: suite.projectId,
    plan: suite.issuePlanTemplate,
    layoutFile: suite.layoutFile,
    layoutBytes: suite.buffers.magazineIdml,
    layoutReport: magReport,
    articles: [essayArticle, interviewArticle, academicArticle],
    sourceDocxBytesByFileId,
  });

  const dryRun = new DryRunStructuralRendererAdapter();
  const dryRunResult = await dryRun.render({
    projectId: suite.projectId,
    issuePlanId: suite.issuePlanTemplate.planId,
    designProfileVersion: '0.1.0-sample',
    approvedOperations: [],
    outputDirectoryId: 'out-golden-dryrun',
  });

  const uxp = new AdobeInDesignUxpRendererAdapter();
  const uxpResult = await uxp.render({
    projectId: suite.projectId,
    issuePlanId: suite.issuePlanTemplate.planId,
    designProfileVersion: '0.1.0-sample',
    approvedOperations: [],
    outputDirectoryId: 'out-golden-uxp',
  });

  const pilotContext: PilotTrustedContext = {
    target: {
      projectId: suite.pilotProbeRequest.projectId,
      sourceArtifactId: suite.pilotProbeRequest.sourceArtifactId,
      sourceSha256: suite.pilotProbeRequest.sourceSha256,
      sourceSizeBytes: suite.pilotProbeRequest.sourceSizeBytes,
      sourceDevice: suite.pilotProbeRequest.sourceDevice,
      sourceInode: suite.pilotProbeRequest.sourceInode,
      derivativeArtifactId: suite.pilotProbeRequest.derivativeArtifactId,
      derivativeSha256: suite.pilotProbeRequest.derivativeSha256,
      derivativeSizeBytes: suite.pilotProbeRequest.derivativeSizeBytes,
      derivativeDevice: suite.pilotProbeRequest.derivativeDevice,
      derivativeInode: suite.pilotProbeRequest.derivativeInode,
      materializationId: suite.pilotProbeRequest.materializationId,
      jobId: suite.pilotProbeRequest.jobId,
      issuePlanId: suite.pilotProbeRequest.issuePlanId,
      issuePlanVersion: suite.pilotProbeRequest.issuePlanVersion,
      issuePlanDigest: suite.pilotProbeRequest.issuePlanDigest,
      expectedPath: suite.pilotProbeRequest.expectedPath,
      expectedProbeSha256: suite.pilotProbeRequest.expectedProbeSha256,
    },
    sessionId: suite.pilotProbeRequest.sessionId,
    nonce: suite.pilotProbeRequest.nonce,
    now: Date.parse('2026-01-01T00:01:00.000Z'),
    currentIssuePlanId: suite.issuePlanTemplate.planId,
    currentIssuePlanVersion: suite.issuePlanTemplate.version,
    currentIssuePlanDigest: suite.pilotProbeRequest.issuePlanDigest,
    consumedNonces: new Set(),
  };

  const pilotObservation: PilotHostObservation = {
    kind: 'request-correlated-host-observation-untrusted',
    requestId: suite.pilotProbeRequest.requestId,
    sessionId: suite.pilotProbeRequest.sessionId,
    nonce: suite.pilotProbeRequest.nonce,
    probeSha256: suite.pilotProbeRequest.expectedProbeSha256,
    capturedAt: '2026-01-01T00:00:30.000Z',
    host: { name: 'InDesign', version: '20.0.0', uxpVersion: '8.0.0' },
    documents: [
      {
        id: 1,
        fullName: suite.pilotProbeRequest.expectedPath,
        filePath: suite.pilotProbeRequest.expectedPath,
        saved: true,
        modified: false,
      },
    ],
  };

  const integritySnapshot = {
    sha256: suite.layoutFile.sha256,
    sizeBytes: suite.layoutFile.sizeBytes,
    device: 1,
    inode: 1001,
  };
  const derivIntegritySnapshot = {
    sha256: suite.layoutFile.sha256,
    sizeBytes: suite.layoutFile.sizeBytes,
    device: 1,
    inode: 1002,
  };
  const pilotEval = evaluateSyntheticPilotObservation(
    suite.pilotProbeRequest,
    pilotObservation,
    pilotContext,
    {
      executionState: 'response',
      sourceIntegrityBefore: integritySnapshot,
      sourceIntegrityAfter: integritySnapshot,
      derivativeIntegrityBefore: derivIntegritySnapshot,
      derivativeIntegrityAfter: derivIntegritySnapshot,
    }
  );

  const syntheticReadinessPassed =
    manifestCheck.valid &&
    magReport.status === 'parsed' &&
    acadReport.status === 'parsed' &&
    orphanUc29Blocked &&
    masterOnlyBlocked &&
    hiddenLayerBlocked &&
    productionOutput.validationStatus === 'structural' &&
    productionOutput.provenance.nativeLayoutVerified === false &&
    dryRunResult.status === 'structurally-validated' &&
    uxpResult.status === 'not-configured' &&
    pilotEval.status === 'matched-untrusted-host-report';

  return {
    schemaVersion: SCHEMA_VERSION,
    track: 'track-a-synthetic-readiness',
    syntheticReadinessPassed,
    realCorpusQualified: false,
    nativeLayoutVerified: false,
    manifestId: suite.manifest.manifestId,
    verifiedEntryCount: manifestCheck.verifiedEntryCount,
    idmlReports: {
      magazine: magReport,
      academic: acadReport,
    },
    articles: [essayArticle, interviewArticle, academicArticle],
    fidelityCompilations,
    productionOutput,
    rendererStatuses: {
      dryRun: dryRunResult.status,
      uxp: uxpResult.status,
    },
    pilotProbeEvaluationStatus: pilotEval.status,
    blockedGuardAssertions: {
      orphanUc29Blocked,
      masterOnlyBlocked,
      hiddenLayerBlocked,
    },
  };
}
