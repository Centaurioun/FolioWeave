'use strict';

const { app } = require('indesign');
const { entrypoints, host, versions } = require('uxp');

const MAX_INPUT_CHARS = 16384;
const MAX_OUTPUT_CHARS = 256 * 1024;
const MAX_ITEMS = 5000;
const MAX_TOTAL_ITEMS = 8000;
const MAX_TEXT = 256;
const MAX_PATH_CHARS = 2048;
let root = null;
let inspected = false;

function text(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.slice(0, MAX_TEXT);
}

function nativePath(value) {
  const path = typeof value === 'string' ? value : value && typeof value === 'object' ? (value.nativePath || value.fsName) : null;
  return typeof path === 'string' && path.length > 0 && path.length <= MAX_PATH_CHARS ? path : null;
}

function resolveDocumentFilePath(doc, fullName) {
  const raw = nativePath(doc && doc.filePath);
  if (!raw) return null;
  if (fullName && raw === fullName) return raw;
  const docName = doc && typeof doc.name === 'string' && doc.name.length > 0 ? doc.name : null;
  if (docName) {
    const candidate = raw.replace(/\/+$/, '') + '/' + docName;
    return candidate.length <= MAX_PATH_CHARS ? candidate : null;
  }
  return raw;
}

function numericId(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

function collection(value, label, budget) {
  if (!value || !Number.isSafeInteger(value.length) || value.length < 0 || value.length > MAX_ITEMS || typeof value.item !== 'function') {
    throw new Error(label + '-collection-unavailable-or-over-limit');
  }
  const rows = [];
  for (let i = 0; i < value.length; i += 1) {
    budget.totalItems += 1;
    if (budget.totalItems > MAX_TOTAL_ITEMS) throw new Error('aggregate-inspection-work-over-limit');
    rows.push(value.item(i));
  }
  return rows;
}

function bounds(value) {
  if (!Array.isArray(value) || value.length !== 4 || value.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return null;
  return value.map((v) => Math.round(v * 1000) / 1000);
}

function refId(value) {
  if (!value || typeof value !== 'object') return null;
  return numericId(value.id);
}

function requireTarget(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_INPUT_CHARS) throw new Error('target-input-empty-or-over-limit');
  let target;
  try { target = JSON.parse(raw); } catch (_error) { throw new Error('target-json-invalid'); }
  const keys = ['projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId', 'derivativeSha256', 'issuePlanId', 'issuePlanVersion', 'requestId', 'expectedPath', 'expectedNativeDocumentId'];
  if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(target, key))) throw new Error('target-fields-invalid');
  for (const key of keys) {
    if (key === 'issuePlanVersion') continue;
    const maxLength = key === 'expectedPath' ? MAX_PATH_CHARS : MAX_TEXT;
    if (typeof target[key] !== 'string' || target[key].length === 0 || target[key].length > maxLength) throw new Error('target-field-invalid-' + key);
  }
  if (!/^[a-f0-9]{64}$/.test(target.sourceSha256) || !/^[a-f0-9]{64}$/.test(target.derivativeSha256) || !Number.isSafeInteger(target.issuePlanVersion) || target.issuePlanVersion < 0) throw new Error('target-fingerprint-or-version-invalid');
  return target;
}

