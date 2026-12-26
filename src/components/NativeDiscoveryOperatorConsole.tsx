import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';

type SessionState = 'active' | 'request-dispatched' | 'accepted-untrusted' | 'refused' | 'revoked' | 'expired' | 'reconciliation-required';
type DiscoverySession = { sessionId: string; state: SessionState; expiresAt: string };
type OperatorStatus = {
  serverReady: boolean; discoveryEnabled: boolean; activationReady: boolean; endpoint: string; expectedHostVersion: string; expectedUxpVersion: string;
  candidateId: string; reviewedCandidateRevision: string; candidateSha256: { manifest: string; index: string; mainJs: string };
  candidateInventoryMatches: boolean;
  nativeInspectionAvailable: false; nativeMutationEnabled: false; nativeProofAllowed: false;
};
type Ticket = { protocolVersion: string; capability: string; sessionId: string; requestId: string; credential: string; issuedAt: string; expiresAt: string; expectedHostVersion: string; expectedUxpVersion: string };

async function jsonFetch(path: string, init?: RequestInit) {
  return apiFetch(path, { ...init, credentials: 'same-origin', cache: 'no-store' });
}

export function NativeDiscoveryOperatorConsole() {
  const [operator, setOperator] = useState<OperatorStatus | null>(null);
  const [paired, setPaired] = useState<boolean | null>(null);
  const [pairingConfigured, setPairingConfigured] = useState<boolean | null>(null);
  const [sessionsReconciled, setSessionsReconciled] = useState(false);
  const [sessions, setSessions] = useState<DiscoverySession[]>([]);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [hostVersion, setHostVersion] = useState('');
  const [uxpVersion, setUxpVersion] = useState('');
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [scopeAuthorized, setScopeAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [clipboardWarning, setClipboardWarning] = useState(false);
  const [ticketTextVisible, setTicketTextVisible] = useState(false);
  const activationLock = useRef(false);
  const ticketRegionRef = useRef<HTMLElement | null>(null);
  const sessionsHeadingRef = useRef<HTMLHeadingElement | null>(null);

  async function refreshSessions(): Promise<DiscoverySession[]> {
    setSessionsReconciled(false);
    const response = await jsonFetch('/api/native-discovery/sessions');
    if (response.status === 401) { setPaired(false); setSessions([]); setTicket(null); setTicketTextVisible(false); setClipboardWarning(false); throw new Error('Owner session expired; pair again and reconcile before any new ticket.'); }
    if (!response.ok) throw new Error('Session reconciliation is unavailable. Do not issue another ticket.');
    const body = await response.json() as { sessions: DiscoverySession[] };
    setSessions(body.sessions);
    setSessionsReconciled(true);
    const current = ticket && body.sessions.find((item) => item.sessionId === ticket.sessionId);
    if (current && current.state !== 'active') { setTicket(null); setTicketTextVisible(false); setClipboardWarning(false); }
    return body.sessions;
  }

  async function refreshPreflight() {
    setError('');
    setSessionsReconciled(false);
    try {
      const [readinessResponse, pairingResponse] = await Promise.all([
        jsonFetch('/api/native-discovery/operator-status'), jsonFetch('/api/local-identity/status'),
      ]);
      if (!readinessResponse.ok) throw new Error('Local server readiness is unavailable.');
      setOperator(await readinessResponse.json() as OperatorStatus);
      if (pairingResponse.ok) {
        const pairing = await pairingResponse.json() as { paired: boolean; pairingConfigured: boolean };
        setPaired(pairing.paired);
        setPairingConfigured(pairing.pairingConfigured);
        if (pairing.paired) await refreshSessions();
      } else { setPaired(false); setPairingConfigured(false); }
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Preflight could not be read.'); }
  }

  useEffect(() => { void refreshPreflight(); }, []);
  useEffect(() => {
    if (!ticket) return;
    const delay = Math.max(0, Date.parse(ticket.expiresAt) - Date.now());
    const timer = window.setTimeout(() => {
      const focusWillBeRemoved = Boolean(ticketRegionRef.current?.contains(document.activeElement));
      setTicket(null); setClipboardWarning(false); setTicketTextVisible(false);
      setMessage('Ticket expired in this page state; no replacement was created. Reconcile the durable session before further action.');
      if (focusWillBeRemoved) requestAnimationFrame(() => sessionsHeadingRef.current?.focus());
      void refreshSessions();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [ticket?.sessionId, ticket?.expiresAt]);

  const unresolved = sessions.some((session) => session.state === 'active' || session.state === 'request-dispatched' || session.state === 'reconciliation-required');
  const formReady = paired === true && sessionsReconciled && operator?.serverReady === true && operator.discoveryEnabled === true && operator.activationReady === true && operator.candidateInventoryMatches &&
    hostVersion === operator.expectedHostVersion && uxpVersion === operator.expectedUxpVersion && zeroConfirmed && scopeAuthorized && !unresolved && !busy && !ticket;

  async function activate() {
    if (!formReady || activationLock.current) return;
    activationLock.current = true; setBusy(true); setError(''); setMessage('');
    try {
      // Do not add browser-controlled Origin or Fetch Metadata headers. The browser supplies them.
      const response = await jsonFetch('/api/native-discovery/activation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedHostVersion: hostVersion, expectedUxpVersion: uxpVersion, confirmZeroDocumentDiscovery: true }),
      });
      const body = await response.json() as { ticket?: Ticket; reason?: string };
      if (!response.ok || !body.ticket) throw new Error(body.reason ?? 'Activation was refused. Reconcile sessions before any further action.');
      setTicket(body.ticket);
      setClipboardWarning(false);
      setTicketTextVisible(false);
      setScopeAuthorized(false);
      setMessage('One ticket was issued. No discovery report has been sent; transfer the ticket to the reviewed UXP panel and use its one deliberate send action.');
      await refreshSessions();
    } catch (caught) {
      setTicket(null);
      const text = caught instanceof Error ? caught.message : 'Activation outcome is uncertain.';
      setError(`${text} Reconcile durable sessions; do not retry automatically.`);
      try { await refreshSessions(); } catch { /* unresolved warning remains until an explicit successful reconciliation */ }
    } finally { activationLock.current = false; setBusy(false); }
  }

  async function copyTicket() {
    if (!ticket || Date.now() >= Date.parse(ticket.expiresAt)) return;
    try {
      const ticketJson = JSON.stringify(ticket);
      await navigator.clipboard.writeText(ticketJson);
      // Some embedded browsers resolve writeText without updating the Mac's shared clipboard.
      // Verify only the value we just wrote; never surface unrelated clipboard contents.
      if (await navigator.clipboard.readText() !== ticketJson) throw new Error('clipboard-write-not-confirmed');
      setClipboardWarning(true);
      setMessage('Copy verified. Click the ticket field in InDesign and press ⌘V.');
    } catch {
      setClipboardWarning(false);
      setError('The browser could not verify the Mac clipboard. Use “Show ticket JSON” below, then select and copy it manually.');
    }
  }

  async function reconcile(sessionId?: string) {
    setError('');
    try {
      if (sessionId) {
        const response = await jsonFetch(`/api/native-discovery/sessions/${encodeURIComponent(sessionId)}`);
        if (!response.ok) throw new Error('Session status could not be reconciled.');
        const body = await response.json() as { session: DiscoverySession };
        setSessions((old) => [body.session, ...old.filter((item) => item.sessionId !== body.session.sessionId)]);
        if (body.session.state !== 'active' && ticket?.sessionId === body.session.sessionId) { setTicket(null); setTicketTextVisible(false); setClipboardWarning(false); }
        setMessage(`Durable session state refreshed: ${body.session.state}. Only accepted-untrusted means transport was observed.`);
      } else {
        const current = await refreshSessions();
        setMessage(`Durable session list refreshed: ${current.map((item) => item.state).join(', ') || 'no sessions listed'}. Only accepted-untrusted means transport was observed.`);
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Reconciliation failed.'); }
  }

  async function revoke(sessionId: string) {
    if (!window.confirm('Revoke this unused active ticket? This cannot undo a report that was already dispatched.')) return;
    setBusy(true); setError('');
    try {
      const response = await jsonFetch(`/api/native-discovery/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('Ticket was not revoked; reconcile its durable state.');
      setTicket(null); setClipboardWarning(false); setTicketTextVisible(false); await reconcile(sessionId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Revocation outcome is uncertain.'); }
    finally { setBusy(false); }
  }

  return <main id="main-content" tabIndex={-1} style={{ maxWidth: 900, margin: '2rem auto', padding: '1.25rem', fontFamily: 'var(--font-sans, system-ui)' }}>
    <a href="/" style={{ display: 'inline-block', marginBottom: '1rem' }}>← FolioWeave Studio</a>
    <h1>Stage 0 Discovery Operator Console</h1>
    <p>This local-only workflow creates one short-lived UXP discovery ticket. The browser never sends the discovery report and cannot prove InDesign document state.</p>
    <section aria-labelledby="preflight-heading" style={panelStyle}>
      <h2 id="preflight-heading">Preflight</h2>
      <dl>
        <dt>Local pairing</dt><dd>{paired === null ? 'Checking…' : paired ? 'Owner browser session established' : <>Not paired — <a href="/local-pairing">pair this browser</a></>}</dd>
        <dt>Pairing configuration</dt><dd>{pairingConfigured === null ? 'Checking…' : pairingConfigured ? 'Configured; secret is not exposed here' : 'Not configured'}</dd>
        <dt>Server readiness</dt><dd>{operator ? operator.serverReady ? 'Ready' : 'Unavailable' : 'Checking…'}</dd>
        <dt>Stage 0 discovery</dt><dd>{operator ? operator.discoveryEnabled ? 'Enabled by server' : 'Disabled by server' : 'Checking…'}</dd>
        <dt>Activation lock</dt><dd>{operator ? operator.activationReady ? 'Available' : 'Unavailable; existing lock requires safe operator recovery' : 'Checking…'}</dd>
        <dt>Expected host / raw UXP</dt><dd><code>{operator?.expectedHostVersion ?? '—'} / {operator?.expectedUxpVersion ?? '—'}</code> (expected values, not current host observation)</dd>
        <dt>Previously reviewed candidate</dt><dd><code>{operator?.candidateId ?? '—'}</code>; review source revision <code>{operator?.reviewedCandidateRevision ?? '—'}</code></dd>
        <dt>Candidate SHA-256 inventory</dt><dd className="hash-list">{operator && Object.entries(operator.candidateSha256).map(([name, hash]) => <div key={name}><code>{name}: {hash}</code></div>)}<p>{operator?.candidateInventoryMatches ? 'Current local candidate files match this inventory.' : 'Candidate inventory mismatch or unavailable; activation is disabled.'}</p></dd>
        <dt>Report endpoint</dt><dd><code>{operator?.endpoint ?? '—'}</code></dd>
        <dt>Native capabilities</dt><dd>Inspection unavailable · mutation disabled · proof unavailable</dd>
      </dl>
      <button type="button" onClick={() => { setError(''); void refreshPreflight(); }}>Refresh preflight and session state</button>
    </section>

    <section aria-labelledby="activation-heading" style={panelStyle}>
      <h2 id="activation-heading">Issue one ticket</h2>
      <p>Enter the host and raw UXP values measured for this attempt. They are operator-entered claims. This browser does not inspect InDesign or prove that zero documents are open.</p>
      <label htmlFor="expected-host-version">Measured InDesign host.version</label>
      <input id="expected-host-version" value={hostVersion} onChange={(event) => setHostVersion(event.target.value)} autoComplete="off" />
      <label htmlFor="expected-uxp-version">Measured raw require('uxp').versions.uxp</label>
      <input id="expected-uxp-version" value={uxpVersion} onChange={(event) => setUxpVersion(event.target.value)} autoComplete="off" />
      <label className="zero-ack" htmlFor="zero-document-confirmation"><input id="zero-document-confirmation" type="checkbox" checked={zeroConfirmed} onChange={(event) => setZeroConfirmed(event.target.checked)} /> I independently confirmed zero open InDesign documents for this bounded discovery attempt.</label>
      <label className="zero-ack" htmlFor="exact-scope-authorization"><input id="exact-scope-authorization" type="checkbox" checked={scopeAuthorized} onChange={(event) => setScopeAuthorized(event.target.checked)} /> I have fresh owner authorization for this exact one-ticket, one-click Stage 0 scope.</label>
      <p>This acknowledgement does not create or replace owner authorization. A ticket does not authorize document operations or native proof.</p>
      <button type="button" disabled={!formReady} onClick={() => void activate()}>{busy ? 'Working…' : 'Issue one Stage 0 discovery ticket'}</button>
      {!formReady && <p>Activation is blocked until pairing, available activation lock, current candidate inventory, successful session reconciliation, exact expected values, zero-document acknowledgement, exact-scope authorization acknowledgement and resolved prior sessions are confirmed.</p>}
    </section>

    {ticket && <section ref={ticketRegionRef} aria-labelledby="ticket-heading" style={panelStyle}>
      <h2 id="ticket-heading">Ephemeral ticket handoff</h2>
      <p>This is the one-use text the InDesign panel needs. You do not need to read or edit it. It stays in this page’s memory and expires: <time dateTime={ticket.expiresAt}>{new Date(ticket.expiresAt).toLocaleString()}</time>.</p>
      <button type="button" onClick={() => void copyTicket()}>Copy ticket JSON to clipboard</button>
      {clipboardWarning && <p role="status">Copy verified. In InDesign, click the empty ticket box and press <kbd>⌘V</kbd>. The clipboard temporarily contains a sensitive one-use ticket.</p>}
      <button type="button" onClick={() => { setTicketTextVisible((visible) => !visible); setError(''); }} aria-expanded={ticketTextVisible} aria-controls={ticketTextVisible ? 'ticket-json-fallback' : undefined}>
        {ticketTextVisible ? 'Hide ticket JSON' : 'Show ticket JSON for manual copy'}
      </button>
      {ticketTextVisible && <>
        <label htmlFor="ticket-json-fallback">Ticket text (click inside, press ⌘A then ⌘C; in InDesign click the ticket box and press ⌘V)</label>
        <textarea id="ticket-json-fallback" readOnly value={JSON.stringify(ticket)} onClick={(event) => event.currentTarget.select()} rows={6} style={{ display: 'block', width: '100%', margin: '0.75rem 0', fontFamily: 'monospace' }} />
        <p role="note">This text is a temporary bearer ticket. Keep it on this Mac, paste it only into the reviewed FolioWeave InDesign panel, and do not send or screenshot it.</p>
      </>}
      <p>After transfer, you must deliberately click the UXP panel’s “Send one discovery report” action. This page does not dispatch it.</p>
    </section>}

    <section aria-labelledby="sessions-heading" style={panelStyle}>
      <h2 ref={sessionsHeadingRef} id="sessions-heading" tabIndex={-1}>Durable session reconciliation</h2>
      {sessions.length === 0 ? <p>No retained discovery sessions are currently listed.</p> : <ul>{sessions.map((session) => <li key={session.sessionId} className="session-row">
        <p><code>{session.sessionId}</code> — <strong>{session.state}</strong> — expires {new Date(session.expiresAt).toLocaleString()}</p>
        {session.state === 'active' && <button type="button" disabled={busy} onClick={() => void revoke(session.sessionId)}>Revoke unused active ticket</button>}
        <button type="button" disabled={busy} onClick={() => void reconcile(session.sessionId)}>Check durable status</button>
      </li>)}</ul>}
      {unresolved && <p role="alert">An active or unresolved session exists. Do not issue another ticket. Reconcile or revoke an active unused ticket first.</p>}
      <p>Classification: only <code>accepted-untrusted</code> is transport observed. Host/runtime values remain claims; native document inspection and proof are unavailable.</p>
    </section>
    <p role="status" aria-live="polite">{message}</p>
    {error && <p role="alert">{error}</p>}
  </main>;
}

const panelStyle: React.CSSProperties = { border: '1px solid #d6d3d1', borderRadius: 12, padding: '1rem', margin: '1rem 0', background: '#fffdf9' };
