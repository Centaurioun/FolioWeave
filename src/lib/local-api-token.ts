export const LOCAL_API_TOKEN_HEADER = 'X-FolioWeave-Local-Token';
export const LOCAL_API_TOKEN_META_NAME = 'folioweave-local-token';

export function getLocalApiToken(): string | null {
  if (typeof document === 'undefined') return null;
  const meta = document.querySelector(`meta[name="${LOCAL_API_TOKEN_META_NAME}"]`);
  const value = meta?.getAttribute('content')?.trim();
  return value || null;
}

export function withLocalApiTokenHeaders(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  const token = getLocalApiToken();
  if (token) {
    merged.set(LOCAL_API_TOKEN_HEADER, token);
  }
  return merged;
}

export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, {
    ...init,
    headers: withLocalApiTokenHeaders(init?.headers),
  });
}
