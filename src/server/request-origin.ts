import { isLoopbackHostAndOrigin } from './strict-json-object.ts';

export interface MutationRequestOrigin {
  method: string;
  host?: string | null;
  origin?: string | null;
  fetchSite?: string | null;
}

/** Browser mutations must be same-origin on loopback; origin-less local CLI clients are allowed. */
export function isSafeLocalMutationRequest(request: MutationRequestOrigin): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())) return true;
  const fetchSite = request.fetchSite?.toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  if (request.origin) return isLoopbackHostAndOrigin(request.host ?? undefined, request.origin);
  return true;
}
