import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import { fingerprint } from '../agent-proposal-store.ts';

type Source = { name:string; folders:readonly string[]; id:string };
const key = (name:string) => name.normalize('NFC').toLowerCase();

function basename(uri:string) {
  if (uri.length > 4096 || /^(?!file:)[a-z][a-z0-9+.-]*:/i.test(uri.trim())) return null;
  try {
    const name = decodeURIComponent(uri.split(/[?#]/,1)[0].split('/').at(-1) ?? '');
    return !name || name === '.' || name === '..' || /[\\/:\x00-\x1f\x7f]/.test(name) ? null : key(name);
  } catch { return null; }
}

// The recorded URI is untrusted. Match metadata in the selected inbox only.
// Never resolve a URI on the filesystem or treat a basename as proof of identity.
export function inspectInboxLinks(report:Pick<IdmlInspectionReport,'sha256'|'imageFrames'>,
  layout:Source, inventory:readonly Source[]) {
  const expectedFolder = JSON.stringify([...layout.folders,'Links'].map(key));
  const byName = new Map<string,Source[]>();
  for (const row of inventory) {
    if (!/\.(?:png|jpe?g|pdf|ai|psd|tiff?)$/i.test(row.name)) continue;
    const name = key(row.name);
    const list = byName.get(name) ?? [];
    list.push(row);
    byName.set(name,list);
  }
  const files = new Set<string>();
  const rows = report.imageFrames.flatMap((frame,index)=>{
    if (!frame.linkedResourceUri) return [];
    const name = basename(frame.linkedResourceUri);
    const matches = name ? byName.get(name) ?? [] : [];
    const inside = matches.filter(row => JSON.stringify(row.folders.map(key)) === expectedFolder);
    if (name) files.add(name);
    const state = !name ? 'unresolved-uri' : !matches.length ? 'missing-candidate'
      : matches.length > 1 ? 'ambiguous-name' : !inside.length ? 'outside-links' : 'candidate';
    return [{frameRef:fingerprint([report.sha256,index,frame.frameId]),state,
      candidateCount:matches.length,inLinks:inside.length,
      candidateRef:state === 'candidate' ? inside[0].id : null}];
  });
  return {rows,summary:{
    frames:report.imageFrames.length,recordedLinks:rows.length,distinctNames:files.size,
    unresolved:rows.filter(r=>r.state==='unresolved-uri').length,
    missing:rows.filter(r=>r.state==='missing-candidate').length,
    ambiguous:rows.filter(r=>r.state==='ambiguous-name').length,
    outside:rows.filter(r=>r.state==='outside-links').length,
    scope:'inbox-metadata-only',nativeVerified:false,bytesMatched:false,automaticRelink:false,
  }};
}
