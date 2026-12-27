export function normalizeRequestPath(req: { path: string }): string {
  return req.path.toLowerCase();
}

export function isApiPath(pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return normalized === '/api' || normalized.startsWith('/api/');
}

export const READ_ONLY_API_ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  ['GET', /^\/api\/health$/],
  ['GET', /^\/api\/projects$/],
  ['GET', /^\/api\/projects\/[^/]+$/],
  ['GET', /^\/api\/projects\/[^/]+\/design-dna$/],
  ['GET', /^\/api\/projects\/[^/]+\/design-dna\/bundle$/],
  ['GET', /^\/api\/projects\/[^/]+\/articles\/[^/]+\/compiled-manuscript$/],
  ['GET', /^\/api\/files\/[^/]+\/inspection$/],
  ['GET', /^\/api\/files\/[^/]+\/articles$/],
  ['GET', /^\/api\/files\/[^/]+\/download$/],
  ['GET', /^\/api\/artifacts\/[^/]+\/download$/],
  ['GET', /^\/api\/compositions\/[^/]+$/],
  ['GET', /^\/api\/issue-plans\/[^/]+$/],
  ['GET', /^\/api\/issue-plans\/[^/]+\/transitions$/],
  ['GET', /^\/api\/issue-plans\/[^/]+\/export$/],
  ['GET', /^\/api\/render-jobs$/],
  ['GET', /^\/api\/local-identity\/status$/],
  ['GET', /^\/api\/native-discovery\/operator-status$/],
  ['GET', /^\/api\/native-discovery\/sessions$/],
  ['GET', /^\/api\/native-discovery\/sessions\/[^/]+$/],
  ['GET', /^\/api\/native-channel\/sessions\/[^/]+$/],
  ['GET', /^\/api\/ai\/disclosure$/],
];

export function isAllowedReadOnlyApiRequest(method: string, pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return READ_ONLY_API_ROUTES.some(([allowedMethod, route]) => method === allowedMethod && route.test(normalized));
}
