'use strict';

// Deliberately separate from the read-only inspector. This panel has one
// explicit, synthetic-only setup operation and receives plugin-temp access.
const { app, SaveOptions } = require('indesign');
const { entrypoints, storage } = require('uxp');

const FIXTURE_TEXT = 'FolioWeave synthetic inspection fixture.';
const MAX_RECEIPT_CHARS = 4096;
let root = null;
let used = false;
let running = false;

function nativeId(value) {
  return value && Number.isSafeInteger(value.id) && value.id >= 0 ? String(value.id) : null;
}

function pathOf(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value.nativePath === 'string' && value.nativePath.length > 0) return value.nativePath;
  return null;
}

function isWithinFolder(path, folder) {
  if (typeof path !== 'string' || typeof folder !== 'string' || path.length === 0 || folder.length === 0) return false;
  const normalizeSeparators = value => value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const normalizedPath = normalizeSeparators(path);
  const normalizedFolder = normalizeSeparators(folder).replace(/\/+$/, '');
  if (!normalizedFolder || normalizedFolder === '/' || /^[a-zA-Z]:$/.test(normalizedFolder)) return false;
  const isAbsolute = value => value.charAt(0) === '/' || /^[a-zA-Z]:\//.test(value);
  if (!isAbsolute(normalizedPath) || !isAbsolute(normalizedFolder)) return false;
  const hasDotSegment = value => value.split('/').some(segment => segment === '.' || segment === '..');
  if (hasDotSegment(normalizedPath) || hasDotSegment(normalizedFolder)) return false;
  return normalizedPath.indexOf(normalizedFolder + '/') === 0;
}

function setStatus(message) {
  const status = root && root.getElementById('status');
  if (status) status.textContent = message;
}

async function createOnce() {
  if (used || running) return;
  running = true;
  const receiptOutput = root && root.getElementById('receipt');
  let document = null;
  let temporaryPath = null;
  let expectedPath = null;
  let saveAttempted = false;
  let saveCompleted = false;
  try {
    if (!app || !app.documents || app.documents.length !== 0) throw new Error('all-documents-must-be-closed');

    // This panel creates a brand-new synthetic document; it never selects,
    // opens, inspects, or saves an existing document.
    used = true;
    document = app.documents.add(true);
    if (!document || !document.pages || document.pages.length < 1) throw new Error('synthetic-document-page-unavailable');

    const paragraphStyle = document.paragraphStyles.add({ name: 'FolioWeave Synthetic Body' });
    const page = document.pages.item(0);
    const frame = page.textFrames.add(undefined, undefined, undefined, {
      name: 'FolioWeave Synthetic Fixture Frame',
      geometricBounds: [36, 36, 180, 324],
    });
    if (!frame || !frame.parentStory || !frame.parentStory.paragraphs || frame.parentStory.paragraphs.length < 1) {
      throw new Error('synthetic-story-unavailable');
    }
    frame.contents = FIXTURE_TEXT;
    frame.parentStory.paragraphs.item(0).appliedParagraphStyle = paragraphStyle;

    const temporaryFolder = await storage.localFileSystem.getTemporaryFolder();
    const suffix = Date.now().toString(16) + '-' + Math.random().toString(16).slice(2, 10);
    const file = await temporaryFolder.createFile('folio-weave-goal-a-task-02-' + suffix + '.indd', { overwrite: false });
    expectedPath = pathOf(file);
    temporaryPath = pathOf(temporaryFolder);
    if (!expectedPath || !temporaryPath || !isWithinFolder(expectedPath, temporaryPath)) {
      throw new Error('temporary-file-location-could-not-be-confirmed');
    }

    saveAttempted = true;
    document.save(file);
    saveCompleted = true;
    const savedPath = pathOf(document.fullName);
    const documentId = nativeId(document);
    const storyId = nativeId(frame.parentStory);
    const frameId = nativeId(frame);
    const styleId = nativeId(paragraphStyle);
    if (savedPath !== expectedPath || document.saved !== true || document.modified !== false || !documentId || !storyId || !frameId || !styleId) {
      throw new Error('saved-synthetic-document-identity-unavailable');
    }

    const receipt = {
      kind: 'synthetic-fixture-setup-only',
      fullName: savedPath,
      documentId,
      pageCount: document.pages.length,
      storyId,
      textFrameId: frameId,
      paragraphStyleId: styleId,
      savedInPluginTemporaryStorage: true,
      instructions: 'Unload this setup panel before loading the separate A4 read-only inspector.',
    };
    const serialized = JSON.stringify(receipt, null, 2);
    if (serialized.length > MAX_RECEIPT_CHARS) throw new Error('fixture-receipt-over-limit');
    if (receiptOutput) receiptOutput.value = serialized;
    used = true;
    setStatus('One synthetic fixture was saved in plugin temporary storage. Record the exact identity, then unload this panel before inspection.');
  } catch (_error) {
    if (saveAttempted && receiptOutput && !saveCompleted) {
      const unknownOutcomeReceipt = {
        kind: 'synthetic-fixture-save-outcome-unknown',
        reason: 'save-call-threw',
        provenance: 'native-host-reported-untrusted',
        documentId: nativeId(document),
        saved: !!(document && document.saved === true),
        modified: !!(document && document.modified === true),
        inspectionPermitted: false,
        instructions: 'Save outcome is unknown. Do not inspect or retry; reconcile the host state before further action.',
      };
      const serializedUnknownOutcome = JSON.stringify(unknownOutcomeReceipt, null, 2);
      if (serializedUnknownOutcome.length <= MAX_RECEIPT_CHARS) receiptOutput.value = serializedUnknownOutcome;
    } else if (saveCompleted && receiptOutput && temporaryPath && expectedPath && isWithinFolder(expectedPath, temporaryPath)) {
      const observedPath = pathOf(document && document.fullName);
      const failureReceipt = {
        kind: 'synthetic-fixture-setup-failed',
        reason: 'post-save-validation-failed',
        provenance: 'native-host-reported-untrusted',
        expectedPath,
        observedPath: isWithinFolder(observedPath, temporaryPath) ? observedPath : null,
        documentId: nativeId(document),
        saved: !!(document && document.saved === true),
        modified: !!(document && document.modified === true),
        inspectionPermitted: false,
        instructions: 'Do not inspect. Reconcile or remove only the synthetic file after verifying its plugin temporary path.',
      };
      const serializedFailure = JSON.stringify(failureReceipt, null, 2);
      if (serializedFailure.length <= MAX_RECEIPT_CHARS) receiptOutput.value = serializedFailure;
    }
    if (document && typeof document.close === 'function') {
      try { document.close(SaveOptions.NO); } catch (_closeError) { /* retain the fail-closed status */ }
    }
    setStatus(!saveAttempted
      ? 'Fixture setup refused or failed. Do not retry this panel instance; inspect only a confirmed synthetic disposable document.'
      : !saveCompleted
        ? 'Save outcome is unknown. Do not inspect or retry; reconcile the host state before further action.'
        : 'Fixture setup failed after save. Do not inspect or retry; use the bounded failure receipt for manual reconciliation.');
  } finally {
    running = false;
  }
}

entrypoints.setup({ panels: { syntheticFixtureCreatorPanel: { create(rootNode) {
  root = rootNode;
  const button = root.getElementById('create');
  if (button) button.addEventListener('click', createOnce);
} } } });
