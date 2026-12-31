import React, { useState } from 'react';
import type { IssuePlanArticleItem, VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { StructuredArticle } from '../../packages/contracts/src/r14/docx-content.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import {
  EditorImageConfirmation,
  ImagePickerPage,
  ProposalReceipt,
} from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import { PlannedImagePreview } from './PlannedImagePreview.tsx';

const REASONS: Record<string, string> = {
  UNCHANGED_IMAGE_ASSIGNMENT: 'Seçimlerden biri zaten kayıtlı. Aynı eşlemeyi listeden çıkarın.',
  IMAGE_PLAN_LOCKED: 'Yazı veya bölüm kilitli. Kilitli yerleşimleri değiştiremezsiniz.',
  IMAGE_SIGNATURE_UNAVAILABLE: 'Görsel biçimi doğrulanamadı. PNG veya JPEG dosyasını kontrol edin.',
  IMAGE_TARGET_UNAVAILABLE: 'Önce metin alanı bağlantısını onaylayın.',
  QUEUE_FULL: 'Yeni öneri oluşturmadan önce bekleyen önerileri sonuçlandırın.',
  LOCAL_PAIRING_REQUIRED: 'Görselleri düzenlemek için bu tarayıcıyı eşleştirin.',
  FRAME_SELECTION_UNAVAILABLE: 'Çerçeveler alınamadı. Plan sürümünü ve yazı bağlantısını kontrol edin.',
};

async function send(path: string, input: unknown) {
  const response = await apiFetch('/api/editor-proposals/' + path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error ?? 'REQUEST_FAILED');
  return data;
}

type Choice = {
  frameRef: string;
  page: string;
  position: number;
  file?: UploadedFileRecord;
  fit: 'contain' | 'cover';
};

function isArticleLocked(article: IssuePlanArticleItem, plan: VersionedIssuePlan): boolean {
  if (article.locked) return true;
  return Boolean(
    plan.sectionConstraints?.some((section) => section.sectionId === article.sectionId && section.locked)
  );
}

function isEligibleArticle(article: IssuePlanArticleItem, plan: VersionedIssuePlan): boolean {
  return (
    !isArticleLocked(article, plan) &&
    article.bindingStatus === 'confirmed' &&
    Boolean(article.targetIssueFileId) &&
    Boolean(article.targetStoryId)
  );
}

function isUncertainChangeError(changing: boolean, reason: string): boolean {
  if (!changing) return false;
  return !Object.hasOwn(REASONS, reason);
}

function PendingConfirmationView({
  pending,
  onDecide,
}: {
  pending: EditorImageConfirmation;
  onDecide: (decision: 'accept' | 'decline') => void;
}) {
  return (
    <>
      <h3 className="font-semibold">
        Son kontrol · <bdi>{pending.review.issue}</bdi> · <bdi>{pending.review.layout}</bdi>
      </h3>
      <p>
        Bu istek bekleyen önerilerde de görünür. Son onay saati{' '}
        {new Date(pending.expiresAt).toLocaleTimeString('tr-TR')}.
      </p>
      <ol className="space-y-3 max-h-[60vh] overflow-auto">
        {pending.review.changes.map((row) => (
          <li key={row.frameRef} className="border-t py-2">
            <strong>
              {row.operation === 'remove'
                ? 'Kaldır'
                : row.operation === 'replace'
                  ? 'Değiştir'
                  : 'Ekle'}
              {' · '}Sayfa <bdi>{row.page}</bdi> · <bdi>{row.manuscript}</bdi>
            </strong>
            <p>
              {row.previousName && (
                <>
                  <bdi>{row.previousName}</bdi> →{' '}
                </>
              )}
              <bdi>{row.fileName}</bdi>
            </p>
            {row.fileId && (
              <>
                <p>{row.fit === 'cover' ? 'Doldur ve kırp' : 'Tamamını sığdır'}</p>
                {!row.sameStoryPage && (
                  <p className="text-amber-900">Yazıyla aynı sayfada olduğu doğrulanamadı.</p>
                )}
                {row.hasExistingLink && <p>Şablon çerçevesinde mevcut bağlantı var.</p>}
                <PlannedImagePreview
                  fileId={row.fileId}
                  name={row.fileName}
                  preview={row.preview}
                  fit={row.fit}
                />
              </>
            )}
          </li>
        ))}
      </ol>
      <div className="flex gap-4">
        <button
          type="button"
          className="bg-stone-900 text-white p-2 rounded"
          onClick={() => onDecide('accept')}
        >
          Onayla ve planı kaydet
        </button>
        <button type="button" onClick={() => onDecide('decline')}>
          İsteği iptal et ve düzenle
        </button>
      </div>
    </>
  );
}

