import path from 'node:path';
import { initializeNativeApprovalKey } from '../../src/server/native-approval-key.ts';

const dataRoot = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
if (!dataRoot) {
  process.stderr.write('Usage: bun run native:approval-key:init -- <private-data-root>\n');
  process.exitCode = 2;
} else {
  try {
    const keyPath = await initializeNativeApprovalKey(dataRoot);
    process.stdout.write(`Initialized native approval key file: ${keyPath}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
