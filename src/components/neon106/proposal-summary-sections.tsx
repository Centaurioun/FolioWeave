import React from 'react';
import type { ProposalCard } from '../../../packages/contracts/src/agent-proposals.ts';
import { PlannedImagePreview } from '../PlannedImagePreview.tsx';
import { RevisionComparison } from '../RevisionComparison.tsx';

const TRANSFER_LABELS: Record<string, string> = {
  'paragraph/spacing': 'Paragraf ve satır aralıkları',
  'paragraph/ind': 'Girintiler',
  'paragraph/jc': 'Hizalama',
  'paragraph/contextualSpacing': 'Bağlama göre boşluk',
  'paragraph/widowControl': 'Dul ve yetim satır denetimi',
  'paragraph/keepLines': 'Satırları birlikte tutma',
  'paragraph/keepNext': 'Sonraki paragrafla birlikte tutma',
  'paragraph/snapToGrid': 'Izgaraya hizalama',
  'paragraph/adjustRightInd': 'Sağ girinti',
  'run/no-border': 'Karakter kenarlığı kapalı',
  'run/ligatures-standard-contextual': 'Standart ve bağlamsal harf birleşimleri',
  'run/ligatures-disabled': 'Harf birleşimleri kapalı',
  'paragraph-mark/no-border': 'Paragraf işaretinde kenarlık kapalı',
  'paragraph-mark/ligatures-standard-contextual': 'Paragraf işaretinde standart ve bağlamsal harf birleşimleri',
  'metadata/GoBack': 'Word imlecinin son konumu',
  'run/rFonts': 'Yazı tipi',
  'run/sz': 'Punto',
  'run/szCs': 'Karmaşık yazı puntosu',
  'run/lang': 'Dil ve heceleme',
  'run/noProof': 'Yazım denetimi tercihi',
  'run/kern': 'Karakter çift aralığı',
  'run/spacing': 'Harf aralığı',
  'run/color': 'Metin rengi',
  'metadata/proofErr': 'Word yazım denetimi işaretleri',
  'metadata/lastRenderedPageBreak': 'Word’ün önceki sayfa sonu ipuçları',
};

function formatCharacterComparison(priorCharacters: number, projectedCharacters: number): string {
  if (!priorCharacters) return 'Boş öykü için karşılaştırma yapılamıyor.';
  if (projectedCharacters > priorCharacters) {
    return `${projectedCharacters - priorCharacters} karakter daha uzun. Taşma açısından inceleyin.`;
  }
  if (projectedCharacters < priorCharacters) {
    return `${priorCharacters - projectedCharacters} karakter daha kısa. Boş alanı inceleyin.`;
  }
  return 'Karakter sayıları eşit. Satır kırılışları farklı olabilir.';
}

function CreateProjectSummary({
  action,
}: {
  action: Extract<ProposalCard['action'], { kind: 'create_project' }>;
}) {
  return (
    <>
      <h3 className="font-semibold">Yayın projesi oluştur</h3>
      <p>
        Proje · <bdi>{action.name}</bdi>
      </p>
      <p>
        Yayın · <bdi>{action.publicationTitle}</bdi>
      </p>
    </>
  );
}

function ProfileTemplateSummary({ card }: { card: ProposalCard }) {
  return (
    <>
      <h3 className="font-semibold">Şablondan ayrı sayı taslağı oluştur</h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{card.titles[0]}</bdi> · <bdi>{card.titles[1]}</bdi>
      </p>
      <p>
        <bdi>{card.titles[2]}</bdi> · {card.minPages} sayfa · Hedef {card.maxPages} sayfa
      </p>
      <p>
        {card.profileMatches} yerleşim önerisi · {card.profileWarnings} kural uyarısı
      </p>
      <ul className="max-h-40 overflow-auto">
        {card.profileSuggestions?.map((item) => (
          <li key={item.position}>
            {item.position}. yazı · Sayfalar <bdi>{item.pages.join(', ') || 'belirsiz'}</bdi>
          </li>
        ))}
      </ul>
      <p>Mevcut plan korunur. Yeni eşleşmeler ayrıca onay gerektirir. Metin taşması ölçülmedi.</p>
    </>
  );
}

