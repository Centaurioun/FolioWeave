'use strict';

const { app } = require('indesign');
const { entrypoints, host, versions } = require('uxp');

const MAX_TEXT = 1024;
const MAX_REPORT_CHARS = 8192;

function boundedText(value) {
  if (value === undefined || value === null) return null;
  try {
    return String(value).slice(0, MAX_TEXT);
  } catch (_error) {
    return null;
  }
}

function boundedBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function emitReport() {
  const count = app.documents.length;
  const report = {
    classification: 'host-reported-unbound-untrusted',
    host: {
      name: boundedText(host && host.name),
      version: boundedText(host && host.version),
      uxpVersion: boundedText(versions && versions.uxp),
    },
    status: count === 1 ? 'reported' : 'blocked-document-count',
    documentCount: Number.isSafeInteger(count) && count >= 0 ? Math.min(count, 1000000) : null,
    documents: [],
  };

  if (count === 1) {
    const doc = app.documents.item(0);
    report.documents.push({
      id: boundedText(doc.id),
      fullName: boundedText(doc.fullName),
      filePath: boundedText(doc.filePath),
      saved: boundedBoolean(doc.saved),
      modified: boundedBoolean(doc.modified),
    });
  }

  let output = JSON.stringify(report);
  if (output.length > MAX_REPORT_CHARS) {
    output = JSON.stringify({
      classification: 'host-reported-unbound-untrusted',
      status: 'blocked-report-size',
    });
  }
  console.log(output);
}

entrypoints.setup({
  commands: {
    reportOpenDocumentIdentity: emitReport,
  },
});
