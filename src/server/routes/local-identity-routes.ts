import type express from 'express';
import {
  getCookie,
  hasSameOriginLoopbackRequest,
  type ServerRuntimeContext,
} from '../services/server-context.ts';

export function registerLocalIdentityRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const { localPairing, options, discoveryHost, discoveryEndpointOrigin } = ctx;

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  app.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('host') !== discoveryHost || req.get('sec-fetch-site') !== 'same-origin' ||
        (req.get('origin') !== undefined && req.get('origin') !== discoveryEndpointOrigin)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({ pairingConfigured: localPairing.enabled, paired: Boolean(identity), expiresAt: identity?.expiresAt ?? null });
  });

  app.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hasSameOriginLoopbackRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (!localPairing.enabled) {
      return res.status(503).json({ error: 'LOCAL_PAIRING_NOT_CONFIGURED', nativeMutationEnabled: false });
    }
    const candidateSecret = req.body?.pairingSecret;
    if (typeof candidateSecret !== 'string') {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    }
    const paired = localPairing.pair(candidateSecret);
    if (!paired) return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    const maxAge = Math.max(1, Math.floor((Date.parse(paired.identity.expiresAt) - (options.now ?? Date.now)()) / 1000));
    res.setHeader(
      'Set-Cookie',
      `folio_local_session=${encodeURIComponent(paired.sessionToken)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`,
    );
    return res.json({ paired: true, actorId: paired.identity.actorId, expiresAt: paired.identity.expiresAt });
  });

  app.post('/api/local-identity/unpair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hasSameOriginLoopbackRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const sessionToken = getCookie(req, 'folio_local_session');
    if (sessionToken) localPairing.revokeSession(sessionToken);
    res.setHeader('Set-Cookie', 'folio_local_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
    return res.json({ paired: false });
  });
}
