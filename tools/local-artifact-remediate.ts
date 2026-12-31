import { cleanupOfflineEligibleDerivatives } from '../src/server/local-artifact-remediate.ts';
import { quarantineOrphanArtifacts } from '../src/server/r03/artifact-quarantine.ts';

const USAGE =
  'Usage: tsx tools/local-artifact-remediate.ts quarantine-orphans <absolute-data-root> <new-quarantine-dir> | cleanup-derivatives <data-root>';

async function main(): Promise<void> {
  const [operation, dataRoot, destination, ...extra] = process.argv.slice(2);
  if (operation === 'quarantine-orphans') {
    if (!dataRoot || !destination || extra.length > 0) {
      throw new Error(USAGE);
    }
    const result = await quarantineOrphanArtifacts(dataRoot, destination);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (operation === 'cleanup-derivatives') {
    if (!dataRoot || destination !== undefined || extra.length > 0) {
      throw new Error(USAGE);
    }
    const result = await cleanupOfflineEligibleDerivatives(dataRoot);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  throw new Error(USAGE);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local artifact remediation failed'}\n`);
  process.exitCode = 1;
});
