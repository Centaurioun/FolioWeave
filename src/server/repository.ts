import crypto from 'node:crypto';
import {
  DesignProfile,
  IdmlInspectionReport,
  LayoutArchetype,
  ProjectRecord,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
import { estimateHeuristicPageRange } from '../../packages/issue-planner/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleArchetypes,
  getSampleDesignProfile,
} from '../../packages/fixtures/src/index.ts';

export interface ProjectWorkspaceSnapshot {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  issuePlans: VersionedIssuePlan[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
}

export function sanitizeFilename(rawName: string): string {
  const base = rawName.split(/[/\\]/).pop() || 'unnamed-file';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

class EphemeralProjectRepository {
  private projects = new Map<string, ProjectRecord>();
  private files = new Map<string, UploadedFileRecord>();
  private fileBuffers = new Map<string, Buffer>();
  private idmlReports = new Map<string, IdmlInspectionReport>();
  private articles = new Map<string, StructuredArticle>();
  private issuePlans = new Map<string, VersionedIssuePlan>();
  private designProfiles = new Map<string, DesignProfile>();
  private initialized = false;

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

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
    this.projects.set(demoProjectId, demoProject);
    this.designProfiles.set(demoProjectId, getSampleDesignProfile());

    // 1. Seed real parsed synthetic IDML #1 (two-stories-with-orphan)
    const idmlBuf1 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    await this.ingestBuffer(demoProjectId, 'sayi48_forma02_yetim_oykulu.idml', idmlBuf1, true);

    // 2. Seed real parsed synthetic IDML #2 (threaded-story)
    const idmlBuf2 = await buildSyntheticIdmlBuffer('threaded-story');
    await this.ingestBuffer(demoProjectId, 'sayi47_forma03_zincirli_akis.idml', idmlBuf2, true);

    // 3. Seed real parsed synthetic DOCX #1 (simple-article)
    const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
    const resDocx1 = await this.ingestBuffer(
      demoProjectId,
       'makale01_anadolu_brutalizm.docx',
      docxBuf1,
      true
    );

    // 4. Seed real parsed synthetic DOCX #2 (complex-article)
    const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');
    const resDocx2 = await this.ingestBuffer(
      demoProjectId,
      'makale02_kursun_hurufat_soylesi.docx',
      docxBuf2,
      true
    );

    // 5. Seed real sample source proof PDF
    const pdfBuf = buildSampleSourceProofPdfBuffer();
    await this.ingestBuffer(demoProjectId, 'sayi48_s24_25_kaynak_prova.pdf', pdfBuf, true);

    // 6. Seed initial sample Issue Plan
    const archetypes = getSampleArchetypes();
    const art1 = resDocx1.article!;
    const art2 = resDocx2.article!;
    const idmlFile1 = Array.from(this.files.values()).find(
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

    this.issuePlans.set(demoPlan.planId, demoPlan);
  }

  listProjects(): ProjectRecord[] {
    return Array.from(this.projects.values());
  }

  createProject(input: {
    name: string;
    publicationTitle: string;
    issnOrCode?: string;
  }): ProjectRecord {
    const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: ProjectRecord = {
      projectId,
      name: input.name.trim(),
      publicationTitle: input.publicationTitle.trim(),
      issnOrCode: input.issnOrCode?.trim() || undefined,
      createdAt: now,
      isSampleData: false,
    };
    this.projects.set(projectId, record);

    // Initialize genuinely empty design profile for clean user projects (zero sample-data contamination)
    const emptyCleanProfile: DesignProfile = {
      schemaVersion: SCHEMA_VERSION,
      profileId: `profile-${projectId}`,
      version: '0.0.0-empty',
      publicationName: record.publicationTitle,
      issueLineageCount: 0,
      pageDimensionsMm: null,
      globalTokens: {
        fontFamilies: [],
        primaryBodySizePt: null,
        primaryLeadingPt: null,
        swatches: [],
        columnGrid: 'Henüz ölçülmedi — gerçek .idml arşivi içe aktarıldığında ve Faz B Tasarım DNA analizi çalıştırıldığında oluşturulur.',
      },
      rules: [],
      archetypes: [],
      isSampleData: false,
    };
    this.designProfiles.set(projectId, emptyCleanProfile);

    const initialPlan: VersionedIssuePlan = {
      schemaVersion: SCHEMA_VERSION,
      planId: `plan-${projectId}-01`,
      projectId,
      publicationId: `pub-${projectId}`,
      issueTitle: `${record.publicationTitle} — Yeni Sayı Taslağı`,
      issueNumber: '1',
      version: 1,
      updatedAt: now,
      status: 'proposed',
      targetPageBudget: 48,
      articles: [],
      createdBy: 'user-authored',
      nativeLayoutVerified: false,
      isSampleData: false,
    };
    this.issuePlans.set(initialPlan.planId, initialPlan);

    return record;
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    const project = this.projects.get(projectId);
    if (!project) return null;

    const files = Array.from(this.files.values()).filter((f) => f.projectId === projectId);
    const idmlReports: Record<string, IdmlInspectionReport> = {};
    for (const f of files) {
      const rep = this.idmlReports.get(f.fileId);
      if (rep) idmlReports[f.fileId] = rep;
    }

    const fileIds = new Set(files.map((f) => f.fileId));
    const articles = Array.from(this.articles.values()).filter((a) =>
      fileIds.has(a.sourceFileId)
    );
    const issuePlans = Array.from(this.issuePlans.values()).filter(
      (p) => p.projectId === projectId
    );
    const designProfile = this.designProfiles.get(projectId);
    if (!designProfile) {
      throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
    }

    return {
      project,
      files,
      idmlReports,
      articles,
      issuePlans,
      designProfile,
      archetypes: designProfile.archetypes,
    };
  }

  async ingestBuffer(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
  }> {
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();

    // Preserve immutable raw bytes
    this.fileBuffers.set(fileId, Buffer.from(buffer));

    // Reject native binary .indd / .indt with honest message (Rule 6)
    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'unsupported',
        mimeType: 'application/x-indesign',
        sizeBytes: buffer.byteLength,
        sha256,
        uploadedAt,
        status: 'unsupported',
        proofKind: 'none',
        statusMessage:
          'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
        isSampleData,
      };
      this.files.set(fileId, record);
      return { file: record };
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      try {
        const report = await inspectIdmlBuffer(buffer, {
          fileId,
          fileName: sanitizedName,
          isSampleData,
        });
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/vnd.adobe.indesign-idml-package',
          sizeBytes: buffer.byteLength,
          sha256,
          uploadedAt,
          status: report.status,
          proofKind: 'approximate-idml-preview',
          statusMessage:
            report.findings.length > 0
              ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
              : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
          isSampleData,
        };
        this.files.set(fileId, record);
        this.idmlReports.set(fileId, report);
        return { file: record, idmlReport: report };
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/octet-stream',
          sizeBytes: buffer.byteLength,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.files.set(fileId, record);
        throw err;
      }
    }

