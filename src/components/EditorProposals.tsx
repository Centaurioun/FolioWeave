import { EditorIssueBuilder } from './EditorIssueBuilder.tsx';
import type { WorkspaceSummary } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import React, { useEffect, useRef, useState } from 'react';
import { ProposalCard, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import { ProposalSummary } from './neon106/proposal-summary-sections.tsx';

const OUTCOMES: Record<ProposalReceipt['state'], string> = {
  declined: 'Öneri reddedildi.',
  applied: 'İşlem kaydedildi.',
  stale: 'Öneri artık geçerli değil. Güncel bilgilerle yeni bir öneri isteyin.',
  uncertain: 'İşlemin sonucu kesinleşmedi. Tekrar denemeden önce proje kayıtlarını kontrol edin.',
  partial: 'Aktarım yarım kaldı. Eklenen dosyaları ve arşiv kayıtlarını kontrol edin.',
};

function resolveTypographyDigest(
  cards: ProposalCard[] | null,
  requestId: string | undefined,
  decision: 'accept' | 'decline' | undefined,
  typography: string | null
): string | undefined {
  if (decision !== 'accept' || typography !== requestId) return undefined;
  const selected = cards?.find((card) => card.requestId === requestId);
  if (selected?.action.kind !== 'compose_idml' || !selected.action.templateTypography) {
    return undefined;
  }
  return selected.action.digest;
}

function formatReceiptMessage(receipt: ProposalReceipt): string {
  const base = OUTCOMES[receipt.state];
  if (receipt.stored == null) return base;
  return (
    base +
    ' Kaydedilen ' +
    receipt.stored +
    ' · Atlanan ' +
    receipt.duplicates +
    ' · İnceleme gereken ' +
    receipt.needsReview
  );
}

function isMatchingCompositionOutput(
  composition: Record<string, unknown> | undefined,
  receipt: ProposalReceipt
): boolean {
  if (!composition) return false;
  if (
    composition.compositionId !== receipt.compositionId ||
    composition.projectId !== receipt.projectId ||
    composition.derivativeSha256 !== receipt.derivativeSha256
  ) {
    return false;
  }
  return (
    Boolean(composition.derivativeArtifactId) &&
    Boolean(composition.qcArtifactId) &&
    composition.nativeLayoutVerified === false
  );
}

async function fetchCompositionDownloads(
  receipt: ProposalReceipt
): Promise<{ idml: string; qc: string } | null> {
  if (
    receipt.state !== 'applied' ||
    !receipt.compositionId ||
    !receipt.projectId ||
    !receipt.derivativeSha256
  ) {
    return null;
  }
  const url =
    '/api/compositions/' +
    encodeURIComponent(receipt.compositionId) +
    '?projectId=' +
    encodeURIComponent(receipt.projectId);
  const download = await apiFetch(url, { cache: 'no-store' });
  if (!download.ok) throw new Error('OUTPUT_UNAVAILABLE');
  const { composition } = await download.json();
  if (!isMatchingCompositionOutput(composition, receipt)) {
    throw new Error('OUTPUT_CHANGED');
  }
  return {
    idml: '/api/artifacts/' + encodeURIComponent(composition.derivativeArtifactId) + '/download',
    qc: '/api/artifacts/' + encodeURIComponent(composition.qcArtifactId) + '/download',
  };
}

function ProposalCardItem({
  card,
  disabled,
  busy,
  typography,
  onTypographyChange,
  onDecide,
}: {
  card: ProposalCard;
  disabled: boolean;
  busy: boolean;
  typography: string | null;
  onTypographyChange: (next: string | null) => void;
  onDecide: (requestId: string, decision: 'accept' | 'decline') => void;
}) {
  const [expired, setExpired] = useState(() => Date.now() >= card.expiresAt);
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, card.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [card.expiresAt]);
  if (expired) return (
    <p role="status">Önerinin süresi doldu. Bekleyen önerileri yeniden getirin.</p>
  );
  const requiresTypographyConsent = Boolean(card.layoutReview?.typography);
  const acceptDisabled =
    disabled || busy || (requiresTypographyConsent && typography !== card.requestId);

  return (
    <article className="border-t border-stone-200 pt-3 space-y-2 break-words">
      <ProposalSummary card={card} />
      {!card.stale && requiresTypographyConsent && (
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            disabled={busy || disabled}
            checked={typography === card.requestId}
            onChange={(event) => onTypographyChange(event.target.checked ? card.requestId : null)}
          />
          Listelenen biçim dönüşümlerini ve boş paragraf stillerini bu kopya için onaylıyorum.
        </label>
      )}
      <p className="text-xs">
        {card.stale
          ? 'Bu öneri uygulanamaz. Güncel bir öneri isteyin.'
          : 'Son onay saati · ' + new Date(card.expiresAt).toLocaleTimeString('tr-TR')}
      </p>
      <div className="flex gap-4">
        {!card.stale && (
          <button
            type="button"
            className="bg-stone-900 text-white rounded px-3 py-2"
            disabled={acceptDisabled}
            onClick={() => onDecide(card.requestId, 'accept')}
          >
            Onayla ve uygula
          </button>
        )}
        <button
          type="button"
          disabled={disabled || busy}
          className="underline"
          onClick={() => onDecide(card.requestId, 'decline')}
        >
          Reddet
        </button>
      </div>
    </article>
  );
}

