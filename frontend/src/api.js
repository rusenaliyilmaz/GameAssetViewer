// Thin fetch client for the API_CONTRACT.md endpoints.
// The frontend never assumes a backend file layout: it only uses the
// preview_url / original_url returned by the API (resolving relative
// URLs against the configured API base).

import { buildQueryParams, normalizeFilters } from './filters.js';
import { normalizeFacets } from './facets.js';

export class ApiError extends Error {
  constructor(message, { status = 0, statusText = '', url = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.statusText = statusText;
    this.url = url;
  }
}

/** API base: explicit argument > window.__ASSETINDEXER_API_BASE__ > ?api= > same origin. */
export function resolveApiBase(explicit, search = '') {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().replace(/\/$/, '');
  if (typeof window !== 'undefined' && typeof window.__ASSETINDEXER_API_BASE__ === 'string') {
    const value = window.__ASSETINDEXER_API_BASE__.trim();
    if (value) return value.replace(/\/$/, '');
  }
  const params = new URLSearchParams(String(search).replace(/^\?/, ''));
  const fromQuery = params.get('api');
  if (fromQuery) return fromQuery.replace(/\/$/, '');
  return '';
}

/** Join an API path ("/api/...") onto the base without duplicating slashes. */
export function buildApiUrl(path, apiBase = '') {
  const cleanPath = String(path).startsWith('/') ? String(path) : `/${path}`;
  return `${String(apiBase || '').replace(/\/$/, '')}${cleanPath}`;
}

/**
 * Resolve an asset URL from the API. Absolute http(s) URLs pass through;
 * root-relative URLs ("/api/assets/...") are joined onto the API base;
 * bare relative URLs are treated as relative to the API base.
 */
export function resolveAssetUrl(url, apiBase = '') {
  if (!url || typeof url !== 'string') return '';
  if (/^https?:\/\//i.test(url) || url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (url.startsWith('/')) return buildApiUrl(url, apiBase);
  return `${String(apiBase || '').replace(/\/$/, '')}/${url}`;
}

async function fetchJson(fetchImpl, url, { signal } = {}) {
  let response;
  try {
    response = await fetchImpl(url, { signal, headers: { Accept: 'application/json' } });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError(`Could not reach the API at ${url}. Is the backend running?`, { url });
  }
  if (!response.ok) {
    throw new ApiError(
      response.status === 404
        ? 'Not found (404). The asset or endpoint may not exist yet.'
        : `Request failed (${response.status} ${response.statusText || ''}).`.trim(),
      { status: response.status, statusText: response.statusText, url },
    );
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError('The API returned a response that was not valid JSON.', {
      status: response.status,
      url,
    });
  }
}

export function createApiClient({ fetchImpl, apiBase = '' } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof doFetch !== 'function') {
    throw new ApiError('fetch is not available in this environment.');
  }
  const base = apiBase;

  return {
    base,
    health({ signal } = {}) {
      return fetchJson(doFetch, buildApiUrl('/api/health', base), { signal });
    },
    async getFacets({ signal } = {}) {
      const raw = await fetchJson(doFetch, buildApiUrl('/api/facets', base), { signal });
      return normalizeFacets(raw);
    },
    async searchAssets(filters, { limit, offset, signal } = {}) {
      const params = buildQueryParams(normalizeFilters(filters), { limit, offset });
      const url = buildApiUrl('/api/assets', base);
      const fullUrl = params.toString() ? `${url}?${params.toString()}` : url;
      const raw = await fetchJson(doFetch, fullUrl, { signal });
      const items = Array.isArray(raw?.items) ? raw.items : [];
      const total = Number.isFinite(Number(raw?.total)) ? Number(raw.total) : items.length;
      return { items, total };
    },
    getAsset(id, { signal } = {}) {
      return fetchJson(doFetch, buildApiUrl(`/api/assets/${encodeURIComponent(id)}`, base), {
        signal,
      });
    },
    originalUrlFor(id, asset) {
      return resolveAssetUrl(asset?.original_url, base) ||
        buildApiUrl(`/api/assets/${encodeURIComponent(id)}/original`, base);
    },
    previewUrlFor(id, asset) {
      return resolveAssetUrl(asset?.preview_url, base) ||
        buildApiUrl(`/api/assets/${encodeURIComponent(id)}/preview`, base);
    },
  };
}