    if (lower.endsWith('.docx')) {
      try {
        const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
        const article = await parseDocxBuffer(buffer, {
          articleId,
          sourceFileId: fileId,
          fileName: sanitizedName,
          isSampleData,
        });
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: buffer.byteLength,
          sha256,
          uploadedAt,
          status:
            article.lossAccounting.unsupportedBlocks > 0
              ? 'partially-parsed'
              : 'parsed',
          proofKind: 'none',
          statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
          isSampleData,
        };
        this.files.set(fileId, record);
        this.articles.set(articleId, article);
        return { file: record, article };
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType: 'application/octet-stream',
          sizeBytes: buffer.byteLength,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.files.set(fileId, record);
        throw err;
      }
    }

    if (lower.endsWith('.pdf')) {
      // Sniff %PDF- header
      const header = buffer.slice(0, 5).toString('ascii');
      if (header !== '%PDF-') {
        throw new Error(
          'GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.'
        );
      }
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes: buffer.byteLength,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
        isSampleData,
      };
      this.files.set(fileId, record);
      return { file: record };
    }

    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'image',
        mimeType,
        sizeBytes: buffer.byteLength,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'none',
        statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
        isSampleData,
      };
      this.files.set(fileId, record);
      return { file: record };
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`
    );
  }

  getFile(fileId: string): UploadedFileRecord | undefined {
    return this.files.get(fileId);
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    return this.fileBuffers.get(fileId);
  }

  getIdmlReport(fileId: string): IdmlInspectionReport | undefined {
    return this.idmlReports.get(fileId);
  }

  getArticleByFileId(fileId: string): StructuredArticle | undefined {
    return Array.from(this.articles.values()).find((a) => a.sourceFileId === fileId);
  }

  getArticle(articleId: string): StructuredArticle | undefined {
    return this.articles.get(articleId);
  }

  getIssuePlan(planId: string): VersionedIssuePlan | undefined {
    return this.issuePlans.get(planId);
  }

  saveIssuePlan(plan: VersionedIssuePlan): void {
    this.issuePlans.set(plan.planId, plan);
  }

  getValidationContextForProject(projectId: string) {
    const snap = this.getWorkspaceSnapshot(projectId);
    if (!snap) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
    return {
      knownArticleIds: new Set(snap.articles.map((a) => a.articleId)),
      knownArchetypeIds: new Set(snap.archetypes.map((a) => a.archetypeId)),
      inspectedIdmlByFileId: new Map(Object.entries(snap.idmlReports)),
    };
  }
}

export const projectRepository = new EphemeralProjectRepository();
