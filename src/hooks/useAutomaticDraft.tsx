import React, { useEffect, useRef, useState } from 'react';
import { ProposalHash } from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';

type DraftState = 'applied' | 'closed' | 'unconfirmed';

export async function readDraftResult(
  requestId: string, signal: AbortSignal, fetchStatus = apiFetch
): Promise<DraftState> {
  if (!ProposalHash.safeParse(requestId).success) return 'unconfirmed';
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 300));
    if (signal.aborted) return 'unconfirmed';
    const result = await fetchStatus('/api/editor-proposals/' + requestId + '/status', { cache: 'no-store', signal });
    if (!result.ok) return 'unconfirmed';
    const { state } = await result.json();
    if (state === 'applied') return 'applied';
    if (['stale', 'declined', 'expired'].includes(state)) return 'closed';
    if (state !== 'pending' && state !== 'claimed_or_uncertain') return 'unconfirmed';
  }
  return 'unconfirmed';
}

// Check the original request on recovery. Never resubmit a mutation or manufacture a decision.
export function useAutomaticDraft(
  refresh: () => Promise<unknown>, setStatus: (message: string) => void, clearKey: () => void
) {
  const operation = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    operation.current = new AbortController();
    return () => operation.current?.abort();
  }, []);

  async function check(requestId: string) {
    const signal = operation.current?.signal;
    if (!signal || signal.aborted || reading) return;
    setPending(requestId);
    setReading(true);
    setStatus('Kayıt kontrol ediliyor…');
    try {
      const state = await readDraftResult(requestId, signal);
      if (signal.aborted) return;
      if (state === 'unconfirmed') {
        setStatus('Sonuç henüz doğrulanamadı. Yeni istek göndermeden aynı kaydı kontrol edin.');
        return;
      }
      if (await refresh() === false) {
        setStatus('Proje güncellenemedi. Kayıtları yeniden kontrol edin.');
        return;
      }
      if (signal.aborted) return;
      clearKey();
      setPending(null);
      setStatus(state === 'applied' ? 'Kaydedildi. Güncel kayıtları projenizde inceleyin.' :
        'İstek uygulanmadan kapandı. Güncel kaynakları ve sayı seçimini kontrol edin.');
    } catch {
      if (!signal.aborted) setStatus('Bağlantı kesildi. Aynı kaydı yeniden kontrol edebilirsiniz.');
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  async function watch(response: Response) {
    const requestId = ProposalHash.parse((await response.json()).requestId);
    return check(requestId);
  }

  return {
    watch, locked: Boolean(pending),
    retry: pending && <button type="button" disabled={reading} className="underline"
      onClick={() => void check(pending)}>Kaydı yeniden kontrol et</button>,
  };
}
