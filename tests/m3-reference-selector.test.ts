import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReferenceFolderAssessmentResultSchema } from '../packages/contracts/src/r14/reference-assessment.ts';
import { assessReferenceCandidates } from '../packages/design-dna/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { assessReferenceFolder } from '../src/server/production/reference-intake.ts';

const sha = (val: string) => createHash('sha256').update(val).digest('hex');

test('M3 Reference Selector: generalizes across independent magazines (academic journal & lifestyle magazine)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-m3-selector-'));
  try {
    // 1. Academic Journal folder with real synthetic .idml, cover, backup duplicate, companion proof PDF, and ad folder
    const acadDir = path.join(tmpDir, 'AcademicJournal_Vol14');
    await fs.mkdir(path.join(acadDir, 'ads'), { recursive: true });
    await fs.mkdir(path.join(acadDir, 'backup'), { recursive: true });

    const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
    await fs.writeFile(path.join(acadDir, 'AcademicJournal_14.idml'), idmlBytes);
    // Exact byte-duplicate backup under backup/ with a newer mtime!
    await fs.writeFile(path.join(acadDir, 'backup', 'AcademicJournal_14_backup.idml'), idmlBytes);
    // Cover and ad PDF
    await fs.writeFile(path.join(acadDir, 'AcademicJournal_14_Cover.indd'), Buffer.alloc(1024 * 120, 1));
    await fs.writeFile(path.join(acadDir, 'ads', 'sponsor.pdf'), Buffer.from('%PDF-1.4\n'));
    await fs.writeFile(path.join(acadDir, 'AcademicJournal_14_proof.pdf'), Buffer.from('%PDF-1.4\n'));

    const acadResult = await assessReferenceFolder(acadDir, {
      issueIdentifier: '14',
      inspectCandidateHook: async ({ relativePath, format }) => {
        if (format === 'pdf' && relativePath.endsWith('proof.pdf')) {
          return { pageCount: 2 };
        }
        if (relativePath.endsWith('Cover.indd')) {
          return { pageCount: 2, styles: { paragraphStyleCount: 3, characterStyleCount: 1, objectStyleCount: 1 } };
        }
        return undefined;
      },
    });

    ReferenceFolderAssessmentResultSchema.parse(acadResult.assessment);
    assert.equal(acadResult.selectedBy, 'auto-confident');
    const selected = acadResult.assessment.candidates.find((c) => c.selectedAsCanonical);
    assert.ok(selected);
    assert.equal(selected.relativePath, 'AcademicJournal_14.idml');
    assert.equal(selected.classification, 'interior');

    const backupDup = acadResult.assessment.candidates.find((c) => c.relativePath.includes('backup'));
    assert.ok(backupDup);
    assert.equal(backupDup.classification, 'backup');
    assert.ok(backupDup.duplicateLinks.some((d) => d.relationship === 'exact-sha256'));

    const cover = acadResult.assessment.candidates.find((c) => c.relativePath.includes('Cover'));
    assert.ok(cover);
    assert.equal(cover.classification, 'cover');

    const adPdf = acadResult.assessment.candidates.find((c) => c.relativePath.includes('sponsor.pdf'));
    assert.ok(adPdf);
    assert.equal(adPdf.classification, 'unknown');
    assert.equal(acadResult.assessment.preservedAlternatives.length, acadResult.assessment.candidates.length - 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('M3 Reference Selector: timestamp is weak signal only; incomplete newer draft loses to complete older interior', () => {
  const result = assessReferenceCandidates(
    [
      {
        candidateId: 'cand-draft',
        relativePath: 'Lifestyle_22_draft.indd',
        format: 'indd',
        sha256: sha('draft-22'),
        fileSizeBytes: 8_000_000,
        modifiedAt: '2026-10-20T12:00:00.000Z',
        pageCount: 12,
        linkedAssets: { totalLinks: 20, missingLinks: 12, outOfDateLinks: 2, supportedExtensions: ['jpg'] },
        styles: { paragraphStyleCount: 6, characterStyleCount: 2, objectStyleCount: 1 },
      },
      {
        candidateId: 'cand-master',
        relativePath: 'Lifestyle_22.indd',
        format: 'indd',
        sha256: sha('master-22'),
        fileSizeBytes: 42_000_000,
        modifiedAt: '2026-10-18T12:00:00.000Z',
        pageCount: 84,
        linkedAssets: { totalLinks: 95, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['jpg', 'png', 'psd'] },
        styles: { paragraphStyleCount: 24, characterStyleCount: 8, objectStyleCount: 6 },
      },
      {
        candidateId: 'cand-proof',
        relativePath: 'Lifestyle_22_PressProof.pdf',
        format: 'pdf',
        sha256: sha('proof-22'),
        fileSizeBytes: 18_000_000,
        pageCount: 84,
      },
    ],
    {
      issueIdentifier: '22',
      neighbors: [
        { issueLabel: '20', canonicalFileSizeBytes: 41_500_000, pageCount: 84, paragraphStyleCount: 24 },
        { issueLabel: '21', canonicalFileSizeBytes: 43_000_000, pageCount: 84, paragraphStyleCount: 24 },
      ],
    },
  );

  assert.equal(result.selectedBy, 'auto-confident');
  assert.equal(result.assessment.selectedCandidateId, 'cand-master');
  assert.equal(result.assessment.requiresHumanTiebreak, false);
  const master = result.assessment.candidates.find((c) => c.candidateId === 'cand-master')!;
  assert.ok(master.duplicateLinks.some((d) => d.relationship === 'companion-proof'));
});

test('M3 Reference Selector: escalates requiresHumanTiebreak ONLY on genuinely unresolved ambiguity', () => {
  const ambiguous = assessReferenceCandidates(
    [
      {
        candidateId: 'edition-a',
        relativePath: 'Journal_09_EditionA.indd',
        format: 'indd',
        sha256: sha('edition-a'),
        fileSizeBytes: 40_000_000,
        modifiedAt: '2026-10-10T10:00:00.000Z',
        pageCount: 64,
        linkedAssets: { totalLinks: 40, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['jpg'] },
        styles: { paragraphStyleCount: 18, characterStyleCount: 5, objectStyleCount: 3 },
      },
      {
        candidateId: 'edition-b',
        relativePath: 'Journal_09_EditionB.indd',
        format: 'indd',
        sha256: sha('edition-b'),
        fileSizeBytes: 40_200_000,
        modifiedAt: '2026-10-10T10:05:00.000Z',
        pageCount: 72,
        linkedAssets: { totalLinks: 40, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['jpg'] },
        styles: { paragraphStyleCount: 18, characterStyleCount: 5, objectStyleCount: 3 },
      },
    ],
    { issueIdentifier: '09' },
  );

  assert.equal(ambiguous.selectedBy, 'human-tiebreak-required');
  assert.equal(ambiguous.assessment.requiresHumanTiebreak, true);
  assert.equal(ambiguous.assessment.selectedCandidateId, null);
  assert.ok(ambiguous.assessment.tiebreakReason);
  assert.equal(ambiguous.assessment.preservedAlternatives.length, 2);
});

test('M3 Reference Selector: earlier-sorting backup duplicate does not shadow canonical interior of same SHA-256', () => {
  const sharedSha = sha('canonical-issue-88');
  const sharedProps = {
    format: 'indd' as const,
    sha256: sharedSha,
    fileSizeBytes: 56_000_000,
    modifiedAt: '2026-10-20T12:00:00.000Z',
    pageCount: 96,
    linkedAssets: { totalLinks: 80, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['jpg', 'png'] },
    styles: { paragraphStyleCount: 22, characterStyleCount: 6, objectStyleCount: 4 },
  };

  // Case 1: 00_backup/Issue88.indd sorts alphabetically before Issue88.indd
  const rootVsBackup = assessReferenceCandidates(
    [
      { ...sharedProps, candidateId: 'backup-early', relativePath: '00_backup/Issue88.indd' },
      { ...sharedProps, candidateId: 'canonical-root', relativePath: 'Issue88.indd' },
    ],
    { issueIdentifier: '88' },
  );
  assert.equal(rootVsBackup.selectedBy, 'auto-confident');
  assert.equal(rootVsBackup.assessment.selectedCandidateId, 'canonical-root');
  assert.equal(rootVsBackup.assessment.requiresHumanTiebreak, false);
  const earlyBackup = rootVsBackup.assessment.candidates.find((c) => c.candidateId === 'backup-early')!;
  assert.equal(earlyBackup.classification, 'backup');
  assert.ok(earlyBackup.duplicateLinks.some((d) => d.relatedCandidateId === 'canonical-root' && d.relationship === 'exact-sha256'));

  // Case 2: backup/interior_14.indd sorts alphabetically before interior/interior_14.indd (equal depth)
  const subBackupVsSubInterior = assessReferenceCandidates(
    [
      { ...sharedProps, candidateId: 'sub-backup', relativePath: 'backup/interior_14.indd' },
      { ...sharedProps, candidateId: 'sub-interior', relativePath: 'interior/interior_14.indd' },
    ],
    { issueIdentifier: '14' },
  );
  assert.equal(subBackupVsSubInterior.selectedBy, 'auto-confident');
  assert.equal(subBackupVsSubInterior.assessment.selectedCandidateId, 'sub-interior');
  assert.equal(subBackupVsSubInterior.assessment.requiresHumanTiebreak, false);
  assert.equal(
    subBackupVsSubInterior.assessment.candidates.find((c) => c.candidateId === 'sub-backup')!.classification,
    'backup',
  );
});