function ReferenceEraSummary({
  card,
  action,
}: {
  card: ProposalCard;
  action: Extract<ProposalCard['action'], { kind: 'reference_era' }>;
}) {
  return (
    <>
      <h3 className="font-semibold">Seçilen sayılardan yeni tasarım dönemi oluştur</h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{action.label}</bdi>
      </p>
      <ul>
        {card.titles.map((title, index) => (
          <li key={index}>
            <bdi>{title}</bdi>
          </li>
        ))}
      </ul>
      <p>
        Bu kaynaklar yeni etkin dönemi belirler. İleride eklenen sayılar bu seçime otomatik
        katılmaz. Önceki dönemler korunur. Yeni kurallar ve yerleşimler ayrıca inceleme gerektirir.
      </p>
    </>
  );
}

function ContinuationDraftSummary({ card }: { card: ProposalCard }) {
  return (
    <>
      <h3 className="font-semibold">Devam sayfaları için ayrı taslak oluştur</h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{card.titles[0]}</bdi> · <bdi>{card.titles[1]}</bdi>
      </p>
      <p>
        Yazı · <bdi>{card.titles[2]}</bdi>
      </p>
      <p>
        Şablon {card.minPages} sayfa. Üst sınır {card.maxPages} sayfa. Bu işlem dosya üretmez. Sayfa
        ve çerçeve eklenmesi için dizgi önerisini ayrıca onaylayın.
      </p>
    </>
  );
}

