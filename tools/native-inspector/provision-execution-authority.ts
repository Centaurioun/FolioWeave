/**
 * Offline provisioning only. Run explicitly with Node and tsx:
 * node --import tsx tools/native-inspector/provision-execution-authority.ts --data-root /absolute/private/empty-directory --confirm-initialize-execution-authority
 *
 * The directory must already exist, be canonical, owned by the operator and
 * private (0700 or stricter). It must be empty. Stop all consumers before
 * provisioning and configure them separately after verifying the new store.
 * This does not migrate, replace, activate, or dispatch anything. A failed
 * initialization may leave database files behind. Inspect them manually before
 * any retry. A crash may leave the provisioning lock behind as well.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';

const confirmation = '--confirm-initialize-execution-authority';
const lockName = '.execution-authority-provisioning.lock';

export function provisionExecutionAuthority(args: string[]): void {
  if (args.length !== 3 || args[0] !== '--data-root' || args[2] !== confirmation) {
    throw new Error('Usage: --data-root <absolute canonical private empty directory> ' + confirmation);
  }
  const root = args[1];
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root) {
    throw new Error('Provisioning requires an existing absolute canonical directory');
  }
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('Provisioning requires a private directory owned by the operator');
  }
  if (readdirSync(root).length !== 0) throw new Error('Provisioning requires an empty directory');

  // Serialize cooperating provisioners. The store itself exclusively creates
  // the database. Other processes must remain stopped during provisioning.
  const lockPath = join(root, lockName);
  const fd = openSync(lockPath, 'wx', 0o600);
  try {
    if (readdirSync(root).some(name => name !== lockName)) {
      throw new Error('Provisioning directory changed');
    }
    const store = openExecutionAuthority({ dataRoot: root, initialize: true });
    store.close();
    mkdirSync(join(root, 'recovery-receipts'), { mode: 0o700 });
    const directory = openSync(root, 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    closeSync(fd);
    unlinkSync(lockPath);
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  try {
    provisionExecutionAuthority(process.argv.slice(2));
    process.stdout.write('Execution authority initialized. No consumers were activated.\n');
  } catch (error) {
    process.stderr.write(String(error instanceof Error ? error.message : error) + '\n');
    process.exitCode = 1;
  }
}
