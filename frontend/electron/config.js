// Electron configuration resolution: pure and Electron-free so it can
// be unit-tested in Node. The renderer never receives process.env --
// the API base is handed to it through the existing `?api=` URL
// parameter (see src/api.js resolveApiBase), and demo mode through
// `?demo=1`. Nothing here ever enables Node integration.

export function parseBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export const DEFAULT_ELECTRON_PORT = 8765;

/** Accept only http(s) API URLs without embedded credentials. */
export function isSafeApiUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return true;
}

export function normalizeApiUrl(value) {
  if (!isSafeApiUrl(value)) return '';
  return value.trim().replace(/\/$/, '');
}

export function parsePort(value) {
  if (value === undefined || value === null || value === '') return 0;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return 0;
  return port;
}

/**
 * Resolve { apiUrl, demo, port } from environment and CLI argv.
 * ASSETINDEXER_API_URL (alias: ASSETINDEXER_API_BASE) selects the
 * backend; ASSETINDEXER_DEMO / ASSETINDEXER_DEMO_MODE or `--demo`
 * enables the offline demo catalogue; ASSETINDEXER_PORT pins the
 * loopback port (the default is stable so persistent browser caches survive
 * restarts; 0 explicitly selects an ephemeral port).
 */
export function resolveElectronConfig(env = {}, argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const demo = args.includes('--demo') ||
    parseBooleanFlag(env.ASSETINDEXER_DEMO) ||
    parseBooleanFlag(env.ASSETINDEXER_DEMO_MODE);
  const port = env.ASSETINDEXER_PORT === undefined || env.ASSETINDEXER_PORT === ''
    ? DEFAULT_ELECTRON_PORT
    : parsePort(env.ASSETINDEXER_PORT);
  return {
    apiUrl: normalizeApiUrl(env.ASSETINDEXER_API_URL || env.ASSETINDEXER_API_BASE || ''),
    demo,
    port,
  };
}

/** Build the renderer URL for a started loopback server. */
export function buildRendererUrl(serverUrl, { apiUrl = '', demo = false } = {}) {
  const url = new URL(serverUrl);
  if (demo) url.searchParams.set('demo', '1');
  if (apiUrl) url.searchParams.set('api', apiUrl);
  return url.toString();
}
