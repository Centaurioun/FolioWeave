import { useState, type FormEvent } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';

/** Same-origin local owner pairing. The secret is kept only in this component's input state. */
export function LocalPairingPage() {
  const [secret, setSecret] = useState('');
  const [message, setMessage] = useState('');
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
      setMessage(response.ok ? 'Local owner session established.' : 'Pairing was refused. Check the local pairing configuration.');
    } catch {
      setSecret('');
      setMessage('Pairing could not be completed.');
    } finally {
      setBusy(false);
    }
  }

  return <main style={{ maxWidth: 480, margin: '4rem auto', padding: '1.5rem', fontFamily: 'system-ui, sans-serif' }}>
    <h1>FolioWeave local pairing</h1>
    <p>Enter the local pairing secret to establish an owner session for this browser.</p>
    <form onSubmit={pair}>
      <label htmlFor="local-pairing-secret">Local pairing secret</label>
      <input id="local-pairing-secret" name="pairingSecret" type="password" autoComplete="off" spellCheck={false}
        value={secret} onChange={(event) => setSecret(event.target.value)} required
        style={{ display: 'block', boxSizing: 'border-box', width: '100%', margin: '0.5rem 0 1rem', padding: '0.7rem' }} />
      <button type="submit" disabled={busy || !secret}>{busy ? 'Pairing…' : 'Pair this browser'}</button>
    </form>
    <p role="status" aria-live="polite">{message}</p>
  </main>;
}
