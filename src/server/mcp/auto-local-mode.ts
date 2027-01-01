import { localDraftWriterRunning } from '../agent-proposal-store.ts';

export function isExplicitAutoLocalMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const pairingSecret = typeof env.FOLIOWEAVE_LOCAL_PAIRING_SECRET === 'string'
    ? env.FOLIOWEAVE_LOCAL_PAIRING_SECRET.trim()
    : '';
  if (pairingSecret.length > 0) return false;
  const rawMode = typeof env.FOLIOWEAVE_LOCAL_MODE === 'string' ? env.FOLIOWEAVE_LOCAL_MODE.trim().toLowerCase() : '';
  return rawMode === 'auto';
}

// Discovery can supply the default only if the operator did not select a mode.
export async function automaticDraftMode(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (env.FOLIOWEAVE_LOCAL_MODE?.trim() || env.FOLIOWEAVE_LOCAL_PAIRING_SECRET?.trim()) {
    return isExplicitAutoLocalMode(env);
  }
  return localDraftWriterRunning(root);
}