export function EditorProposals({
  disabled,
  onChanged,
  snapshot,
}: {
  snapshot?: WorkspaceSnapshot | WorkspaceSummary | null;
  disabled: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const [cards, setCards] = useState<ProposalCard[] | null>(null);
  const [output, setOutput] = useState<{ idml: string; qc: string } | null>(null);
  const [typography, setTypography] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pair, setPair] = useState(false);
  const [message, setMessage] = useState('');
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function run(requestId?: string, decision?: 'accept' | 'decline') {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    setMessage('');
    setPair(false);
    setOutput(null);
    const typographyDigest = resolveTypographyDigest(cards, requestId, decision, typography);
    setTypography(null);
    try {
      const response = await apiFetch(
        '/api/editor-proposals' + (requestId ? '/decision' : ''),
        requestId
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ requestId, decision, typographyDigest }),
            }
          : { cache: 'no-store' }
      );
      if (response.status === 401) {
        setPair(true);
        setCards(null);
        return;
      }
      if (!response.ok) throw new Error('PROPOSAL_UNAVAILABLE');
      if (!requestId) {
        setCards(ProposalCard.array().parse(await response.json()));
        return;
      }
      const receipt = ProposalReceipt.parse(await response.json());
      if (receipt.requestId !== requestId) throw new Error('RECEIPT_MISMATCH');
      setCards(null);
      setMessage(formatReceiptMessage(receipt));
      const downloads = await fetchCompositionDownloads(receipt);
      if (downloads) setOutput(downloads);
      if (mounted.current && decision === 'accept') await onChanged();
    } catch {
      setCards(null);
      setMessage(
        requestId
          ? 'Sonuç doğrulanamadı. İşlemi tekrarlamadan önce proje kayıtlarına bakın.'
          : 'Öneriler okunamadı. Yerel bağlantıyı kontrol edin.'
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const reviewOpened = useRef(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (disabled || reviewOpened.current || window.location.hash !== '#oneriler') return;
    reviewOpened.current = true;
    panel.current?.focus();
    void run();
  }, [disabled]);

  return (
    <section
      ref={panel}
      id="oneriler"
      tabIndex={-1}
      aria-label="Öneri ve onaylar"
      className="rounded-md border border-stone-300 bg-white p-4 text-sm space-y-3"
    >
      {snapshot && !snapshot.project.isSampleData && (
        <EditorIssueBuilder
          key={snapshot.project.projectId}
          snapshot={snapshot}
          disabled={busy || disabled}
          review={() => run()}
        />
      )}
      <button
        type="button"
        className="font-semibold underline"
        disabled={busy || disabled}
        onClick={() => void run()}
      >
        Bekleyen önerileri getir
      </button>
      {disabled && <p>Önce açık işlemi tamamlayın ve bekleyen plan değişikliklerini kaydedin.</p>}
      <p role="status">
        {busy ? 'İşleniyor…' : message || (cards?.length === 0 ? 'Bekleyen öneri yok.' : '')}
      </p>
      {output && (
        <div className="space-y-2">
          <p>Yapısal denetim geçti. Yazı taşmalarını InDesign’da kontrol edin.</p>
          <div className="flex gap-4">
            <a className="underline" href={output.idml} download>
              IDML kopyasını indir
            </a>
            <a className="underline" href={output.qc} download>
              Denetim kaydını indir
            </a>
          </div>
        </div>
      )}
      {pair && (
        <a className="underline" target="_blank" rel="noreferrer" href="/local-pairing">
          Önerileri görmek için bu tarayıcıyı eşleştirin
        </a>
      )}
      {cards?.map((card) => (
        <ProposalCardItem
          key={card.requestId}
          card={card}
          disabled={disabled}
          busy={busy}
          typography={typography}
          onTypographyChange={setTypography}
          onDecide={(id, dec) => void run(id, dec)}
        />
      ))}
    </section>
  );
}
