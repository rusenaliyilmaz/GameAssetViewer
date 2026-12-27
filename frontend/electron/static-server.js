// Loopback-only static server for the renderer.
//
// Electron loads the UI from http://127.0.0.1:<port>/ instead of
// file://, so ES-module imports and the import map work identically
// in the browser and in Electron. The server is deliberately
// allowlist-based: it serves only the app shell (index.html,
// styles.css, src/**) plus the `three` package files the import map
// points at (build/ and examples/jsm/). Everything else --
// electron/, package.json, tests, other node_modules -- is 404, and
// any path that would escape the app root is 403. Electron-free, so
// it is unit-testable with Node's http client.

import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

export function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(String(filePath)).toLowerCase()] || 'application/octet-stream';
}

export function isPathInside(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** True when a root-relative path may be served at all. */
function isAllowedRelative(relativePath) {
  if (!relativePath || relativePath.startsWith('.') || relativePath.split('/').some((part) => part.startsWith('.'))) {
    return false;
  }
  if (relativePath === 'index.html' || relativePath === 'styles.css' || relativePath === 'library-folders.css') return true;
  if (relativePath.startsWith('src/') && path.extname(relativePath).toLowerCase() === '.js') return true;
  if (relativePath.startsWith('node_modules/three/build/')) {
    return ['.js', '.mjs', '.json'].includes(path.extname(relativePath).toLowerCase());
  }
  if (relativePath.startsWith('node_modules/three/examples/jsm/')) {
    return path.extname(relativePath).toLowerCase() === '.js';
  }
  return false;
}

/**
 * Map a request pathname to an absolute file path inside `root`.
 * Returns { filePath, contentType } or throws an Error with a numeric
 * `status` (400 malformed, 403 traversal, 404 not servable).
 */
export function resolveStaticFile(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(pathname || '/'));
  } catch {
    const error = new Error('Malformed URL path.');
    error.status = 400;
    throw error;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    const error = new Error('Invalid URL path.');
    error.status = 400;
    throw error;
  }
  const normalized = decoded === '/' ? '/index.html' : decoded;
  if (!normalized.startsWith('/')) {
    const error = new Error('Invalid URL path.');
    error.status = 400;
    throw error;
  }
  const relativePath = normalized.slice(1).split('/').filter((part) => part !== '' && part !== '.').join('/');
  const candidate = path.resolve(root, relativePath);
  if (!isPathInside(root, candidate)) {
    const error = new Error('Path escapes the app root.');
    error.status = 403;
    throw error;
  }
  if (!isAllowedRelative(relativePath)) {
    const error = new Error('Not found.');
    error.status = 404;
    throw error;
  }
  return { filePath: candidate, contentType: contentTypeFor(candidate) };
}

/** In a packaged app, prefer the real unpacked three files over asar paths. */
export function unpackedCandidate(filePath) {
  const marker = `${path.sep}app.asar${path.sep}`;
  if (!filePath.includes(marker)) return null;
  return filePath.replace(marker, `${path.sep}app.asar.unpacked${path.sep}`);
}

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'sha256-X2vNHDiwbCgo45V4Lw9Nugbi5Y8Nk6Ce8nFfE/Lg6Ss='",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: http: https:",
      "media-src 'self' data: blob: http: https:",
      "connect-src 'self' http: https:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

export function createStaticServer({ root } = {}) {
  if (!root) throw new Error('createStaticServer requires a root directory.');
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed');
        return;
      }
      const { pathname } = new URL(request.url || '/', 'http://127.0.0.1');
      const { filePath, contentType } = resolveStaticFile(root, pathname);
      let body;
      try {
        body = await fs.readFile(filePath);
      } catch {
        const unpacked = unpackedCandidate(filePath);
        if (!unpacked) throw Object.assign(new Error('Not found.'), { status: 404 });
        body = await fs.readFile(unpacked);
      }
      response.writeHead(200, securityHeaders(contentType));
      if (request.method === 'HEAD') response.end();
      else response.end(body);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 404;
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(status === 403 ? 'Forbidden' : 'Not found');
    }
  });
  return server;
}

/** Start on 127.0.0.1 only (never 0.0.0.0). Resolves { server, url, port, close() }. */
export function startStaticServer({ root, host = '127.0.0.1', port = 0 } = {}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('The Electron static server must bind to loopback only.');
  }
  const server = createStaticServer({ root });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        server,
        url: `http://${host}:${actualPort}/`,
        port: actualPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
