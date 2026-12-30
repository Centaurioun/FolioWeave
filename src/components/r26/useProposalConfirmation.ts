import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  type CompiledManuscriptCompositionContract,
  type CompositionProfileRef,
  type IssueCompositionRequest,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  type ComposerArticleMappings,
  createSignedIssueCompositionRequest,
  type IssueEmphasisPaletteState,
} from '../composerModel.ts';
import type { ComposerProducer } from '../overflowComposerModel.ts';
import {
  type ArticleReadinessWithCompiled,
  type ComposerMode,
} from './composerTypes.ts';

export interface UseProposalConfirmationParams {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord | undefined;
  mode: ComposerMode;
  producer: ComposerProducer;
  selectedProfileRef: CompositionProfileRef | null;
  overflowProducerReady: boolean;
  articleReadiness: ArticleReadinessWithCompiled[];
  articleMappings: ComposerArticleMappings;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  compiledContractsByArticleId: ReadonlyMap<string, CompiledManuscriptCompositionContract | null>;
  proposalInputsKey: string;
  modeCountValid: boolean;
  allReady: boolean;
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  busy: boolean;
  disabled: boolean;
}

export function useProposalConfirmation(params: UseProposalConfirmationParams) {
  const {
    projectId,
    plan,
    sourceIdml,
    mode,
    producer,
    selectedProfileRef,
    overflowProducerReady,
    articleReadiness,
    articleMappings,
    issueEmphasisPalette,
    compiledContractsByArticleId,
    proposalInputsKey,
    modeCountValid,
    allReady,
    confirmed,
    onConfirmationChange,
    onCompose,
    busy,
    disabled,
  } = params;

  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);

  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    if (confirmedRef.current) {
      onConfirmationChange(false);
    }
  }, [proposalInputsKey, onConfirmationChange]);

  const canCompose = Boolean(
    sourceIdml &&
      modeCountValid &&
      allReady &&
      overflowProducerReady &&
      confirmed &&
      proposalDigest &&
      confirmedProposalInputsKey === proposalInputsKey &&
      !digestPending &&
      !busy &&
      !disabled
  );

  const handleConfirm = async (checked: boolean) => {
    if (!checked) {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
      return;
    }
    if (!sourceIdml || !modeCountValid || !allReady || !overflowProducerReady) return;
    setDigestPending(true);
    try {
      // Bind strictly to the exact lossReportDigest already displayed for user review;
      // never silently fetch an unseen digest during confirmation.
      const lossReportDigestsByArticleId = new Map<string, string>();
      for (const { article, compiledEntry } of articleReadiness) {
        if (!compiledEntry?.lossReportDigest) {
          throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
        }
        lossReportDigestsByArticleId.set(article.articleId, compiledEntry.lossReportDigest);
      }
      const created = await createSignedIssueCompositionRequest({
        projectId,
        sourceIdml,
        plan,
        mode,
        ...(producer === 'overflow-safe-v1' && selectedProfileRef
          ? { producer: 'overflow-safe-v1' as const, profileRef: selectedProfileRef }
          : {}),
        articleReadiness,
        articleMappings,
        issueEmphasisPalette,
        compiledContractsByArticleId,
        lossReportDigestsByArticleId,
      });
      if (!mountedRef.current) return;
      setConfirmedProposal(created.request);
      setConfirmedProposalInputsKey(proposalInputsKey);
      setProposalDigest(created.digest);
      onConfirmationChange(true);
    } catch {
      if (!mountedRef.current) return;
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
    } finally {
      if (mountedRef.current) setDigestPending(false);
    }
  };

  const buildProposal = async () => {
    if (
      !canCompose ||
      !confirmedProposal ||
      confirmedProposal.proposalDigest !== proposalDigest ||
      confirmedProposalInputsKey !== proposalInputsKey
    ) {
      return;
    }
    await onCompose(confirmedProposal);
  };

  return {
    proposalDigest,
    digestPending,
    canCompose,
    handleConfirm,
    buildProposal,
  };
}
