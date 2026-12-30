import { EditorIssueBuilder } from './EditorIssueBuilder.tsx';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import { PlannedImagePreview } from './PlannedImagePreview.tsx';
import { RevisionComparison } from './RevisionComparison.tsx';
import React, { useEffect, useRef, useState } from 'react';
import { ProposalCard, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';

const outcomes: Record<ProposalReceipt['state'], string> = {
  declined: 'Öneri reddedildi.',
  applied: 'İşlem kaydedildi.',
  stale: 'Öneri artık geçerli değil. Güncel bilgilerle yeni bir öneri isteyin.',
  uncertain: 'İşlemin sonucu kesinleşmedi. Tekrar denemeden önce proje kayıtlarını kontrol edin.',
  partial: 'Aktarım yarım kaldı. Eklenen dosyaları ve arşiv kayıtlarını kontrol edin.',
};

const transferLabels: Record<string, string> = {
  'paragraph/spacing': 'Paragraf ve satır aralıkları', 'paragraph/ind': 'Girintiler',
  'paragraph/jc': 'Hizalama', 'paragraph/contextualSpacing': 'Bağlama göre boşluk',
  'paragraph/widowControl': 'Dul ve yetim satır denetimi', 'paragraph/keepLines': 'Satırları birlikte tutma',
  'paragraph/keepNext': 'Sonraki paragrafla birlikte tutma', 'paragraph/snapToGrid': 'Izgaraya hizalama',
  'paragraph/adjustRightInd': 'Sağ girinti', 'run/rFonts': 'Yazı tipi', 'run/sz': 'Punto',
  'run/szCs': 'Karmaşık yazı puntosu', 'run/lang': 'Dil ve heceleme', 'run/noProof': 'Yazım denetimi tercihi',
  'run/kern': 'Karakter çift aralığı', 'run/spacing': 'Harf aralığı', 'run/color': 'Metin rengi',
  'metadata/proofErr': 'Word yazım denetimi işaretleri',
  'metadata/lastRenderedPageBreak': 'Word’ün önceki sayfa sonu ipuçları',
};

function ProposalSummary({ card }: { card: ProposalCard }) {
  const action = card.action;
  if (action.kind === 'create_project') return <>
    <h3 className="font-semibold">Yayın projesi oluştur</h3>
    <p>Proje · <bdi>{action.name}</bdi></p>
    <p>Yayın · <bdi>{action.publicationTitle}</bdi></p>
  </>;
  if (action.kind === 'profile_template') return <>
    <h3 className="font-semibold">Şablondan ayrı sayı taslağı oluştur</h3>
    <p><bdi>{card.projectName}</bdi> · <bdi>{card.titles[0]}</bdi> · <bdi>{card.titles[1]}</bdi></p>
    <p><bdi>{card.titles[2]}</bdi> · {card.minPages} sayfa · Hedef {card.maxPages} sayfa</p>
    <p>{card.profileMatches} yerleşim önerisi · {card.profileWarnings} kural uyarısı</p>
    <ul className="max-h-40 overflow-auto">{card.profileSuggestions?.map(item =>
      <li key={item.position}>{item.position}. yazı · Sayfalar <bdi>{item.pages.join(', ') || 'belirsiz'}</bdi></li>)}</ul>
    <p>Mevcut plan korunur. Yeni eşleşmeler ayrıca onay gerektirir. Metin taşması ölçülmedi.</p>
  </>;
  if (action.kind === 'reference_era') return <>
    <h3 className="font-semibold">Seçilen sayılardan yeni tasarım dönemi oluştur</h3>
    <p><bdi>{card.projectName}</bdi> · <bdi>{action.label}</bdi></p>
    <ul>{card.titles.map((title, index) => <li key={index}><bdi>{title}</bdi></li>)}</ul>
    <p>Bu kaynaklar yeni etkin dönemi belirler. İleride eklenen sayılar bu seçime otomatik katılmaz.
      Önceki dönemler korunur. Yeni kurallar ve yerleşimler ayrıca inceleme gerektirir.</p>
  </>;
  if (action.kind === 'continuation_draft') return <>
    <h3 className="font-semibold">Devam sayfaları için ayrı taslak oluştur</h3>
    <p><bdi>{card.projectName}</bdi> · <bdi>{card.titles[0]}</bdi> · <bdi>{card.titles[1]}</bdi></p>
    <p>Yazı · <bdi>{card.titles[2]}</bdi></p>
    <p>Şablon {card.minPages} sayfa. Üst sınır {card.maxPages} sayfa. Bu işlem dosya üretmez.
      Sayfa ve çerçeve eklenmesi için dizgi önerisini ayrıca onaylayın.</p>
  </>;
  if (action.kind === 'plan_images') {
    const review = card.imageReview;
    return <>
      <h3 className="font-semibold">Görsel yerleşim planını kaydet</h3>
      <p><bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · <bdi>{review?.layout}</bdi></p>
      <p>Bu işlem yalnızca sayı planını günceller. IDML içindeki görseller ve bağlantılar değişmez.
        Yerleşimleri InDesign’da uygulayın. Mevcut {review?.retained ?? 0} eşleme korunacak.</p>
      <ol className="max-h-96 overflow-auto divide-y">
        {review?.changes.map(row => <li className="flex flex-wrap gap-3 py-3" key={row.frameRef}>
          {row.fileId && <PlannedImagePreview fileId={row.fileId} name={row.fileName} preview={row.preview} fit={row.fit} />}
          <div className="min-w-0">
            <strong>{row.operation === 'remove' ? 'Plandan kaldır' : row.operation === 'replace' ? 'Eşlemeyi değiştir' : 'Ekle'}
              {' · '}Sayfa <bdi>{row.page}</bdi></strong>
            <p><bdi>{row.manuscript}</bdi></p>
            <p>{row.previousName && <><bdi>{row.previousName}</bdi> → </>}<bdi>{row.fileName}</bdi></p>
            {row.operation !== 'remove' && <>
              <p>{row.fit === 'cover' ? 'Çerçeveyi doldur. Kenarlar kırpılabilir.' : 'Görselin tamamını orantılı sığdır.'}</p>
              {!row.sameStoryPage && <p className="text-amber-900">Yazı ve görselin aynı sayfada olduğu doğrulanamadı.</p>}
              {row.hasExistingLink && <p>Şablonda bu çerçeveye bağlı bir görsel var.</p>}
            </>}
          </div>
        </li>)}
      </ol>
    </>;
  }
  if (action.kind === 'revise_issue') {
    const review = card.revisionReview;
    return <>
      <h3 className="font-semibold">Güncellenmiş yazılarla ayrı bir sayı taslağı oluştur</h3>
      <p><bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · Plan sürümü {action.expectedVersion}</p>
      <p>Seçilen yazıların tamamı yeni Word sürümüyle değiştirilir. Önceki plan, belgeler ve çıktılar korunur.</p>
      {review && <>
        {review.affectedImages > 0 && <p className="rounded bg-amber-50 p-2">
          Önceki yazılara bağlı {review.affectedImages} görsel eşlemesi yeniden incelenmeli.
          Bu görseller yeni yazılara otomatik bağlanmayacak.
        </p>}
        <p>Yeni taslak · <bdi>{review.draftTitle}</bdi></p>
        <p>{review.unchanged} yazı aynı kalacak. Tahmini toplam {review.minPages}–{review.maxPages} sayfa.
          Hedef {review.targetPages} sayfa. Plan uyarısı sayısı {review.warningCount}.</p>
        {review.maxPages > review.targetPages && <p className="text-amber-900">Sayfa hedefi aşılabilir.</p>}
        <ol className="max-h-80 overflow-auto divide-y">
          {review.changes.map(row => <li key={row.position} className="py-2">
            <strong>{row.position}. <bdi>{row.original}</bdi> → <bdi>{row.revised}</bdi></strong>
            <p>Kaynak blokları {row.originalBlocks} → {row.revisedBlocks}. Değişen aralık sayısı {row.ranges}.
              Yalnız biçim değişikliği görülen blok sayısı {row.formatting}.</p>
            <p>Tahmini sayfa {row.previousMin}–{row.previousMax} → {row.nextMin}–{row.nextMax}.</p>
            <p>Eklenen medya {row.addedMedia} · Çıkarılan medya {row.removedMedia}</p>
            {row.notesChanged && <p>Not kayıtları değişti. Dipnot ve sonnotları karşılaştırın.</p>}
            {row.inspectObjects && <p>Gömülü nesneleri kaynak belgelerde ayrıca inceleyin.</p>}
            {row.previousTarget && <p>Önceki metin alanı öneri olarak kalacak. Yeniden onay gerekecek.</p>}
            {!card.stale && row.ranges > 0 && <RevisionComparison requestId={card.requestId}
              position={row.position} expiresAt={card.expiresAt} />}
            {!row.ranges && <p>Metin veya biçim farkı saptanmadı. Dosyaların diğer özellikleri farklı olabilir.</p>}
            <details><summary>Kaynak denetimi</summary><bdi>{row.disposition}</bdi></details>
          </li>)}
        </ol>
        <p>Bu karşılaştırma tüm Word özelliklerini kapsamaz. InDesign’daki elle yapılan düzenlemeler karşılaştırılmadı.
          Yeni dizgi ve taşma denetimi ayrıca yapılmalı.</p>
      </>}
    </>;
  }
  if (action.kind === 'compose_idml' || action.kind === 'bind_stories') {
    const review = card.layoutReview;
    return <>
      <h3 className="font-semibold">{action.kind === 'compose_idml'
        ? 'Yeni IDML kopyası oluştur' : 'Yazı ve öykü bağlantılarını kaydet'}</h3>
      <p><bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · Plan sürümü {action.expectedVersion}</p>
      <p>Şablon · <bdi>{review?.layout}</bdi></p>
      {action.kind === 'compose_idml' ?
        <p>Listelenen öykülerin metni yalnızca yeni IDML kopyasında değişir. Özgün belgeler korunur. InDesign dizgisi ve taşma kontrolü yapılmaz.</p> :
        <p>Bu işlem plandaki bağlantıları onaylar. Belgenin metnine dokunmaz.</p>}
      <p className="text-xs">Karakter sayıları yalnızca karşılaştırma içindir. Sayfaya sığma, reklam alanları ve sabit sayfalar ayrıca kontrol edilmeli.</p>
      <ol className="list-decimal pl-5 max-h-64 overflow-auto">
        {review?.targets.map((target, index) => <li className="py-1" key={index}>
          <bdi>{target.manuscript}</bdi> → <bdi>{target.story}</bdi> · Sayfa <bdi>{target.pages.join(', ')}</bdi>
          {(target.pageLabelCount ?? 0) > target.pages.length && <span> ve {target.pageLabelCount! - target.pages.length} sayfa daha</span>}
          <p className="text-xs">{target.sourceBlocks} kaynak bloğu · Şablonda {target.priorCharacters} karakter
            {target.projectedCharacters !== undefined && <> · Aktarılacak metinde yaklaşık {target.projectedCharacters} karakter</>}</p>
          {target.projectedCharacters !== undefined && <p className="text-xs font-medium text-amber-800">
            {!target.priorCharacters ? 'Boş öykü için karşılaştırma yapılamıyor.' :
              target.projectedCharacters > target.priorCharacters ?
                (target.projectedCharacters - target.priorCharacters) + ' karakter daha uzun. Taşma açısından inceleyin.' :
              target.projectedCharacters < target.priorCharacters ?
                (target.priorCharacters - target.projectedCharacters) + ' karakter daha kısa. Boş alanı inceleyin.' :
                'Karakter sayıları eşit. Satır kırılışları farklı olabilir.'}
          </p>}
        </li>)}
      </ol>
      {review?.continuation && <p className="rounded bg-amber-50 p-3">
        Yapısal önizlemede sayfa sayısı {review.continuation.sourcePages} → {review.continuation.outputPages}.
        Yazı için {review.continuation.frames} metin çerçevesi planlandı. Hedef {review.continuation.budget} sayfa.
        Gerçek satır akışı InDesign’da kontrol edilmeli.
      </p>}
      {review?.imageInstructions && <div className="rounded bg-amber-50 p-3">
        <h4 className="font-semibold">Bu kopyada yalnızca yazılar yerleştirilecek</h4>
        <p>{review.imageInstructions.total} görsel için yerleşim talimatı var.
          Kırpma gerektirebilecek görsel sayısı {review.imageInstructions.cropRequests}.
          Mevcut şablon görselleri değişmeyecek.</p>
        {review.imageInstructions.outdatedBindings > 0 && <p>
          {review.imageInstructions.outdatedBindings} eşleme güncel yazı veya şablona ait değil.
          Kalite kontrol ekranında inceleyin.
        </p>}
      </div>}
      {review?.remainders && (review.remainders.reviewCount > 0 || review.remainders.unresolvedFrames > 0) &&
        <div className="rounded border border-amber-300 bg-amber-50 p-3">
          <h4 className="font-semibold">Önceki sayıdan kalabilecek içerikler</h4>
          <p>Yazılarla değiştirilmeyen metinli öykülerin {review.remainders.visibleWithText} tanesi görünür sayfalarda.
            Diğer metinli öykü sayısı {review.remainders.otherWithText}. Bağlantısı belirsiz çerçeve sayısı {review.remainders.unresolvedFrames}.</p>
          <p>Üstbilgi ve sabit bölümler de bu sayılara dahildir. Metinler otomatik silinmez.
            Paylaşmadan önce gizli içerikleri ve kalıp sayfaları da inceleyin.</p>
          {review.remainders.examples.length > 0 && <details><summary>En uzun görünür örnekler</summary>
            <ul>{review.remainders.examples.map((row, index) => <li key={index}>
              Sayfa <bdi>{row.pages.join(', ')}</bdi> · {row.characters} karakter
            </li>)}</ul>
          </details>}
        </div>}
      {review?.typography && <div className="rounded border border-amber-300 bg-amber-50 p-3 space-y-2">
        <h4 className="font-semibold">Word biçimlerinin yerine şablon stilleri uygulanacak</h4>
        <p>Listelenen Word özellikleri birebir aktarılmaz. Metin, paragraf sırası ve boş paragraflar korunur.
          Renk, dil ve satır kırılışlarını yeni kopyada inceleyin.</p>
        {review.typography.map((row, i) => <div key={i}>
          <strong><bdi>{row.manuscript}</bdi></strong>
          <p>{row.properties.map(code => transferLabels[code] ?? code).join(', ') || 'Ek biçim dönüşümü yok.'}</p>
          {row.blankCount > 0 && <p>{row.blankCount} boş paragraf · <bdi>{row.spacerStyle}</bdi></p>}
        </div>)}
      </div>}
      {review && review.mappings.length > 0 && <details>
        <summary className="cursor-pointer">Stil eşlemeleri ({review.mappings.length})</summary>
        <ul>{review.mappings.map((mapping, i) => <li key={i}><bdi>{mapping}</bdi></li>)}</ul>
      </details>}
    </>;
  }
  return <>
    <h3 className="font-semibold">{action.kind === 'import_files' ? 'Dosyaları projeye kopyala' : 'Sayı taslağı oluştur'}</h3>
    <p>Proje · <bdi>{card.projectName ?? 'Bulunamadı'}</bdi> <small>({action.projectId})</small></p>
    {action.kind === 'import_files' ? <>
      <p>{action.files.length} dosya · Kaynaklar yerinde kalır. Aynı içeriğe sahip dosyalar atlanır.</p>
      <ul className="max-h-56 overflow-auto divide-y divide-stone-200">
        {action.files.map(file => <li className="py-1" key={file.reference}>
          <bdi>{file.name}</bdi> · {Math.ceil(file.sizeBytes / 1024)} KB
          <details><summary className="cursor-pointer">Kaynak özeti</summary><code>{file.sha256}</code></details>
        </li>)}
      </ul>
    </> : <>
      <p>Sayı <bdi>{action.issueNumber}</bdi> · <bdi>{action.issueTitle}</bdi></p>
      <p>Hedef {action.targetPageBudget} sayfa. {card.minPages != null &&
        <>Yazılar için yaklaşık {card.minPages}–{card.maxPages} sayfa. </>}Gerçek dizgi henüz ölçülmedi.</p>
      {card.minPages != null && card.minPages > action.targetPageBudget && <p className="text-amber-900">En düşük tahmin sayfa hedefini aşıyor.</p>}
      <ol className="max-h-56 overflow-auto list-decimal pl-5">
        {action.manuscripts.map((item, i) => <li key={item.fileId}>
          <bdi>{card.titles[i] ?? item.fileId}</bdi> · <bdi>{item.section}</bdi>
        </li>)}
      </ol>
      <p>Yazılar bu sırayla taslağa eklenir. Sayfalara yerleştirme ayrıca yapılır.</p>
    </>}
  </>;
}

export function EditorProposals({ disabled, onChanged, snapshot }: {
  snapshot?: WorkspaceSnapshot | null;
  disabled: boolean; onChanged: () => Promise<unknown>;
}) {
  const [cards, setCards] = useState<ProposalCard[] | null>(null);
  const [output, setOutput] = useState<{ idml: string; qc: string } | null>(null);
  const [typography, setTypography] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pair, setPair] = useState(false);
  const [message, setMessage] = useState('');
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function run(requestId?: string, decision?: 'accept' | 'decline') {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    setMessage('');
    setPair(false);
    setOutput(null);
    const selected = cards?.find(card => card.requestId === requestId);
    const typographyDigest = decision === 'accept' && typography === requestId &&
      selected?.action.kind === 'compose_idml' && selected.action.templateTypography
      ? selected.action.digest : undefined;
    setTypography(null);
    try {
      const response = await apiFetch('/api/editor-proposals' + (requestId ? '/decision' : ''),
        requestId ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, decision, typographyDigest }) } : { cache: 'no-store' });
      if (response.status === 401) { setPair(true); setCards(null); return; }
      if (!response.ok) throw new Error('PROPOSAL_UNAVAILABLE');
      if (!requestId) {
        setCards(ProposalCard.array().parse(await response.json()));
        return;
      }
      const receipt = ProposalReceipt.parse(await response.json());
      if (receipt.requestId !== requestId) throw new Error('RECEIPT_MISMATCH');
      setCards(null);
      setMessage(outcomes[receipt.state] + (receipt.stored == null ? '' :
        ' Kaydedilen ' + receipt.stored + ' · Atlanan ' + receipt.duplicates + ' · İnceleme gereken ' + receipt.needsReview));
      if (receipt.state === 'applied' && receipt.compositionId && receipt.projectId && receipt.derivativeSha256) {
        const url = '/api/compositions/' + encodeURIComponent(receipt.compositionId) +
          '?projectId=' + encodeURIComponent(receipt.projectId);
        const download = await apiFetch(url, { cache: 'no-store' });
        if (!download.ok) throw new Error('OUTPUT_UNAVAILABLE');
        const { composition } = await download.json();
        if (composition?.compositionId !== receipt.compositionId || composition.projectId !== receipt.projectId ||
            composition.derivativeSha256 !== receipt.derivativeSha256 || !composition.derivativeArtifactId ||
            !composition.qcArtifactId || composition.nativeLayoutVerified !== false) throw new Error('OUTPUT_CHANGED');
        setOutput({
          idml: '/api/artifacts/' + encodeURIComponent(composition.derivativeArtifactId) + '/download',
          qc: '/api/artifacts/' + encodeURIComponent(composition.qcArtifactId) + '/download',
        });
      }
      if (mounted.current && decision === 'accept') await onChanged();
    } catch {
      setCards(null);
      setMessage(requestId ? 'Sonuç doğrulanamadı. İşlemi tekrarlamadan önce proje kayıtlarına bakın.' :
        'Öneriler okunamadı. Yerel bağlantıyı kontrol edin.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <section aria-label="Öneri ve onaylar" className="rounded-md border border-stone-300 bg-white p-4 text-sm space-y-3">
    {snapshot && !snapshot.project.isSampleData && <EditorIssueBuilder key={snapshot.project.projectId}
      snapshot={snapshot} disabled={busy || disabled} review={() => run()} />}
    <button type="button" className="font-semibold underline" disabled={busy || disabled}
      onClick={() => void run()}>Bekleyen önerileri getir</button>
    {disabled && <p>Önce açık işlemi tamamlayın ve bekleyen plan değişikliklerini kaydedin.</p>}
    <p role="status">{busy ? 'İşleniyor…' : message || (cards?.length === 0 ? 'Bekleyen öneri yok.' : '')}</p>
    {output && <div className="space-y-2">
      <p>Yapısal denetim geçti. Yazı taşmalarını InDesign’da kontrol edin.</p>
      <div className="flex gap-4">
        <a className="underline" href={output.idml} download>IDML kopyasını indir</a>
        <a className="underline" href={output.qc} download>Denetim kaydını indir</a>
      </div>
    </div>}
    {pair && <a className="underline" target="_blank" rel="noreferrer" href="/local-pairing">Önerileri görmek için bu tarayıcıyı eşleştirin</a>}
    {cards?.map(card => <article key={card.requestId} className="border-t border-stone-200 pt-3 space-y-2 break-words">
      <ProposalSummary card={card} />
      {!card.stale && card.layoutReview?.typography && <label className="flex items-start gap-2">
        <input type="checkbox" disabled={busy || disabled} checked={typography === card.requestId}
          onChange={event => setTypography(event.target.checked ? card.requestId : null)} />
        Listelenen biçim dönüşümlerini ve boş paragraf stillerini bu kopya için onaylıyorum.
      </label>}
      <p className="text-xs">{card.stale ? 'Bu öneri uygulanamaz. Güncel bir öneri isteyin.' :
        'Son onay saati · ' + new Date(card.expiresAt).toLocaleTimeString('tr-TR')}</p>
      <div className="flex gap-4">
        {!card.stale && <button type="button" className="bg-stone-900 text-white rounded px-3 py-2"
          disabled={disabled || busy || Boolean(card.layoutReview?.typography && typography !== card.requestId)}
          onClick={() => void run(card.requestId, 'accept')}>Onayla ve uygula</button>}
        <button type="button" disabled={disabled || busy} className="underline"
          onClick={() => void run(card.requestId, 'decline')}>Reddet</button>
      </div>
    </article>)}
  </section>;
}
