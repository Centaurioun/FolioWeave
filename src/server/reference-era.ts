import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { ReferenceEraDraft } from '../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

export function prepareReferenceEra(repo: ProjectRepository, input: z.infer<typeof ReferenceEraDraft>) {
  const { projectId, label, references, expectedStateVersion } = input;
  const current = repo.getDesignDnaProjection(projectId);
  if (!current || repo.getProject(projectId)?.isSampleData !== false ||
      (current.designDna?.stateVersion ?? 0) !== expectedStateVersion ||
      new Set(references.map(r => r.sourceSha256)).size !== references.length ||
      current.designDna?.chainVerification.valid === false) throw new Error('REFERENCE_SELECTION_CHANGED');
  const titles = references.map(ref => {
    const file = repo.getFile(ref.fileId);
    const report = repo.getIdmlReport(ref.fileId);
    const bytes = repo.getFileBuffer(ref.fileId);
    if (!file || file.projectId !== projectId || file.kind !== 'idml' || file.status !== 'parsed' ||
        file.isSampleData || !report || report.fileId !== ref.fileId || report.status !== 'parsed' ||
        report.isSampleData || !report.counts.pages || file.sha256 !== ref.sourceSha256 ||
        report.sha256 !== ref.sourceSha256 || !bytes || file.sizeBytes !== bytes.length ||
        createHash('sha256').update(bytes).digest('hex') !== ref.sourceSha256) throw new Error('REFERENCE_SOURCE_CHANGED');
    return file.sanitizedName.slice(0, 160);
  });
  const eraId = 'fwref-' + fingerprint([projectId, references.map(r => r.sourceSha256).sort()]).slice(0, 24);
  if (repo.getDesignDnaProjection(projectId, eraId)?.eraFound) throw new Error('REFERENCE_ERA_EXISTS');
  return { eraId, titles, digest: fingerprint([eraId, expectedStateVersion, label, references, titles]) };
}
