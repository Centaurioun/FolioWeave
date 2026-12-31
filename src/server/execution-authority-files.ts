import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export function privateDirectory(path: string) {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid()) || realpathSync(path) !== path) throw new Error('EXECUTION_AUTHORITY_UNSAFE_ROOT');
  return s;
}
export function privateDatabase(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || (s.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid())) throw new Error('EXECUTION_AUTHORITY_UNSAFE_DATABASE');
  return s;
}

// This diagnostic must never open SQLite, read a key or provision a store.
// Admission separately verifies the database identity and writer fences.
export function inspectAuthorityStorage(root: string) {
  try {
    privateDirectory(root);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unsafe-or-incomplete';
  }
  try {
    const db = privateDatabase(join(root, 'execution-authority-v1.sqlite'));
    privateDirectory(join(root, 'recovery-receipts'));
    return db.size > 0 ? 'present' : 'unsafe-or-incomplete';
  } catch {
    return 'unsafe-or-incomplete';
  }
}
