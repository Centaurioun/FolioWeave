import {
  ProjectRecord,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { estimateHeuristicPageRange } from '../../packages/issue-planner/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleArchetypes,
  getSampleDesignProfile,
} from '../../packages/fixtures/src/index.ts';

export async function seedDemoWorkspaceProject(params: {
  registerDemoProject: (project: ProjectRecord, designProfile: ReturnType<typeof getSampleDesignProfile>) => void;
  ingestDemoBuffer: (
    projectId: string,
    fileName: string,
    buffer: Buffer,
    isSampleData: boolean
  ) => Promise<{ article?: StructuredArticle }>;
  findFile: (predicate: (file: UploadedFileRecord) => boolean) => UploadedFileRecord | undefined;
  registerDemoPlan: (projectId: string, plan: VersionedIssuePlan) => void;
}): Promise<void> {
  const demoProjectId = 'project-demo-mizan';
  const now = new Date().toISOString();

  const demoProject: ProjectRecord = {
    projectId: demoProjectId,
    name: 'Mizan & Bellek — Sayı 49 Hazırlık (ÖRNEK VERİ)',
    publicationTitle: 'Mizan & Bellek Mimarlık ve Kültür Dergisi',
    issnOrCode: 'ISSN 2791-402X (DEMO)',
    createdAt: now,
    isSampleData: true,
  };
  params.registerDemoProject(demoProject, getSampleDesignProfile());

  const idmlBuf1 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  await params.ingestDemoBuffer(demoProjectId, 'sayi48_forma02_yetim_oykulu.idml', idmlBuf1, true);

  const idmlBuf2 = await buildSyntheticIdmlBuffer('threaded-story');
  await params.ingestDemoBuffer(demoProjectId, 'sayi47_forma03_zincirli_akis.idml', idmlBuf2, true);

  const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
  const resDocx1 = await params.ingestDemoBuffer(
    demoProjectId,
    'makale01_anadolu_brutalizm.docx',
    docxBuf1,
    true
  );

  const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');
  const resDocx2 = await params.ingestDemoBuffer(
    demoProjectId,
    'makale02_kursun_hurufat_soylesi.docx',
    docxBuf2,
    true
  );

  const pdfBuf = buildSampleSourceProofPdfBuffer();
  await params.ingestDemoBuffer(demoProjectId, 'sayi48_s24_25_kaynak_prova.pdf', pdfBuf, true);

  const archetypes = getSampleArchetypes();
  const art1 = resDocx1.article!;
  const art2 = resDocx2.article!;
  const idmlFile1 = params.findFile(
    (f) => f.projectId === demoProjectId && f.originalName.includes('yetim_oykulu')
  );

  const demoPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-demo-01',
    projectId: demoProjectId,
    publicationId: 'pub-demo-mizan',
    issueTitle: 'Sayı 49 — Kıyı, Beton ve Tipografik Bellek (ÖRNEK VERİ)',
    issueNumber: '49',
    version: 1,
    updatedAt: now,
    status: 'proposed',
    targetPageBudget: 64,
    articles: [
      {
        articleId: art1.articleId,
        position: 1,
        sectionLabel: 'Mimari Dosya',
        archetypeCandidates: ['sample-essay-two-col'],
        estimatedPages: estimateHeuristicPageRange(art1, archetypes[1]),
        targetIssueFileId: idmlFile1?.fileId ?? null,
        targetStoryId: 'u320',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: true,
        notes: 'Örnek veri — u320 aktif gövde öyküsüne aday eşleştirme.',
      },
      {
        articleId: art2.articleId,
        position: 2,
        sectionLabel: 'Matbaa Tarihi Söyleşisi',
        archetypeCandidates: ['sample-interview-opener', 'sample-dossier-table-spread'],
        estimatedPages: estimateHeuristicPageRange(art2, archetypes[0]),
        targetIssueFileId: idmlFile1?.fileId ?? null,
        targetStoryId: 'u310',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: true,
        notes: 'Tablo ve dipnot içerdiği için tasarımcı incelemesi zorunludur.',
      },
    ],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  };

  params.registerDemoPlan(demoProjectId, demoPlan);
}
