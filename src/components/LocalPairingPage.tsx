import { useState, type FormEvent } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';

/** Same-origin local owner pairing. The secret is kept only in this component's input state. */
export function LocalPairingPage() {
  const [secret, setSecret] = useState('');
  const [message, setMessage] = useState('');
  const [paired, setPaired] = useState(false);
  const [busy, setBusy] = useState(false);

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !secret) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await apiFetch('/api/local-identity/pair', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairingSecret: secret }),
      });
      setSecret('');
      setPaired(response.ok);
      setMessage(response.ok ? 'Bu tarayıcı eşleştirildi.' : 'Eşleştirme reddedildi. Bu çalışma alanının anahtarını kontrol edin.');
    } catch {
      setSecret('');
      setMessage('Eşleştirme tamamlanamadı. Yerel sunucu bağlantısını kontrol edin.');
    } finally {
      setBusy(false);
    }
  }

  return <main lang="tr" className="mx-auto mt-16 max-w-lg space-y-5 px-6 text-stone-900">
    <h1 className="text-2xl font-semibold">FolioWeave yerel eşleştirme</h1>
    {!paired && <>
      <p>Bu çalışma alanına ait anahtarı girin. Anahtarı sohbet üzerinden paylaşmayın.</p>
      <form onSubmit={pair} className="space-y-3">
        <label className="block font-medium" htmlFor="local-pairing-secret">Yerel eşleştirme anahtarı</label>
        <input id="local-pairing-secret" name="pairingSecret" type="password" autoComplete="off" spellCheck={false}
          value={secret} onChange={(event) => setSecret(event.target.value)} required disabled={busy}
          className="block w-full rounded border border-stone-500 bg-white p-3" />
        <button className="rounded bg-stone-900 px-4 py-3 text-white disabled:opacity-60"
          type="submit" disabled={busy || !secret}>{busy ? 'Eşleştiriliyor…' : 'Bu tarayıcıyı eşleştir'}</button>
      </form>
    </>}
    <p role="status" aria-live="polite">{message}</p>
    {paired && <div className="space-y-4">
      <p>Proje ve dosya işlemleri ayrı onay gerektirir. Önerileri incelemek işlem başlatmaz.</p>
      <a href="/#oneriler" className="block font-semibold underline">Bekleyen önerileri incele</a>
      <a className="inline-block rounded bg-stone-900 px-4 py-3 text-white" href="/">Çalışma alanına dön</a>
    </div>}
  </main>;
}
