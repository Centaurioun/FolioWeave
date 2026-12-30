import { observeLocalArtifactRoot } from '../src/server/local-artifact-observation.ts';

async function main(): Promise<void> {
  const [root, ...extra] = process.argv.slice(2);
  if (!root || extra.length) {
    throw new Error('Usage: tsx tools/local-artifact-observation.ts <absolute-artifacts-v1-root>');
  }
  const result = await observeLocalArtifactRoot(root);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.state !== 'stable') process.exitCode = 2;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Artifact observation failed'}\n`);
  process.exitCode = 1;
});
