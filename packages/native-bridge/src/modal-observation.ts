/** Only the documented InDesign DOM Boolean can establish this observation. */
export type ModalObservation =
  | { readonly state: 'clear' | 'modal-present'; readonly source: 'indesign-dom-modal-state' }
  | { readonly state: 'unknown'; readonly reason: string };

export const MODAL_OBSERVATION_MAX_AGE_MS = 10_000;
const MAX_CLOCK_SKEW_MS = 1_000;

export function validateModalObservation(response: unknown, now = Date.now()): ModalObservation {
  const unknown = (reason: string): ModalObservation => ({ state: 'unknown', reason });
  if (!response || typeof response !== 'object') return unknown('missing-response');
  const r = response as Record<string, unknown>;
  if (r.ok !== true || r.operation !== 'preflight-host' || typeof r.capturedAt !== 'string') return unknown('invalid-response');
  const captured = Date.parse(r.capturedAt);
  if (!Number.isFinite(captured) || now - captured > MODAL_OBSERVATION_MAX_AGE_MS || captured - now > MAX_CLOCK_SKEW_MS) return unknown('stale-observation');
  if (!r.host || typeof r.host !== 'object') return unknown('missing-host');
  const host = r.host as Record<string, unknown>;
  if (typeof host.name !== 'string' || !/^Adobe InDesign(?:\b|$)/i.test(host.name) ||
      typeof host.version !== 'string' || !/^\d+\.\d+(?:\.\d+){0,2}$/.test(host.version) ||
      !Number.isSafeInteger(host.documentCount) || (host.documentCount as number) < 0) return unknown('invalid-host');
  const observation = host.modalObservation as Record<string, unknown> | null | undefined;
  if (!observation || typeof observation !== 'object' || observation.source !== 'indesign-dom-modal-state') return unknown('missing-source');
  if (host.modalState === false && observation.state === 'clear') return { state: 'clear', source: 'indesign-dom-modal-state' };
  if (host.modalState === true && observation.state === 'modal-present') return { state: 'modal-present', source: 'indesign-dom-modal-state' };
  return unknown('invalid-or-contradictory-observation');
}
