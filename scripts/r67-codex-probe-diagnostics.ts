// The R67 probe retains the strict, bounded R66 public receipt and private journal.
export * from './r66-codex-probe-diagnostics.ts';
import { createProbeJournal as createPrivateJournal, type ProbeJournal } from './r66-codex-probe-diagnostics.ts';

const issuedJournals = new WeakSet<ProbeJournal>();

/** Only journals created by this module may authorize a process gate. */
export function createProbeJournal(root: string, runId: string): ProbeJournal {
  const journal = Object.freeze(createPrivateJournal(root, runId));
  issuedJournals.add(journal);
  return journal;
}

export function consumeProbeJournal(journal: ProbeJournal, root: string, runId: string): void {
  if (!journal || !issuedJournals.delete(journal) || journal.root !== root || journal.runId !== runId) {
    throw new Error('R67_INVALID_PROBE_JOURNAL');
  }
}
