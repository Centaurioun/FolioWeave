import JSZip from 'jszip';
import {
  inspectIdmlArchiveSession,
  type ValidatedArchiveSession,
} from '../../index.ts';
import type {
  ComposeIdmlStoriesRequest,
  ComposeIdmlStoriesResult,
  ComposeIdmlStoriesWithSessionsResult,
} from './types.ts';

// ZIP timestamps have a two-second DOS resolution. Pin every entry to a stable,
// ZIP-valid epoch so retries of the same approved composition produce identical
// package bytes even when they run in a later process.
const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

export async function emitDeterministicIdmlArchive(
  sourceEntries: ValidatedArchiveSession['entries'],
  targetXml: ReadonlyMap<string, Buffer>,
): Promise<Buffer> {
  const zip = new JSZip();
  const ordered = [...sourceEntries.entries()].sort(([a], [b]) =>
    a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b),
  );
  if (ordered[0]?.[0] !== 'mimetype') {
    throw new Error('IDML mimetype entry is missing.');
  }
  for (const [path, entry] of ordered) {
    zip.file(path, targetXml.get(path) ?? entry.buffer, {
      compression: path === 'mimetype' ? 'STORE' : 'DEFLATE',
      date: deterministicZipDate,
      // Directory entries are optional in ZIP/IDML. The hardened source loader
      // exposes file entries only; do not let JSZip synthesize timestamped folders.
      createFolders: false,
    });
  }
  return zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

export function verifyComposedArchiveSession(
  request: ComposeIdmlStoriesRequest,
  sourceSession: ValidatedArchiveSession,
  outputSession: ValidatedArchiveSession,
  targetXml: ReadonlyMap<string, Buffer>,
): void {
  for (const item of request.replacements) {
    const before = sourceSession.storiesById.get(item.storyId)![0]!;
    const after = outputSession.storiesById.get(item.storyId) ?? [];
    if (
      after.length !== 1 ||
      !after[0]!.isActive ||
      after[0]!.storyContext !== 'document-active' ||
      after[0]!.editSafety !== 'safe-editable'
    ) {
      throw new Error(`Output Story failed independent structural reinspection: ${item.storyId}`);
    }
    if (
      JSON.stringify(after[0]!.referencedByFrameIds) !== JSON.stringify(before.referencedByFrameIds)
    ) {
      throw new Error(`Output Story frame identities changed: ${item.storyId}`);
    }
    const zipPath = after[0]!.filePath;
    if (!targetXml.has(zipPath)) {
      throw new Error(`Output Story path identity changed: ${item.storyId}`);
    }
  }

  for (const [path, entry] of sourceSession.entries) {
    const result = outputSession.entries.get(path);
    if (!result) {
      throw new Error(`Output package entry was removed: ${path}`);
    }
    if (targetXml.has(path)) {
      if (!result.buffer.equals(targetXml.get(path)!)) {
        throw new Error(`Output Story failed byte-level replacement verification: ${path}`);
      }
    } else if (!result.buffer.equals(entry.buffer)) {
      throw new Error(`Untouched IDML package entry changed: ${path}`);
    }
  }

  for (const path of outputSession.entries.keys()) {
    if (!sourceSession.entries.has(path)) {
      throw new Error(`Output package entry was added: ${path}`);
    }
  }
}

export async function emitAndVerifyComposedIdmlArchive(
  request: ComposeIdmlStoriesRequest,
  sourceSession: ValidatedArchiveSession,
  targetXml: ReadonlyMap<string, Buffer>,
  changedStoryIds: string[],
): Promise<ComposeIdmlStoriesWithSessionsResult> {
  const output = await emitDeterministicIdmlArchive(sourceSession.entries, targetXml);
  const outputSession = await inspectIdmlArchiveSession(output, {
    fileId: 'batch-output',
    fileName: 'composed.idml',
  });
  verifyComposedArchiveSession(request, sourceSession, outputSession, targetXml);

  const result: ComposeIdmlStoriesResult = {
    buffer: output,
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
    changedStoryIds: [...changedStoryIds],
    warnings: ['Structural validation only; native InDesign layout and overset were not measured.'],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
  return { result, sourceSession, outputSession };
}
