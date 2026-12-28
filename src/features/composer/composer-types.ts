import type { CompiledManuscriptResponse } from '../../lib/api.ts';
import type {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { evaluateArticleReadiness } from '../../components/composerModel.ts';

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

export interface InspectedSourceBlockState {
  projectId: string;
  sourceIdmlFileId: string;
  articleId: string;
  sourceBlockId: string;
  blockSearch: string;
  roleFilter: string;
  blockedOnly: boolean;
}

export type EnrichedArticleReadiness = ReturnType<typeof evaluateArticleReadiness>[number] & {
  compiledEntry: CompiledManuscriptResponse | null;
  compiledError: string | null;
  lossReportUnsupported: boolean;
};

export const composerInputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';

export const composerPanelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

export function getInitialSelectedArticleIds(
  articles: StructuredArticle[],
  plan: VersionedIssuePlan
): string[] {
  const nonSampleIds = new Set(
    articles.filter((article) => !article.isSampleData).map((article) => article.articleId)
  );
  const planned = plan.articles
    .filter((item) => !item.reviewRequired && nonSampleIds.has(item.articleId))
    .map((item) => item.articleId);
  if (planned.length > 0) return planned;
  return plan.articles
    .map((item) => item.articleId)
    .filter((id) => nonSampleIds.has(id))
    .slice(0, 1);
}
