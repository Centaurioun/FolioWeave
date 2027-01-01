import {readAndPinRestoreMarker} from './restore-reprovision.ts';
import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {inspectAuthorityStorage} from '../execution-authority-files.ts';
import {openExecutionAuthority} from '../execution-authority-store.ts';
import {APPLICATION_RESTORE_STATE} from './backup-contracts.ts';

// A backup excludes grants. Do not strand pending native work at that boundary.
export async function assertBackupReady(source: string) {
  const marker = await lstat(join(source, APPLICATION_RESTORE_STATE)).catch((error:NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (marker) await readAndPinRestoreMarker(source);
  const dataRoot = join(source,'execution-authority-v1');
  const state = inspectAuthorityStorage(dataRoot);
  if (state === 'absent') return;
  if (marker) throw Error('RESTORE_REPROVISION_REQUIRED');
  if (state !== 'present') throw Error('BACKUP_AUTHORITY_UNAVAILABLE');
  const authority = openExecutionAuthority({ dataRoot, mode: 'immutable-read-only' });
  try {
    if (authority.recoveryState().pending) throw Error('BACKUP_NATIVE_WORK_PENDING');
  } finally {
    authority.close();
  }
}
