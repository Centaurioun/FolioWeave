import { type CompiledManuscriptResponse } from '../../lib/api.ts';
import { type ArticleReadinessSummary } from '../../components/composerModel.ts';

export const COMPOSER_INPUT_CLASS =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';

export const COMPOSER_PANEL_CLASS = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

export type ComposerMode = 'single' | 'issue';

export type ComposerDeliveryStatus = 'idle' | 'loading' | 'refused' | 'success' | 'error';

export interface InspectedSourceBlockState {
  projectId: string;
  sourceIdmlFileId: string;
  articleId: string;
  sourceBlockId: string;
  blockSearch: string;
  roleFilter: string;
  blockedOnly: boolean;
}

export interface ArticleReadinessWithCompiled extends ArticleReadinessSummary {
  compiledEntry: CompiledManuscriptResponse | null;
  compiledError: string | null;
  lossReportUnsupported: boolean;
}