function inspect(target) {
  const docs = app && app.documents;
  if (!docs || docs.length !== 1) throw new Error('document-count-must-equal-one');
  const doc = docs.item(0);
  const id = numericId(doc && doc.id);
  const fullName = nativePath(doc && doc.fullName);
  const filePath = resolveDocumentFilePath(doc, fullName);
  if (id === null || id !== target.expectedNativeDocumentId || fullName !== target.expectedPath || filePath !== target.expectedPath || doc.saved !== true || doc.modified !== false) throw new Error('exact-saved-unmodified-document-identity-required');

  const budget = { totalItems: 0 };
  const spreads = collection(doc.spreads, 'spread', budget);
  const pages = collection(doc.pages, 'page', budget);
  const frames = collection(doc.textFrames, 'text-frame', budget);
  const stories = collection(doc.stories, 'story', budget);
  const paragraphStyles = collection(doc.paragraphStyles, 'paragraph-style', budget);
  const characterStyles = collection(doc.characterStyles, 'character-style', budget);
  const objectStyles = collection(doc.objectStyles, 'object-style', budget);
  const frameByStory = new Map();
  const frameRecords = frames.map((frame) => {
    const frameId = numericId(frame.id);
    const storyId = refId(frame.parentStory);
    if (frameId === null) throw new Error('text-frame-id-unavailable');
    if (storyId !== null) frameByStory.set(storyId, (frameByStory.get(storyId) || []).concat(frameId));
    return {
      id: frameId,
      name: null,
      storyId,
      bounds: bounds(frame.geometricBounds),
      visible: typeof frame.visible === 'boolean' ? frame.visible : null,
      previousFrameId: refId(frame.previousTextFrame),
      nextFrameId: refId(frame.nextTextFrame),
      overset: typeof frame.overflows === 'boolean' ? frame.overflows : null,
      overridden: typeof frame.overridden === 'boolean' ? frame.overridden : null,
      objectStyleId: refId(frame.appliedObjectStyle),
    };
  });
  const storyRecords = stories.map((story) => {
    const storyId = numericId(story.id);
    if (storyId === null) throw new Error('story-id-unavailable');
    const frameIds = frameByStory.get(storyId) || [];
    return {
      id: storyId,
      index: Number.isSafeInteger(story.index) ? story.index : null,
      context: frameIds.length ? 'document-active' : 'orphan-or-unplaced',
      frameIds,
      overset: typeof story.overflows === 'boolean' ? story.overflows : null,
      paragraphStyleIds: Array.from(new Set(collection(story.paragraphs, 'paragraph', budget).map((p) => refId(p.appliedParagraphStyle)).filter(Boolean))).sort(),
      characterStyleIds: Array.from(new Set(collection(story.textStyleRanges, 'text-style-range', budget).map((r) => refId(r.appliedCharacterStyle)).filter(Boolean))).sort(),
    };
  });
  const pageRecords = pages.map((page) => ({
    id: numericId(page.id),
    index: Number.isSafeInteger(page.index) ? page.index : null,
    name: null,
    bounds: bounds(page.bounds || page.geometricBounds),
    appliedMasterId: refId(page.appliedMaster),
  }));
  const spreadRecords = spreads.map((spread) => ({
    id: numericId(spread.id),
    index: Number.isSafeInteger(spread.index) ? spread.index : null,
    pageIds: collection(spread.pages, 'spread-page', budget).map((page) => numericId(page.id)).filter(Boolean),
  }));
  const styleRecords = [
    ...paragraphStyles.map((style) => ({ id: numericId(style.id), kind: 'paragraph', name: null })),
    ...characterStyles.map((style) => ({ id: numericId(style.id), kind: 'character', name: null })),
    ...objectStyles.map((style) => ({ id: numericId(style.id), kind: 'object', name: null })),
  ];
  const linkRecords = collection(doc.links, 'link', budget).map((link) => ({
    id: numericId(link.id),
    state: text(link.status) || 'unknown',
    resourceKind: 'other',
  }));
  return {
    schemaVersion: '1.0.0',
    classification: 'native-host-reported-untrusted',
    capturedAt: new Date().toISOString(),
    host: { name: text(host && host.name), version: text(host && host.version), uxpVersion: text(versions && versions.uxp) },
    target,
    document: { id, fullName, filePath, saved: doc.saved, modified: doc.modified, pageCount: pages.length, spreadCount: spreads.length, storyCount: stories.length },
    spreads: spreadRecords,
    pages: pageRecords,
    textFrames: frameRecords,
    stories: storyRecords,
    styles: styleRecords,
    links: linkRecords,
    limitations: ['host and plugin identity are untrusted claims', 'target hashes are caller-supplied and are not hashed inside UXP', 'story text, filesystem bytes and link paths are omitted', 'master-item override relationships are not measured'],
  };
}

function setStatus(message) {
  const status = root && root.getElementById('status');
  if (status) status.textContent = message;
}

function inspectOnce() {
  if (inspected) return;
  const input = root && root.getElementById('target');
  const output = root && root.getElementById('report');
  try {
    const target = requireTarget(input && input.value);
    const report = inspect(target);
    const serialized = JSON.stringify(report, null, 2);
    if (serialized.length > MAX_OUTPUT_CHARS) throw new Error('metadata-report-exceeds-size-limit');
    inspected = true;
    if (output) output.value = serialized;
    setStatus('One read-only report created. Its host claims require external identity and schema validation. Do not retry this panel instance.');
  } catch (_error) {
    setStatus('Inspection refused; no metadata report was produced. Check the target binding and exact open document state.');
  }
}

entrypoints.setup({ panels: { a4InspectionPanel: { create(rootNode) {
  root = rootNode;
  const button = root.getElementById('inspect');
  if (button) button.addEventListener('click', inspectOnce);
} } } });
