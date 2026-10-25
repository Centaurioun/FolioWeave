'use strict';

const { app } = require('indesign');
const { entrypoints, host, versions } = require('uxp');
const ENDPOINT = 'http://127.0.0.1:3000/api/native-discovery/report';
const LIMITS = ['Host and runtime values are untrusted claims.', 'Native document inspection was not performed.', 'Native proof is not available.'];
let panelRoot = null;
let requestStarted = false;

const HOST_VERSION = /^\d+\.\d+(?:\.\d+){0,2}$/;
const UXP_VERSION = /^(?:\d+\.\d+(?:\.\d+){0,2}|uxp-\d+\.\d+(?:\.\d+){0,2}(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?)$/;
function element(root, id) { return root && typeof root.querySelector === 'function' ? root.querySelector(`#${id}`) : null; }
function status(text) { const el = element(panelRoot, 'status'); if (el) el.textContent = text; }
function strictTicket(value) {
  const keys = ['protocolVersion','capability','sessionId','requestId','credential','issuedAt','expiresAt','expectedHostVersion','expectedUxpVersion'].sort();
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join('|') !== keys.join('|')) return false;
  if (value.protocolVersion !== 'folio-native-host-discovery-v1' || value.capability !== 'discover-host-runtime') return false;
  if (!/^[0-9a-f-]{36}$/.test(value.sessionId) || !/^[0-9a-f-]{36}$/.test(value.requestId) || !/^[A-Za-z0-9_-]{43}$/.test(value.credential)) return false;
  const issued = Date.parse(value.issuedAt); const expires = Date.parse(value.expiresAt); const now = Date.now();
  return Number.isFinite(issued) && Number.isFinite(expires) && issued <= now && expires > now && expires - issued <= 60000 &&
    HOST_VERSION.test(value.expectedHostVersion) && UXP_VERSION.test(value.expectedUxpVersion);
}
function boundedHostVersion(value) { return typeof value === 'string' && value.length > 0 && value.length <= 32 && HOST_VERSION.test(value); }
function boundedUxpVersion(value) { return typeof value === 'string' && value.length > 0 && value.length <= 32 && UXP_VERSION.test(value); }
async function discoverOnce() {
  if (requestStarted) return;
  requestStarted = true;
  const button = element(panelRoot, 'discover'); if (button) button.disabled = true;
  const ticketInput = element(panelRoot, 'ticket');
  const raw = ticketInput && ticketInput.value;
  let ticket;
  try { if (typeof raw !== 'string' || raw.length < 1 || raw.length > 8192) throw new Error(); ticket = JSON.parse(raw); }
  catch { status('Ticket unavailable or malformed. This panel will not retry.'); return; }
  if (!strictTicket(ticket)) { status('Ticket invalid or expired. This panel will not retry.'); return; }
  let documentCount;
  try {
    const documents = app && app.documents;
    if (!documents) throw new Error('document collection unavailable');
    documentCount = documents.length;
    if (!Number.isSafeInteger(documentCount) || documentCount !== 0) throw new Error('open document count is not zero');
  } catch { status('Zero open documents could not be confirmed; no request was sent.'); return; }
  let hostName; let hostVersion; let uxpRuntimeVersion;
  try { hostName = host && host.name; hostVersion = host && host.version; uxpRuntimeVersion = versions && versions.uxp; }
  catch { status('Host or runtime metadata could not be read; no request was sent.'); return; }
  if (hostName !== 'InDesign' || !boundedHostVersion(hostVersion) || !boundedUxpVersion(uxpRuntimeVersion) ||
      hostVersion !== ticket.expectedHostVersion || uxpRuntimeVersion !== ticket.expectedUxpVersion) {
    status('Host or runtime claim is missing or differs from the owner-approved expectation; no request was sent.'); return;
  }
  const report = { protocolVersion: ticket.protocolVersion, capability: ticket.capability,
    classification: 'uxp-transport-discovery-untrusted-v1', sessionId: ticket.sessionId, requestId: ticket.requestId,
    capturedAt: new Date().toISOString(), host: { name: 'InDesign', version: hostVersion }, uxpRuntimeVersion,
    openDocumentCount: 0, transportOutcome: 'request-sent', evidenceLimits: LIMITS };
  status('Sending one zero-document transport report…');
  try {
    const response = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` }, body: JSON.stringify(report) });
    status(response && response.ok ? 'Transport observed. Host version CLAIMED. Native document inspection NOT PERFORMED. Native proof NOT AVAILABLE.' : 'Transport not observed or report refused. Reconcile this one-use request; do not retry.');
  } catch { status('Transport outcome unknown. Reconcile this one-use request; do not retry.'); }
}
entrypoints.setup({ panels: { hostDiscoveryPanel: { create(rootNode) { panelRoot = rootNode; const button = element(rootNode, 'discover'); if (button) button.addEventListener('click', discoverOnce); } } } });
