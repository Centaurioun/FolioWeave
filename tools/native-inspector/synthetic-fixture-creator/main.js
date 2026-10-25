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

function setStatus(message) {
  const status = root && root.getElementById('status');
  if (status) status.textContent = message;
}

async function createOnce() {
  if (used || running) return;
  running = true;
  const receiptOutput = root && root.getElementById('receipt');
  let document = null;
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
    const expectedPath = pathOf(file);
    const temporaryPath = pathOf(temporaryFolder);
    if (!expectedPath || !temporaryPath || expectedPath.indexOf(temporaryPath + '/') !== 0) {
      throw new Error('temporary-file-location-could-not-be-confirmed');
    }

    document.save(file);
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
    if (document && typeof document.close === 'function') {
      try { document.close(SaveOptions.NO); } catch (_closeError) { /* retain the fail-closed status */ }
    }
    setStatus('Fixture setup refused or failed. Do not retry this panel instance; inspect only a confirmed synthetic disposable document.');
  } finally {
    running = false;
  }
}

entrypoints.setup({ panels: { syntheticFixtureCreatorPanel: { create(rootNode) {
  root = rootNode;
  const button = root.getElementById('create');
  if (button) button.addEventListener('click', createOnce);
} } } });
