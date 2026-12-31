import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import { fingerprint } from './agent-proposal-store.ts';

function resourceName(uri: string | null) {
  if (!uri || uri.length > 4096 || /^(data|javascript|blob):/i.test(uri.trim())) return null;
  try {
    const path = uri.split(/[?#]/, 1)[0].replaceAll('\\', '/');
    const name = decodeURIComponent(path.split('/').at(-1) ?? '');
    return !name || name === '.' || name === '..' || /[\/\\:\u0000-\u001f\u007f]/u.test(name) ? null : name;
  } catch { return null; }
}

export function layoutDependencies(report: IdmlInspectionReport, files: UploadedFileRecord[]) {
  const key = (name: string) => name.normalize('NFC').toLowerCase();
  const names = new Map<string, Set<string>>();
  const images = files.filter(f => !f.isSampleData && f.kind === 'image' && f.status === 'parsed');
  for (const file of images) {
    for (const name of [file.originalName, file.sanitizedName]) {
      const group = names.get(key(name)) ?? new Set<string>();
      group.add(file.fileId);
      names.set(key(name), group);
    }
  }
  const candidates = new Set<string>();
  const frames = report.imageFrames.map((frame, index) => {
    const name = resourceName(frame.linkedResourceUri);
    const matches = name ? names.get(key(name)) : undefined;
    if (matches) for (const id of matches) candidates.add(id);
    const count = matches?.size ?? 0;
    return {
      reference: fingerprint([report.sha256, 'image-frame', index, frame.frameId]),
      untrustedPage: (frame.pageName || frame.pageId || '?').slice(0, 64),
      spread: frame.spreadType, visible: frame.isVisible, resolution: frame.resolutionConfidence,
      untrustedName: name?.slice(0, 128) ?? null,
      match: !frame.linkedResourceUri ? 'no-link-recorded' : !name ? 'unresolved-name' :
        count === 0 ? 'no-project-name-match' : count === 1 ? 'possible-name-match' : 'ambiguous-name',
      candidateCount: count, candidateFileId: count === 1 ? matches?.values().next().value : undefined,
    };
  });
  const fonts = [...new Set(report.fonts.concat(report.styles.flatMap(s => s.fontFamily ? [s.fontFamily] : [])))]
    .sort().map(name => ({ reference: fingerprint([report.sha256, 'font', name]), untrustedName: name.slice(0, 128) }));
  const unmatched = images.filter(file => !candidates.has(file.fileId)).map(file =>
    ({ fileId: file.fileId, sha256: file.sha256, untrustedName: file.sanitizedName.slice(0, 128) }));
  return {
    summary: {
      imageFrames: frames.length, noRecordedLink: frames.filter(f => f.match === 'no-link-recorded').length,
      ambiguous: frames.filter(f => f.match === 'ambiguous-name').length,
      noProjectMatch: frames.filter(f => f.match === 'no-project-name-match' || f.match === 'unresolved-name').length,
      unmatchedProjectImages: unmatched.length, fontNames: fonts.length,
      linksCheckedOnDisk: false, fontAvailabilityChecked: false, placementVerified: false,
    },
    frames, fonts, unmatched,
  };
}
