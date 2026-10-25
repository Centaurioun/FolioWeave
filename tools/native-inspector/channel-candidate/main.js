'use strict';

const { app } = require('indesign');
const { entrypoints, host, versions } = require('uxp');

const ENDPOINT = 'http://127.0.0.1:3000/api/native-channel/report';
const MAX_TICKET_CHARS = 16384;
const MAX_REPORT_CHARS = 32768;
const MAX_FIELD_CHARS = 2048;
let requestStarted = false;
let panelRoot = null;

function boundedText(value) {
  if (value === undefined || value === null) return null;
  try { return String(value).slice(0, MAX_FIELD_CHARS); } catch (_error) { return null; }
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = expected.slice().sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function validText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_CHARS;
}

function exactPathText(value, expected) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_CHARS && value === expected;
}

function validTicket(ticket) {
  const ticketKeys = ['protocolVersion', 'sessionId', 'requestId', 'nonce', 'targetScopeDigest', 'activationScopeDigest', 'expectedHostVersion', 'expectedUxpVersion', 'pluginSha256', 'capabilities', 'issuedAt', 'expiresAt', 'credential', 'target'];
  const targetKeys = ['projectId', 'fileId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId', 'derivativeSha256', 'jobId', 'issuePlanId', 'issuePlanVersion', 'issuePlanDigest', 'materializationId', 'expectedPath'];
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) return false;
  const keys = Object.keys(ticket);
  const optionalEndpoint = keys.includes('endpoint');
  if (!exactKeys(ticket, optionalEndpoint ? ticketKeys.concat('endpoint') : ticketKeys) || !exactKeys(ticket.target, targetKeys)) return false;
  if (optionalEndpoint && ticket.endpoint !== ENDPOINT) return false;
  if (ticket.protocolVersion !== 'folio-native-host-channel-v1') return false;
  for (const key of ['sessionId', 'requestId', 'nonce', 'targetScopeDigest', 'activationScopeDigest', 'expectedHostVersion', 'expectedUxpVersion', 'pluginSha256', 'issuedAt', 'expiresAt', 'credential']) {
    if (!validText(ticket[key])) return false;
  }
  if (!Array.isArray(ticket.capabilities) || ticket.capabilities.length !== 2 || ticket.capabilities[0] !== 'read-document-identity' || ticket.capabilities[1] !== 'read-document-state') return false;
  for (const key of targetKeys) {
    if (key === 'issuePlanVersion') {
      if (!Number.isSafeInteger(ticket.target[key]) || ticket.target[key] < 0) return false;
    } else if (!validText(ticket.target[key])) return false;
  }
  const now = Date.now();
  const issued = Date.parse(ticket.issuedAt);
  const expires = Date.parse(ticket.expiresAt);
  return Number.isFinite(issued) && Number.isFinite(expires) && issued <= now && expires > now && expires > issued;
}

function status(message) {
  const element = panelRoot && panelRoot.getElementById('status');
  if (element) element.textContent = message;
}

async function sendOneReport() {
  if (requestStarted) return;
  const input = panelRoot && panelRoot.getElementById('ticket');
  const button = panelRoot && panelRoot.getElementById('send');
  const raw = input && input.value;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TICKET_CHARS) {
    status('Ticket is empty or exceeds the allowed size.');
    return;
  }
  let ticket;
  try { ticket = JSON.parse(raw); } catch (_error) {
    status('Ticket JSON is invalid.');
    return;
  }
  if (!validTicket(ticket)) {
    status('Ticket is invalid, expired, or outside the supported capability.');
    return;
  }

  requestStarted = true;
  if (button) button.disabled = true;
  let documents;
  let count;
  let doc;
  let documentClaim;
  try {
    documents = app && app.documents;
    if (!documents) throw new Error('document-collection-unavailable');
    count = documents.length;
    if (!Number.isSafeInteger(count) || count !== 1) throw new Error('document-count-unverified');
    doc = documents.item(0);
    if (!doc || typeof doc !== 'object') throw new Error('document-unavailable');
    const rawId = doc.id;
    if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId < 0) throw new Error('document-id-unverified');
    const id = boundedText(rawId);
    const fullName = doc.fullName;
    const filePath = doc.filePath;
    const saved = doc.saved;
    const modified = doc.modified;
    if (id === null || !exactPathText(fullName, ticket.target.expectedPath) ||
        !exactPathText(filePath, ticket.target.expectedPath) || saved !== true || modified !== false) {
      throw new Error('document-identity-or-state-unverified');
    }
    documentClaim = { id, fullName, filePath, saved, modified };
  } catch (_error) {
    status('Open document identity and saved state could not be verified; no report was sent.');
    return;
  }
  const docs = [documentClaim];
  const report = {
    classification: 'authenticated-transport-session-report-untrusted',
    protocolVersion: ticket.protocolVersion,
    sessionId: ticket.sessionId,
    requestId: ticket.requestId,
    nonce: ticket.nonce,
    targetScopeDigest: ticket.targetScopeDigest,
    activationScopeDigest: ticket.activationScopeDigest,
    pluginSha256: ticket.pluginSha256,
    capabilities: ticket.capabilities,
    target: ticket.target,
    capturedAt: new Date().toISOString(),
    host: {
      name: boundedText(host && host.name),
      version: boundedText(host && host.version),
      uxpVersion: boundedText(versions && versions.uxp),
    },
    documentCount: Number.isSafeInteger(count) && count >= 0 ? Math.min(count, 1000000) : null,
    docs,
  };
  const body = JSON.stringify(report);
  if (body.length > MAX_REPORT_CHARS) {
    status('Report exceeded the size limit; no request was sent.');
    return;
  }

  status('Sending one report…');
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` },
      body,
    });
    status(response && response.ok ? 'Report submitted; server acceptance is not host verification.' : 'Server response was not successful; reconcile the request before retrying.');
  } catch (_error) {
    status('Outcome unknown: reconcile this request with FolioWeave before taking further action.');
  }
}

entrypoints.setup({
  panels: {
    nativeHostChannelPanel: {
      create(rootNode) {
        panelRoot = rootNode;
        const button = panelRoot && panelRoot.getElementById('send');
        if (button) button.addEventListener('click', sendOneReport);
      },
    },
  },
});
