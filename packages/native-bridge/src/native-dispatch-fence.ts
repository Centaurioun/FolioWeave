import type { AppleEventDispatchInput } from './appleevent-runner.ts';

/** Recheck at the first document process spawn, after awaited preflights,
 * file preparation and queue waits. Subsequent steps belong to that run. */
export function createFirstDocumentSpawnFence(assertFresh: () => void): (input: AppleEventDispatchInput) => void {
  let attempted = false;
  return (input) => {
    if (input.params.operation !== 'preflight-host' && !attempted) {
      assertFresh();
      attempted = true;
    }
  };
}
