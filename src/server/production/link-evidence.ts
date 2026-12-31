type Identity = { sha256: string; mtimeMs: number };
type Observation = {
  status: 'NORMAL' | 'LINK_OUT_OF_DATE' | 'LINK_MISSING' | 'UNKNOWN';
  inside: boolean | null;
  name: string;
};

// Candidates must come from the authorized package, never from a path reported by Adobe.
export function diagnoseLink(expected: Identity, files: readonly (Identity & {name:string})[], native?: Observation) {
  const matches = files.filter(file => file.sha256 === expected.sha256);
  const findings: string[] = [];
  if (!matches.length) findings.push(files.length ? 'changed' : 'missing');
  else if (matches.length > 1) findings.push('ambiguous');
  else {
    if (matches[0].mtimeMs !== expected.mtimeMs) findings.push('date');
    if (native && native.name !== matches[0].name) findings.push('wrong-target');
  }
  if (!native) return [...findings, 'unmeasured'];
  if (native.inside === false) findings.push('outside');
  if (native.inside === null || native.status === 'UNKNOWN') findings.push('unresolved');
  if (native.status === 'LINK_OUT_OF_DATE') findings.push('stale');
  if (native.status === 'LINK_MISSING') findings.push('offline');
  return findings;
}
