import { editorialDelivery } from './editorial-delivery.ts';
import { reviewSectionPages } from './section-page-review.ts';
import { issueContents, contentsText } from './issue-contents.ts';
import { buildLinkedCopy } from './image-link-delivery.ts';
import { imageHandoff } from './issue-image-plan.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { layoutDependencies } from './layout-dependencies.ts';
import { templateRemainders } from './template-remainders.ts';
import JSZip from 'jszip';
import { z } from 'zod';
import { SafeIssuePlanIdSchema, type VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { IssueCompositionRecordV2 } from '../../packages/contracts/src/r14/issue-composition.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import type { ProjectRepository } from './repository.ts';
import type { LocalArtifactStore } from './artifact-store.ts';
import {
  buildDeliveryManifest,
  buildEditorialLedgerText,
  buildImagePlanText,
  isParsedSourceReportMatchingLayout,
  loadAndVerifyDeliveryArtifacts,
  sha256Hex,
  validateDeliveryArticles,
  validateDeliveryIdentity,
  validateDeliveryLayout,
} from './neon106/structural-delivery-helpers.ts';

export const DeliveryRequest = z.object({
  projectId: ProposalId,
  planId: SafeIssuePlanIdSchema,
  expectedVersion: z.number().int().positive(),
  compositionId: ProposalId,
  derivativeSha256: ProposalHash,
}).strict();

export const LinkedDeliveryRequest = DeliveryRequest.extend({
  approvedImageHashes: z.array(ProposalHash).min(1).max(100),
  rightsConfirmed: z.literal(true),
  createSeparateLinkedCopy: z.literal(true),
});

type DeliveryEntry = { name: string; bytes: Buffer };
type EditorialResult = Awaited<ReturnType<typeof editorialDelivery>>;

function buildBaseDeliveryEntries(params: {
  slug: string;
  derivativeSha256: string;
  plan: VersionedIssuePlan;
  editorial: EditorialResult;
  derivative: Buffer;
  qc: Buffer;
  contents: ReturnType<typeof issueContents>;
  remaining: ReturnType<typeof templateRemainders>;
  dependencies: ReturnType<typeof layoutDependencies>;
}): DeliveryEntry[] {
  const { slug, derivativeSha256, plan, editorial, derivative, qc, contents, remaining, dependencies } = params;
  return [
    { name: `${slug}-icerik-kontrolu.txt`, bytes: Buffer.from(buildEditorialLedgerText(editorial, plan)) },
    { name: `${slug}.idml`, bytes: derivative },
    { name: `${slug}-editorial.json`, bytes: Buffer.from(JSON.stringify(editorial)) },
    { name: `${slug}-qc.json`, bytes: qc },
    { name: `${slug}-contents.json`, bytes: Buffer.from(JSON.stringify(contents, null, 2)) },
    { name: `${slug}-icindekiler.txt`, bytes: Buffer.from(contentsText(contents)) },
    {
      name: `${slug}-output-review.json`,
      bytes: Buffer.from(JSON.stringify({
        validationStatus: 'structural',
        derivativeSha256,
        scope: 'reopened-idml-archive',
        nativeLayoutVerified: false,
        overset: 'not-measured',
        remainingStories: remaining,
        fontNames: dependencies.fonts,
        imageFrames: dependencies.frames.map(({ candidateFileId, ...row }) => row),
        dependencies: dependencies.summary,
        nameMatchesAreUnverified: true,
      })),
    },
  ];
}

function appendSourceReportEntries(params: {
  entries: DeliveryEntry[];
  slug: string;
  plan: VersionedIssuePlan;
  record: IssueCompositionRecordV2;
  layout: UploadedFileRecord;
  report: IdmlInspectionReport;
  output: IdmlInspectionReport;
}): void {
  const { entries, slug, plan, record, layout, report, output } = params;
  if (plan.sectionConstraints?.length) {
    let sectionReview;
    try {
      sectionReview = reviewSectionPages(plan, layout.fileId, output);
    } catch {
      sectionReview = { evidence: 'unavailable', nativeLayoutVerified: false };
    }
    entries.push({
      name: `${slug}-section-pages.json`,
      bytes: Buffer.from(JSON.stringify(sectionReview, null, 2)),
    });
  }
  const inventory = templateRemainders(report, record.articles.map((article) => article.targetStoryId));
  entries.push({
    name: `${slug}-source-remainders.json`,
    bytes: Buffer.from(JSON.stringify({
      scope: 'source-template-only',
      validationStatus: 'requires-editor-review',
      outputInspected: false,
      sourceLayoutSha256: layout.sha256,
      ...inventory,
    })),
  });
}

function appendImagePlanEntries(params: {
  entries: DeliveryEntry[];
  slug: string;
  plan: VersionedIssuePlan;
  derivativeSha256: string;
  instructions: ReturnType<typeof imageHandoff>;
  imagesIncluded: boolean;
}): void {
  const { entries, slug, plan, derivativeSha256, instructions, imagesIncluded } = params;
  if (!instructions.length) return;
  entries.push({
    name: `${slug}-image-plan.json`,
    bytes: Buffer.from(JSON.stringify({
      validationStatus: 'manual-review-required',
      placementVerified: false,
      imagesIncluded,
      derivativeSha256,
      planVersion: plan.version,
      instructions,
    }, null, 2)),
  });
  entries.push({
    name: `${slug}-gorsel-plani.txt`,
    bytes: Buffer.from(buildImagePlanText(instructions, imagesIncluded)),
  });
}

async function appendLinkedCopyEntries(params: {
  entries: DeliveryEntry[];
  slug: string;
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  record: IssueCompositionRecordV2;
  layoutFileId: string;
  qc: Buffer;
  derivative: Buffer;
  approvedImageHashes?: readonly string[];
}) {
  const { entries, slug, repo, plan, record, layoutFileId, qc, derivative, approvedImageHashes } = params;
  if (!approvedImageHashes) return null;
  const linked = await buildLinkedCopy(repo, plan, layoutFileId, derivative, approvedImageHashes);
  const linkedEditorial = await editorialDelivery(repo, record, qc, linked.bytes, linked.sha256);
  entries.push({ name: `${slug}-linked-editorial.json`, bytes: Buffer.from(JSON.stringify(linkedEditorial)) });
  entries.push({ name: `${slug}-linked-${linked.sha256.slice(0, 12)}.idml`, bytes: linked.bytes });
  for (const [name, bytes] of linked.images) entries.push({ name, bytes });
  return linked;
}

async function packDeliveryArchive(entries: readonly DeliveryEntry[], manifest: unknown): Promise<Buffer> {
  const zip = new JSZip();
  const date = new Date('2000-01-01T00:00:00Z');
  for (const entry of entries) {
    zip.file(entry.name, entry.bytes, { date, compression: 'STORE', createFolders: false });
  }
  zip.file('manifest.json', JSON.stringify(manifest, null, 2), { date });
  return zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
}

async function inspectOutputAndProject(
  repo: ProjectRepository,
  input: z.infer<typeof DeliveryRequest>,
  slug: string,
  derivative: Buffer,
) {
  const output = await inspectIdmlBuffer(derivative, {
    fileId: `output-${input.derivativeSha256}`,
    fileName: `${slug}.idml`,
    isSampleData: false,
  });
  if (output.sha256 !== input.derivativeSha256 || output.status !== 'parsed') {
    throw new Error('OUTPUT_INSPECTION_INCOMPLETE');
  }
  const project = repo.getProjectOverview(input.projectId);
  if (!project) throw new Error('DELIVERY_PROJECT_UNAVAILABLE');
  return { output, project };
}

export async function buildStructuralDelivery(
  input: z.infer<typeof DeliveryRequest>,
  repo: ProjectRepository,
  composition: IssueCompositionService,
  artifacts: Pick<LocalArtifactStore, 'read' | 'get'>,
  approvedImageHashes?: readonly string[],
) {
  const { plan, record } = validateDeliveryIdentity(repo, input);
  const layout = validateDeliveryLayout(repo, record, input.projectId);
  const articles = validateDeliveryArticles({
    repo, plan, record, layoutFileId: layout.fileId, projectId: input.projectId,
  });

  await composition.verifyCompletedRecord(record);
  const { derivative, qc } = await loadAndVerifyDeliveryArtifacts(artifacts, record, input);
  const editorial = await editorialDelivery(repo, record, qc, derivative);
  const slug = `folioweave-v${plan.version}-${input.derivativeSha256.slice(0, 16)}`;
  const { output, project } = await inspectOutputAndProject(repo, input, slug, derivative);

  const dependencies = layoutDependencies(output, project.files);
  const remaining = templateRemainders(output, record.articles.map((article) => article.targetStoryId));
  const contents = issueContents(repo, plan, layout.fileId, output);
  const entries = buildBaseDeliveryEntries({
    slug, derivativeSha256: input.derivativeSha256, plan, editorial, derivative, qc, contents, remaining, dependencies,
  });

  const report = repo.getIdmlReport(layout.fileId);
  const validSourceReport = isParsedSourceReportMatchingLayout(report, layout);
  if (validSourceReport) {
    appendSourceReportEntries({ entries, slug, plan, record, layout, report, output });
  }
  const instructions: ReturnType<typeof imageHandoff> = validSourceReport
    ? imageHandoff(repo, plan, report, output)
    : (plan.plannedImages ?? []).map((image) => ({ frameRef: image.frameRef, status: 'review-source-layout' }));

  appendImagePlanEntries({
    entries, slug, plan, derivativeSha256: input.derivativeSha256,
    instructions, imagesIncluded: Boolean(approvedImageHashes),
  });
  const linked = await appendLinkedCopyEntries({
    entries, slug, repo, plan, record, layoutFileId: layout.fileId, qc, derivative, approvedImageHashes,
  });
  const manifest = buildDeliveryManifest({
    plan, record, layoutSha256: layout.sha256, entries,
    instructionsCount: instructions.length, dependencies, remaining,
    editorial, articles, linked, approvedImageHashes,
  });
  const bytes = await packDeliveryArchive(entries, manifest);
  if (repo.getIssuePlan(plan.planId)?.version !== input.expectedVersion) {
    throw new Error('DELIVERY_PLAN_CHANGED');
  }
  return {
    bytes,
    sha256: sha256Hex(bytes),
    editorialParagraphs: editorial.paragraphs,
    editorialRuns: editorial.sourceRuns,
    remaining: remaining.summary,
    dependencies: dependencies.summary,
    name: `${slug}${linked ? '-linked.zip' : '-structural.zip'}`,
  };
}
