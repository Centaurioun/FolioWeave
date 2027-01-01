import React, { useEffect, useRef, useState } from 'react';

export type FolderItem = { file: File; sha256: string; position: number };
export type FolderOutcome = 'added' | 'partial' | 'duplicate' | 'changed' | 'uncertain' | 'storage' | 'rejected';
export type ImportFolder = (
  projectId: string, items: FolderItem[], signal: AbortSignal,
  notify: (position: number, outcome: FolderOutcome) => void,
) => Promise<void>;

type State = FolderOutcome | 'ready' | 'unsupported' | 'size' | 'unreadable' | 'native';
type Row = FolderItem & { state: State; selected: boolean };
const descriptions: Record<State, string> = {
  ready: 'Aktarıma hazır', unsupported: 'Desteklenmeyen tür', size: 'Boş veya 25 MB üzerinde',
  native: 'InDesign’dan IDML kopyası gerekli', unreadable: 'Okunamadı',
  added: 'Eklendi', partial: 'Eklendi, inceleme gerekli', duplicate: 'Aynı içerik zaten var',
  changed: 'Kaynak değişti, klasörü yeniden seçin', uncertain: 'Sonuç belirsiz, proje kayıtlarını kontrol edin',
  storage: 'Kaydedildi, arşiv kopyası eksik', rejected: 'Reddedildi',
};

export async function folderDigest(file: File) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function IssueFolderImport({ projectId, onImport, disabled, focusFolder, onReviewImport }: {
  projectId: string; onImport: ImportFolder; disabled: boolean;
  focusFolder?: boolean; onReviewImport?: () => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [message, setMessage] = useState('');
  const [working, setWorking] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const selected = rows.filter(row => row.state === 'ready' && row.selected);
  const added = rows.filter(row => row.state === 'added' || row.state === 'partial').length;
  const duplicates = rows.filter(row => row.state === 'duplicate').length;
  const attention = rows.filter(row => !['ready', 'added', 'duplicate'].includes(row.state)).length;
  async function preview(files: File[]) {
    if (operation.current || !files.length) return;
    setRows([]);
    if (files.length > 2000) {
      setMessage('Bu klasörde 2.000’den fazla dosya var. Sayıya ait daha küçük bir klasör seçin.');
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setWorking(true);
    const next: Row[] = [];
    try {
      for (const file of files) {
        if (controller.signal.aborted) return;
        const position = next.length;
        setMessage('Dosyalar inceleniyor · ' + (position + 1) + ' / ' + files.length);
        let state: State = 'ready';
        let sha256 = '';
        const parts = (file.webkitRelativePath || file.name).split('/');
        if (parts.some(part => part.startsWith('.') || part.startsWith('~$'))) state = 'unsupported';
        else if (/\.(indd|indt)$/i.test(file.name)) state = 'native';
        else if (!/\.(docx|idml|pdf|jpg|jpeg|png)$/i.test(file.name)) state = 'unsupported';
        else if (!file.size || file.size > 25 * 1024 * 1024) state = 'size';
        else {
          try { sha256 = await folderDigest(file); } catch { state = 'unreadable'; }
        }
        next.push({ file, position, sha256, state, selected: state === 'ready' });
      }
      if (!controller.signal.aborted) {
        setRows(next);
        setMessage('Önizleme hazır. Seçiminizi onaylayana kadar proje değişmez.');
      }
    } finally {
      operation.current = null;
      setWorking(false);
      if (controller.signal.aborted) setMessage('Klasör taraması durduruldu.');
    }
  }

  async function apply() {
    if (operation.current || !selected.length) return;
    const controller = new AbortController();
    operation.current = controller;
    setWorking(true);
    let completed = 0;
    let uncertain = false;
    setMessage('Aktarım başlatıldı.');
    try {
      await onImport(projectId, selected, controller.signal, (position, outcome) => {
        completed++;
        uncertain ||= outcome === 'uncertain';
        setRows(old => old.map(row => row.position === position ? { ...row, state: outcome, selected: false } : row));
        setMessage('İşlenen dosya · ' + completed + ' / ' + selected.length);
      });
      setMessage(uncertain ? 'Aktarım durdu. Son dosyanın kaydını kontrol edin.' :
        controller.signal.aborted || completed !== selected.length ? 'Aktarım durdu. İşlenen dosyalar korundu.' :
        'Aktarım tamamlandı. Dosya sonuçlarını aşağıdan inceleyin.');
    } catch {
      setMessage('Aktarım tamamlanamadı. Yeniden denemeden önce proje kayıtlarını kontrol edin.');
    } finally {
      operation.current = null;
      setWorking(false);
    }
  }
  return <section className="space-y-3 rounded-md border border-[#D6CEBE] p-4 text-sm text-[#44403C]" aria-label="Sayı klasörü">
    <div className="flex flex-wrap items-center gap-3">
      <label className="font-medium">Sayı klasörü seç
        <input type="file" multiple autoFocus={focusFolder} disabled={disabled || working} className="block mt-2 max-w-full text-xs"
          ref={node => { node?.setAttribute('webkitdirectory', ''); }}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void preview(files);
          }} />
      </label>
      {working && <button type="button" className="underline" onClick={() => operation.current?.abort()}>Güvenle durdur</button>}
    </div>
    <p className="text-xs">Alt klasörler de taranır. Word, IDML, PDF, JPEG ve PNG dosyaları yerel projeye kopyalanır. Aynı içerik ikinci kez eklenmez. Aktarım görselleri sayfaya yerleştirmez.</p>
    <p role="status">{message}</p>
    {rows.length > 0 && <>
      {!working && (added + duplicates + attention > 0) && <div className="flex flex-wrap items-center gap-3">
        <p>{added} eklendi · {duplicates} zaten kayıtlı · {attention} dosya incelenmeli</p>
        {onReviewImport && <button type="button" className="underline" disabled={disabled}
          onClick={onReviewImport}>Proje kayıtlarını ve sonraki adımı gör</button>}
      </div>}
      <div className="flex flex-wrap items-center gap-3">
        <span>{rows.length} dosyadan {selected.length} tanesi seçildi</span>
        {[true, false].map(value => <button type="button" key={String(value)} disabled={working || disabled}
          className="underline" onClick={() => setRows(old => old.map(row =>
            row.state === 'ready' ? { ...row, selected: value } : row))}>
          {value ? 'Uygun dosyaları seç' : 'Seçimi kaldır'}
        </button>)}
      </div>
      <ul className="max-h-64 overflow-auto divide-y divide-[#E7E2D8]">
        {rows.map(row => <li key={row.position}>
          <label className="flex flex-wrap items-center gap-2 py-2 text-xs">
            <input type="checkbox" checked={row.selected} disabled={disabled || working || row.state !== 'ready'}
              onChange={() => setRows(old => old.map(r => r.position === row.position ? { ...r, selected: !r.selected } : r))} />
            <bdi className="mr-auto break-all">{row.file.webkitRelativePath || row.file.name}</bdi>
            <span>{descriptions[row.state]}</span>
          </label>
        </li>)}
      </ul>
      {rows.some(row => row.state === 'ready') &&
        <button type="button" disabled={disabled || working || !selected.length} onClick={() => void apply()}
          className="rounded bg-[#292524] text-white disabled:opacity-50 px-3 py-2">Seçilenleri projeye aktar</button>}
    </>}
  </section>;
}