function SavedMappingsDetails({
  plan,
  images,
  choices,
  onQueueRemoval,
}: {
  plan: VersionedIssuePlan;
  images: UploadedFileRecord[];
  choices: Choice[];
  onQueueRemoval: (choice: Choice) => void;
}) {
  if (!plan.plannedImages?.length) return null;
  return (
    <details>
      <summary className="cursor-pointer">
        Kayıtlı eşlemeleri kaldır ({plan.plannedImages.length})
      </summary>
      <p>Yalnızca plan kaydı kaldırılır. Kaynak görsel ve IDML dosyası korunur.</p>
      <ol className="max-h-56 overflow-auto divide-y">
        {plan.plannedImages.map((row, index) => {
          const linked = plan.articles.find((a) => a.articleId === row.articleId);
          const source = images.find((f) => f.fileId === row.fileId && f.sha256 === row.sourceSha256);
          const locked = Boolean(linked && isArticleLocked(linked, plan));
          const stale =
            !linked ||
            linked.targetIssueFileId !== row.layoutFileId ||
            linked.targetStoryId !== row.storyId ||
            linked.bindingStatus !== 'confirmed' ||
            !source;
          const alreadyChosen = choices.some((c) => c.frameRef === row.frameRef);
          return (
            <li key={row.frameRef} className="py-2">
              {index + 1}. <bdi>{source?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi> · Yazı{' '}
              {linked?.position ?? 'değişti'}
              {stale && <strong> · Yeniden inceleyin</strong>}
              <button
                type="button"
                className="ml-3"
                disabled={locked || alreadyChosen}
                onClick={() =>
                  onQueueRemoval({
                    frameRef: row.frameRef,
                    position: linked?.position ?? 0,
                    page: '?',
                    fit: row.fit,
                  })
                }
              >
                {locked ? 'Kilitli' : 'Kaldırılacaklara ekle'}
              </button>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function FrameGridSection({
  page,
  same,
  offset,
  image,
  fit,
  choices,
  onSelect,
  onBrowse,
}: {
  page: ImagePickerPage;
  same: boolean;
  offset: number;
  image: UploadedFileRecord | undefined;
  fit: 'contain' | 'cover';
  choices: Choice[];
  onSelect: (frame: ImagePickerPage['frames'][number], file?: UploadedFileRecord) => void;
  onBrowse: (start: number) => void;
}) {
  return (
    <>
      <p>
        {page.total} uygun çerçeve.{' '}
        {same && !page.total && 'Diğer sayfaları görmek için sayfa filtresini kaldırın.'}
      </p>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {page.frames.map((frame, i) => {
          const atLimit = !choices.some((c) => c.frameRef === frame.frameRef) && choices.length >= 40;
          return (
            <article key={frame.frameRef} className="rounded border p-3 space-y-2">
              <strong>
                Sayfa <bdi>{frame.page}</bdi> · Çerçeve {offset + i + 1}
              </strong>
              {!frame.samePage && <p>Yazının sayfasıyla eşleşmedi.</p>}
              {frame.existingLink && <p>Şablonda bağlı görsel var.</p>}
              {frame.assigned && (
                <p>
                  Kayıtlı · Yazı {frame.assignedPosition ?? '?'} ·{' '}
                  <bdi>{frame.assignedName ?? 'Kaynak bulunamadı'}</bdi>
                </p>
              )}
              {image && (
                <PlannedImagePreview
                  key={image.fileId + fit}
                  fileId={image.fileId}
                  name={image.sanitizedName}
                  preview={frame.preview}
                  fit={fit}
                />
              )}
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={!image || atLimit}
                  onClick={() => onSelect(frame, image)}
                >
                  {frame.assigned ? 'Değişiklik seç' : 'Bu alanı seç'}
                </button>
                {frame.assigned && (
                  <button type="button" onClick={() => onSelect(frame)}>
                    Plandan kaldır
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      <div className="flex gap-4">
        {offset > 0 && (
          <button type="button" onClick={() => onBrowse(offset - 6)}>
            Önceki çerçeveler
          </button>
        )}
        {page.next !== null && (
          <button type="button" onClick={() => onBrowse(page.next!)}>
            Sonraki çerçeveler
          </button>
        )}
      </div>
    </>
  );
}

function UnsavedChoicesList({
  choices,
  onUndo,
  onReview,
}: {
  choices: Choice[];
  onUndo: (choice: Choice) => void;
  onReview: () => void;
}) {
  if (!choices.length) return null;
  return (
    <>
      <h3 className="font-semibold">Kaydedilmemiş seçimler ({choices.length})</h3>
      <ul>
        {choices.map((c) => (
          <li key={c.frameRef}>
            Sayfa <bdi>{c.page}</bdi> ·{' '}
            {c.file ? (
              <>
                Yazı {c.position} · <bdi>{c.file.sanitizedName}</bdi> ·{' '}
                {c.fit === 'contain' ? 'Sığdır' : 'Doldur'}
              </>
            ) : (
              'Eşlemeyi kaldır'
            )}
            <button type="button" className="ml-3" onClick={() => onUndo(c)}>
              Seçimi geri al
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={onReview}>
        Değişiklikleri incele
      </button>
    </>
  );
}

export function IssueImagePicker({
  plan,
  files,
  articles,
  disabled,
  onChanged,
}: {
  plan: VersionedIssuePlan;
  files: UploadedFileRecord[];
  articles: StructuredArticle[];
  disabled: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const eligible = plan.articles.filter((a) => isEligibleArticle(a, plan));
  const images = files.filter(
    (f) => f.kind === 'image' && f.status === 'parsed' && !f.isSampleData && f.projectId === plan.projectId
  );
  const [position, setPosition] = useState(eligible[0]?.position ?? 0);
  const [fileId, setFileId] = useState('');
  const [fit, setFit] = useState<'contain' | 'cover'>('contain');
  const [same, setSame] = useState(true);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ImagePickerPage | null>(null);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [pending, setPending] = useState<EditorImageConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const item = eligible.find((a) => a.position === position);
  const layout =
    files.find((f) => f.fileId === item?.targetIssueFileId && f.kind === 'idml') ??
    files.find((f) => f.kind === 'idml' && f.status === 'parsed' && !f.isSampleData);
  const image = images.find((f) => f.fileId === fileId);
  const selection = {
    projectId: plan.projectId,
    planId: plan.planId,
    expectedVersion: plan.version,
    layoutFileId: layout?.fileId,
    layoutSha256: layout?.sha256,
  };
  if (plan.isSampleData || plan.status !== 'proposed' || plan.compositionProfileRef) return null;

  async function perform(work: () => Promise<void>, changing = false) {
    if (busy || disabled || uncertain) return;
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (isUncertainChangeError(changing, reason)) {
        setUncertain(true);
        setMessage(
          'Sonuç doğrulanamadı. İşlemi tekrarlamadan önce üstteki önerileri ve kayıtlı planı kontrol edin.'
        );
      } else {
        setMessage(REASONS[reason] ?? 'Güncel planı ve dosyaları kontrol edin.');
      }
    } finally {
      setBusy(false);
    }
  }

  function browse(start: number) {
    setPage(null);
    void perform(async () => {
      const result = await send('image-frames', {
        ...selection,
        position,
        offset: start,
        samePageOnly: same,
      });
      setPage(ImagePickerPage.parse(result));
      setOffset(start);
    });
  }

  function select(frame: ImagePickerPage['frames'][number], file?: UploadedFileRecord) {
    setChoices((old) => [
      ...old.filter((c) => c.frameRef !== frame.frameRef),
      { frameRef: frame.frameRef, page: frame.page, position, file, fit },
    ]);
  }

  function review() {
    void perform(async () => {
      const assignments = choices.flatMap((c) =>
        c.file
          ? [
              {
                position: c.position,
                fileId: c.file.fileId,
                sourceSha256: c.file.sha256,
                frameRef: c.frameRef,
                fit: c.fit,
              },
            ]
          : []
      );
      const remove = choices.filter((c) => !c.file).map((c) => c.frameRef);
      const response = await send('image-intent', {
        ...selection,
        assignments,
        remove,
        requestKey: crypto.randomUUID(),
      });
      setPending(EditorImageConfirmation.parse(response));
    }, true);
  }

  function decide(decision: 'accept' | 'decline') {
    if (!pending) return;
    const requestId = pending.requestId;
    void perform(async () => {
      const receipt = ProposalReceipt.parse(await send('decision', { requestId, decision }));
      if (receipt.requestId !== requestId) throw new Error('REQUEST_MISMATCH');
      setPending(null);
      if (receipt.state === 'declined') {
        setMessage('Onay isteği iptal edildi. Seçimlerinizi değiştirebilirsiniz.');
        return;
      }
      if (
        receipt.state !== 'applied' ||
        receipt.planId !== plan.planId ||
        receipt.planVersion !== plan.version + 1
      ) {
        throw new Error('PLAN_CHANGED');
      }
      setChoices([]);
      setPage(null);
      setMessage('Görsel planı kaydedildi.');
      await onChanged();
    }, true);
  }

  return (
    <details className="rounded border bg-white p-4 text-sm">
      <summary className="cursor-pointer font-semibold">
        Görselleri yazı ve sayfa çerçeveleriyle eşleştir
      </summary>
      <p className="my-3">
        Onaylanan seçimler sayı planına kaydedilir. IDML dosyası değişmez. Çerçeveye yerleştirme
        InDesign’da yapılır.
      </p>
      {!eligible.length && (
        <p>Yeni görsel eklemek için önce kilitli olmayan bir yazının metin alanını onaylayın.</p>
      )}
      {!layout ? (
        <p>Görsel eşlemelerini düzenlemek için projede okunabilir bir IDML şablonu gerekli.</p>
      ) : (
        <fieldset
          disabled={disabled || busy || uncertain}
          className="space-y-3 [&_button]:underline [&_button:disabled]:opacity-50"
        >
          {pending ? (
            <PendingConfirmationView pending={pending} onDecide={decide} />
          ) : (
            <>
              <SavedMappingsDetails
                plan={plan}
                images={images}
                choices={choices}
                onQueueRemoval={(choice) => setChoices([...choices, choice])}
              />
              {item && (
                <>
                  <div className="grid gap-3 md:grid-cols-2 [&_select]:w-full [&_select]:border [&_select]:p-2">
                    <label>
                      Yazı
                      <select
                        value={position}
                        onChange={(e) => {
                          setPosition(Number(e.target.value));
                          setPage(null);
                        }}
                      >
                        {eligible.map((a) => (
                          <option
                            key={a.position}
                            value={a.position}
                            disabled={Boolean(choices.length && a.targetIssueFileId !== layout?.fileId)}
                          >
                            {a.position}.{' '}
                            {articles.find((article) => article.articleId === a.articleId)?.title ||
                              a.sectionLabel}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Görsel
                      <select value={fileId} onChange={(e) => setFileId(e.target.value)}>
                        <option value="">Görsel seçin</option>
                        {images.map((f) => (
                          <option key={f.fileId} value={f.fileId}>
                            {f.sanitizedName} · {Math.ceil(f.sizeBytes / 1024)} KB
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {!images.length && <p>Önce kaynaklara bir JPEG veya PNG ekleyin.</p>}
                  <div className="flex flex-wrap gap-4">
                    <label>
                      <input
                        type="radio"
                        checked={fit === 'contain'}
                        onChange={() => setFit('contain')}
                      />{' '}
                      Tamamını sığdır
                    </label>
                    <label>
                      <input
                        type="radio"
                        checked={fit === 'cover'}
                        onChange={() => setFit('cover')}
                      />{' '}
                      Doldur ve kırp
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={same}
                        onChange={(e) => {
                          setSame(e.target.checked);
                          setPage(null);
                        }}
                      />{' '}
                      Yalnızca yazının sayfaları
                    </label>
                    <button type="button" disabled={!layout} onClick={() => browse(0)}>
                      Çerçeveleri göster
                    </button>
                  </div>
                  {page && (
                    <FrameGridSection
                      page={page}
                      same={same}
                      offset={offset}
                      image={image}
                      fit={fit}
                      choices={choices}
                      onSelect={select}
                      onBrowse={browse}
                    />
                  )}
                </>
              )}
              <UnsavedChoicesList
                choices={choices}
                onUndo={(choice) => setChoices(choices.filter((row) => row !== choice))}
                onReview={review}
              />
            </>
          )}
        </fieldset>
      )}
      <p role="status" className="my-2">
        {busy ? 'İşleniyor…' : message}
      </p>
      {message === REASONS.LOCAL_PAIRING_REQUIRED && (
        <a href="/local-pairing" target="_blank" rel="noreferrer" className="underline">
          Tarayıcıyı eşleştir
        </a>
      )}
    </details>
  );
}
