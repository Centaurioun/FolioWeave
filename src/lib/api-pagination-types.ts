import type {
  DesignProfile,
  IdmlInspectionReport,
  ProjectRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { ProjectDesignDnaSummaryDto } from './api.ts';

export interface ProjectOverviewCountsDto {
  files: number;
  idmlFiles: number;
  docxFiles: number;
  pdfFiles: number;
  idmlReports: number;
  articles: number;
  issuePlans: number;
  issueCompositions: number;
}

export interface ProjectOverviewDto {
  project: ProjectRecord;
  projectRevision: number;
  counts: ProjectOverviewCountsDto;
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
}

export type StructuredArticleSummaryDto = Omit<StructuredArticle, 'segments'> & {
  segmentCount: number;
};

export type IdmlInspectionReportSummaryDto = Omit<
  IdmlInspectionReport,
  'spreads' | 'textFrames' | 'imageFrames' | 'stories' | 'styles' | 'zipManifest' | 'findings'
> & {
  findingsCount: number;
};

export interface PaginatedResponseDto<T> {
  items: T[];
  total: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  projectRevision: number;
}
