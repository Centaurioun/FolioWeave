import { z } from 'zod';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from '../agent-proposal-store.ts';

const issue = z.number().int().positive().max(999999);
export const ReferenceIntake = z.object({
  snapshot: ProposalHash,
  candidates: z.array(z.object({ issue, reference: ProposalHash }).strict()).min(1).max(24),
  reservedIssues: z.array(issue).max(24),
}).strict();

type Candidate = z.infer<typeof ReferenceIntake>['candidates'][number] & {
  kind: string; sha256: string; size: number;
};

// Count independent sources, not files. A reserved or reused hash cannot be
// evidence for a different issue, even when its filename appears canonical.
export function reviewReferenceIntake(input: z.infer<typeof ReferenceIntake>, rows: Candidate[]) {
  const reserved = new Set(input.reservedIssues);
  const hashes = new Map<string, Set<number>>();
  const issues = new Map<number, Set<string>>();
  for (const row of rows) {
    const uses = hashes.get(row.sha256) ?? new Set<number>();
    uses.add(row.issue);
    hashes.set(row.sha256, uses);
    const variants = issues.get(row.issue) ?? new Set<string>();
    variants.add(row.sha256);
    issues.set(row.issue, variants);
  }
  const items = rows.map(row => {
    const uses = hashes.get(row.sha256)!;
    const variants = issues.get(row.issue)!.size;
    const copies = rows.filter(other => other.sha256 === row.sha256);
    const state = [...uses].some(n => reserved.has(n)) ? 'reserved'
      : uses.size > 1 ? 'shared-across-issues'
      : variants > 1 ? 'edition-review'
      : copies.some(c => c.kind !== row.kind) ? 'format-conflict'
      : row.kind === 'indd' ? 'requires-idml-export'
      : row.size > 25 * 1024 * 1024 ? 'import-size-limit' : 'inspect-idml';
    return {...row, copies:copies.length, variants, state};
  });
  return { snapshot:input.snapshot, selectionDigest:fingerprint([input,rows]),
    distinctFiles:hashes.size, distinctIssues:issues.size, items,
    scope:'selected-source-bytes', approved:false, interiorsVerified:false, nativeOpened:false };
}
