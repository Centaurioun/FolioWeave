import { quarantineOrphanArtifacts } from '../src/server/r03/artifact-quarantine.ts';

async function main(): Promise<void> {
  const [operation, dataRoot, quarantineDestination, ...extra] = process.argv.slice(2);
  if (operation !== 'quarantine-orphans' || !dataRoot || !quarantineDestination || extra.length > 0) {
    throw new Error('Usage: tsx tools/local-artifact-remediate.ts quarantine-orphans <absolute-data-root> <new-quarantine-dir>');
  }
  const result = await quarantineOrphanArtifacts(dataRoot, quarantineDestination);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Artifact remediation failed'}\n`);
  process.exitCode = 1;
});