function PlanImagesSummary({ card }: { card: ProposalCard }) {
  const review = card.imageReview;
  return (
    <>
      <h3 className="font-semibold">Görsel yerleşim planını kaydet</h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · <bdi>{review?.layout}</bdi>
      </p>
      <p>
        Bu işlem yalnızca sayı planını günceller. IDML içindeki görseller ve bağlantılar değişmez.
        Yerleşimleri InDesign’da uygulayın. Mevcut {review?.retained ?? 0} eşleme korunacak.
      </p>
      <ol className="max-h-96 overflow-auto divide-y">
        {review?.changes.map((row) => (
          <li className="flex flex-wrap gap-3 py-3" key={row.frameRef}>
            {row.fileId && (
              <PlannedImagePreview
                fileId={row.fileId}
                name={row.fileName}
                preview={row.preview}
                fit={row.fit}
              />
            )}
            <div className="min-w-0">
              <strong>
                {row.operation === 'remove'
                  ? 'Plandan kaldır'
                  : row.operation === 'replace'
                    ? 'Eşlemeyi değiştir'
                    : 'Ekle'}
                {' · '}Sayfa <bdi>{row.page}</bdi>
              </strong>
              <p>
                <bdi>{row.manuscript}</bdi>
              </p>
              <p>
                {row.previousName && (
                  <>
                    <bdi>{row.previousName}</bdi> →{' '}
                  </>
                )}
                <bdi>{row.fileName}</bdi>
              </p>
              {row.operation !== 'remove' && (
                <>
                  <p>
                    {row.fit === 'cover'
                      ? 'Çerçeveyi doldur. Kenarlar kırpılabilir.'
                      : 'Görselin tamamını orantılı sığdır.'}
                  </p>
                  {!row.sameStoryPage && (
                    <p className="text-amber-900">
                      Yazı ve görselin aynı sayfada olduğu doğrulanamadı.
                    </p>
                  )}
                  {row.hasExistingLink && <p>Şablonda bu çerçeveye bağlı bir görsel var.</p>}
                </>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

function ReviseIssueSummary({
  card,
  action,
}: {
  card: ProposalCard;
  action: Extract<ProposalCard['action'], { kind: 'revise_issue' }>;
}) {
  const review = card.revisionReview;
  return (
    <>
      <h3 className="font-semibold">Güncellenmiş yazılarla ayrı bir sayı taslağı oluştur</h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · Plan sürümü{' '}
        {action.expectedVersion}
      </p>
      <p>
        Seçilen yazıların tamamı yeni Word sürümüyle değiştirilir. Önceki plan, belgeler ve çıktılar
        korunur.
      </p>
      {review && (
        <>
          {review.affectedImages > 0 && (
            <p className="rounded bg-amber-50 p-2">
              Önceki yazılara bağlı {review.affectedImages} görsel eşlemesi yeniden incelenmeli. Bu
              görseller yeni yazılara otomatik bağlanmayacak.
            </p>
          )}
          <p>
            Yeni taslak · <bdi>{review.draftTitle}</bdi>
          </p>
          <p>
            {review.unchanged} yazı aynı kalacak. Tahmini toplam {review.minPages}–{review.maxPages}{' '}
            sayfa. Hedef {review.targetPages} sayfa. Plan uyarısı sayısı {review.warningCount}.
          </p>
          {review.maxPages > review.targetPages && (
            <p className="text-amber-900">Sayfa hedefi aşılabilir.</p>
          )}
          <ol className="max-h-80 overflow-auto divide-y">
            {review.changes.map((row) => (
              <li key={row.position} className="py-2">
                <strong>
                  {row.position}. <bdi>{row.original}</bdi> → <bdi>{row.revised}</bdi>
                </strong>
                <p>
                  Kaynak blokları {row.originalBlocks} → {row.revisedBlocks}. Değişen aralık sayısı{' '}
                  {row.ranges}. Yalnız biçim değişikliği görülen blok sayısı {row.formatting}.
                </p>
                <p>
                  Tahmini sayfa {row.previousMin}–{row.previousMax} → {row.nextMin}–{row.nextMax}.
                </p>
                <p>
                  Eklenen medya {row.addedMedia} · Çıkarılan medya {row.removedMedia}
                </p>
                {row.notesChanged && (
                  <p>Not kayıtları değişti. Dipnot ve sonnotları karşılaştırın.</p>
                )}
                {row.inspectObjects && <p>Gömülü nesneleri kaynak belgelerde ayrıca inceleyin.</p>}
                {row.previousTarget && (
                  <p>Önceki metin alanı öneri olarak kalacak. Yeniden onay gerekecek.</p>
                )}
                {!card.stale && row.ranges > 0 && (
                  <RevisionComparison
                    requestId={card.requestId}
                    position={row.position}
                    expiresAt={card.expiresAt}
                  />
                )}
                {!row.ranges && (
                  <p>
                    Metin veya biçim farkı saptanmadı. Dosyaların diğer özellikleri farklı olabilir.
                  </p>
                )}
                <details>
                  <summary>Kaynak denetimi</summary>
                  <bdi>{row.disposition}</bdi>
                </details>
              </li>
            ))}
          </ol>
          <p>
            Bu karşılaştırma tüm Word özelliklerini kapsamaz. InDesign’daki elle yapılan
            düzenlemeler karşılaştırılmadı. Yeni dizgi ve taşma denetimi ayrıca yapılmalı.
          </p>
        </>
      )}
    </>
  );
}

function LayoutReviewDetails({
  review,
}: {
  review: NonNullable<ProposalCard['layoutReview']>;
}) {
  const hasRemainders =
    Boolean(review.remainders) &&
    (review.remainders!.reviewCount > 0 || review.remainders!.unresolvedFrames > 0);
  return (
    <>
      {review.continuation && (
        <p className="rounded bg-amber-50 p-3">
          Yapısal önizlemede sayfa sayısı {review.continuation.sourcePages} →{' '}
          {review.continuation.outputPages}. Yazı için {review.continuation.frames} metin çerçevesi
          planlandı. Hedef {review.continuation.budget} sayfa. Gerçek satır akışı InDesign’da
          kontrol edilmeli.
        </p>
      )}
      {review.imageInstructions && (
        <div className="rounded bg-amber-50 p-3">
          <h4 className="font-semibold">Bu kopyada yalnızca yazılar yerleştirilecek</h4>
          <p>
            {review.imageInstructions.total} görsel için yerleşim talimatı var. Kırpma
            gerektirebilecek görsel sayısı {review.imageInstructions.cropRequests}. Mevcut şablon
            görselleri değişmeyecek.
          </p>
          {review.imageInstructions.outdatedBindings > 0 && (
            <p>
              {review.imageInstructions.outdatedBindings} eşleme güncel yazı veya şablona ait
              değil. Kalite kontrol ekranında inceleyin.
            </p>
          )}
        </div>
      )}
      {hasRemainders && review.remainders && (
        <div className="rounded border border-amber-300 bg-amber-50 p-3">
          <h4 className="font-semibold">Önceki sayıdan kalabilecek içerikler</h4>
          <p>
            Yazılarla değiştirilmeyen metinli öykülerin {review.remainders.visibleWithText} tanesi
            görünür sayfalarda. Diğer metinli öykü sayısı {review.remainders.otherWithText}.
            Bağlantısı belirsiz çerçeve sayısı {review.remainders.unresolvedFrames}.
          </p>
          <p>
            Üstbilgi ve sabit bölümler de bu sayılara dahildir. Metinler otomatik silinmez.
            Paylaşmadan önce gizli içerikleri ve kalıp sayfaları da inceleyin.
          </p>
          {review.remainders.examples.length > 0 && (
            <details>
              <summary>En uzun görünür örnekler</summary>
              <ul>
                {review.remainders.examples.map((row, index) => (
                  <li key={index}>
                    Sayfa <bdi>{row.pages.join(', ')}</bdi> · {row.characters} karakter
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {review.typography && (
        <div className="rounded border border-amber-300 bg-amber-50 p-3 space-y-2">
          <h4 className="font-semibold">Word biçimlerinin yerine şablon stilleri uygulanacak</h4>
          <p>
            Listelenen Word özellikleri birebir aktarılmaz. Metin, paragraf sırası ve boş
            paragraflar korunur. Renk, dil ve satır kırılışlarını yeni kopyada inceleyin.
          </p>
          {review.typography.map((row, i) => (
            <div key={i}>
              <strong>
                <bdi>{row.manuscript}</bdi>
              </strong>
              <p>
                {row.properties.map((code) => TRANSFER_LABELS[code] ?? code).join(', ') ||
                  'Ek biçim dönüşümü yok.'}
              </p>
              {row.blankCount > 0 && (
                <p>
                  {row.blankCount} boş paragraf · <bdi>{row.spacerStyle}</bdi>
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      {review.mappings.length > 0 && (
        <details>
          <summary className="cursor-pointer">Stil eşlemeleri ({review.mappings.length})</summary>
          <ul>
            {review.mappings.map((mapping, i) => (
              <li key={i}>
                <bdi>{mapping}</bdi>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function LayoutReviewSummary({
  card,
  action,
}: {
  card: ProposalCard;
  action: Extract<ProposalCard['action'], { kind: 'compose_idml' | 'bind_stories' }>;
}) {
  const review = card.layoutReview;
  return (
    <>
      <h3 className="font-semibold">
        {action.kind === 'compose_idml'
          ? 'Yeni IDML kopyası oluştur'
          : 'Yazı ve öykü bağlantılarını kaydet'}
      </h3>
      <p>
        <bdi>{card.projectName}</bdi> · <bdi>{review?.issue}</bdi> · Plan sürümü{' '}
        {action.expectedVersion}
      </p>
      <p>
        Şablon · <bdi>{review?.layout}</bdi>
      </p>
      {action.kind === 'compose_idml' ? (
        <p>
          Listelenen öykülerin metni yalnızca yeni IDML kopyasında değişir. Özgün belgeler korunur.
          InDesign dizgisi ve taşma kontrolü yapılmaz.
        </p>
      ) : (
        <p>Bu işlem plandaki bağlantıları onaylar. Belgenin metnine dokunmaz.</p>
      )}
      <p className="text-xs">
        Karakter sayıları yalnızca karşılaştırma içindir. Sayfaya sığma, reklam alanları ve sabit
        sayfalar ayrıca kontrol edilmeli.
      </p>
      <ol className="list-decimal pl-5 max-h-64 overflow-auto">
        {review?.targets.map((target, index) => (
          <li className="py-1" key={index}>
            <bdi>{target.manuscript}</bdi> → <bdi>{target.story}</bdi> · Sayfa{' '}
            <bdi>{target.pages.join(', ')}</bdi>
            {(target.pageLabelCount ?? 0) > target.pages.length && (
              <span> ve {target.pageLabelCount! - target.pages.length} sayfa daha</span>
            )}
            <p className="text-xs">
              {target.sourceBlocks} kaynak bloğu · Şablonda {target.priorCharacters} karakter
              {target.projectedCharacters !== undefined && (
                <> · Aktarılacak metinde yaklaşık {target.projectedCharacters} karakter</>
              )}
            </p>
            {target.projectedCharacters !== undefined && (
              <p className="text-xs font-medium text-amber-800">
                {formatCharacterComparison(target.priorCharacters, target.projectedCharacters)}
              </p>
            )}
          </li>
        ))}
      </ol>
      {review && <LayoutReviewDetails review={review} />}
    </>
  );
}

function ImportOrDraftSummary({
  card,
  action,
}: {
  card: ProposalCard;
  action: Exclude<
    ProposalCard['action'],
    {
      kind:
        | 'create_project'
        | 'profile_template'
        | 'reference_era'
        | 'continuation_draft'
        | 'plan_images'
        | 'revise_issue'
        | 'compose_idml'
        | 'bind_stories'
        | 'advance_native_stage';
    }
  >;
}) {
  return (
    <>
      <h3 className="font-semibold">
        {action.kind === 'import_files' ? 'Dosyaları projeye kopyala' : 'Sayı taslağı oluştur'}
      </h3>
      <p>
        Proje · <bdi>{card.projectName ?? 'Bulunamadı'}</bdi> <small>({action.projectId})</small>
      </p>
      {action.kind === 'import_files' ? (
        <>
          <p>
            {action.files.length} dosya · Kaynaklar yerinde kalır. Aynı içeriğe sahip dosyalar
            atlanır.
          </p>
          <ul className="max-h-56 overflow-auto divide-y divide-stone-200">
            {action.files.map((file) => (
              <li className="py-1" key={file.reference}>
                <bdi>{file.name}</bdi> · {Math.ceil(file.sizeBytes / 1024)} KB
                <details>
                  <summary className="cursor-pointer">Kaynak özeti</summary>
                  <code>{file.sha256}</code>
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <p>
            Sayı <bdi>{action.issueNumber}</bdi> · <bdi>{action.issueTitle}</bdi>
          </p>
          <p>
            Hedef {action.targetPageBudget} sayfa.{' '}
            {card.minPages != null && (
              <>
                Yazılar için yaklaşık {card.minPages}–{card.maxPages} sayfa.{' '}
              </>
            )}
            Gerçek dizgi henüz ölçülmedi.
          </p>
          {card.minPages != null && card.minPages > action.targetPageBudget && (
            <p className="text-amber-900">En düşük tahmin sayfa hedefini aşıyor.</p>
          )}
          <ol className="max-h-56 overflow-auto list-decimal pl-5">
            {action.manuscripts.map((item, i) => (
              <li key={item.fileId}>
                <bdi>{card.titles[i] ?? item.fileId}</bdi> · <bdi>{item.section}</bdi>
              </li>
            ))}
          </ol>
          <p>Yazılar bu sırayla taslağa eklenir. Sayfalara yerleştirme ayrıca yapılır.</p>
        </>
      )}
    </>
  );
}

export function ProposalSummary({ card }: { card: ProposalCard }) {
  const action = card.action;
  switch (action.kind) {
    case 'advance_native_stage':
      return (
        <>
          <p>
            Yerel InDesign aşaması: <code>{action.stage}</code>
          </p>
          <p>
            Çalıştırma referansı: <code>{action.runRef.slice(0, 12)}</code> · Onaylandıktan sonra yerel servis çalışanı
            tarafından kilit ve yetki doğrulamasıyla yürütülür. Yayın onayı vermez.
          </p>
        </>
      );
    case 'create_project':
      return <CreateProjectSummary action={action} />;
    case 'profile_template':
      return <ProfileTemplateSummary card={card} />;
    case 'reference_era':
      return <ReferenceEraSummary card={card} action={action} />;
    case 'continuation_draft':
      return <ContinuationDraftSummary card={card} />;
    case 'plan_images':
      return <PlanImagesSummary card={card} />;
    case 'revise_issue':
      return <ReviseIssueSummary card={card} action={action} />;
    case 'compose_idml':
    case 'bind_stories':
      return <LayoutReviewSummary card={card} action={action} />;
    default:
      return <ImportOrDraftSummary card={card} action={action} />;
  }
}
