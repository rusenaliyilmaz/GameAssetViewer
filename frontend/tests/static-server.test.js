import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  contentTypeFor, createStaticServer, isPathInside, resolveStaticFile, startStaticServer,
  unpackedCandidate,
} from '../electron/static-server.js';

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'assetindexer-static-'));
  writeFileSync(path.join(root, 'index.html'), '<!doctype html>app');
  writeFileSync(path.join(root, 'styles.css'), 'body{}');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'app.js'), 'export {};');
  writeFileSync(path.join(root, 'package.json'), '{"name":"secret"}');
  mkdirSync(path.join(root, 'electron'), { recursive: true });
  writeFileSync(path.join(root, 'electron', 'main.js'), 'secret main');
  mkdirSync(path.join(root, 'node_modules', 'three', 'build'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', 'three', 'build', 'three.module.js'), 'three');
  mkdirSync(path.join(root, 'node_modules', 'three', 'examples', 'jsm', 'loaders'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', 'three', 'examples', 'jsm', 'loaders', 'GLTFLoader.js'), 'loader');
  mkdirSync(path.join(root, 'node_modules', 'electron'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', 'electron', 'index.js'), 'electron binary stub');
  return root;
}

function rawRequest(port, requestPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

function fetchText(url, options) {
  return fetch(url, options).then(async (res) => ({
    status: res.status, headers: res.headers, body: await res.text(),
  }));
}

test('resolveStaticFile serves only the allowlist and blocks traversal', () => {
  const root = makeRoot();
  assert.equal(resolveStaticFile(root, '/').filePath, path.join(root, 'index.html'));
  assert.equal(resolveStaticFile(root, '/src/app.js').contentType, 'text/javascript; charset=utf-8');
  assert.equal(resolveStaticFile(root, '/node_modules/three/build/three.module.js').contentType,
    'text/javascript; charset=utf-8');
  assert.equal(resolveStaticFile(root, '/node_modules/three/examples/jsm/loaders/GLTFLoader.js').filePath,
    path.join(root, 'node_modules', 'three', 'examples', 'jsm', 'loaders', 'GLTFLoader.js'));
  for (const bad of ['/package.json', '/electron/main.js', '/node_modules/electron/index.js', '/README.md', '/.git/config', '/src/../package.json']) {
    assert.throws(() => resolveStaticFile(root, bad), (e) => [403, 404].includes(e.status), bad);
  }
  for (const traversal of ['/../package.json', '/%2e%2e/package.json', '/src/../../package.json', '/%2e%2e%2fpackage.json']) {
    assert.throws(() => resolveStaticFile(root, traversal), (e) => e.status === 403, traversal);
  }
  assert.throws(() => resolveStaticFile(root, '/%zz'), (e) => e.status === 400);
  assert.equal(isPathInside(root, path.join(root, 'src', 'app.js')), true);
  assert.equal(isPathInside(root, path.join(root, '..', 'outside')), false);
  assert.equal(contentTypeFor('/x/style.css'), 'text/css; charset=utf-8');
  assert.equal(contentTypeFor('/x/unknown.xyz'), 'application/octet-stream');
  assert.equal(unpackedCandidate('/a/app.asar/node_modules/three/build/three.module.js'),
    '/a/app.asar.unpacked/node_modules/three/build/three.module.js');
  assert.equal(unpackedCandidate('/a/node_modules/three/build/three.module.js'), null);
});

test('startStaticServer serves the app over loopback with security headers and no traversal', async (t) => {
  const root = makeRoot();
  let started;
  try {
    started = await startStaticServer({ root });
  } catch (error) {
    // Sandboxed runners may forbid loopback listens entirely (EPERM).
    // The pure resolveStaticFile tests above still cover path safety.
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('loopback listen forbidden by sandbox');
      return;
    }
    throw error;
  }
  try {
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const index = await fetchText(new URL('/', started.url));
    assert.equal(index.status, 200);
    assert.equal(index.body, '<!doctype html>app');
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    assert.match(index.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.match(index.headers.get('content-security-policy') || '', /object-src 'none'/);
    const three = await fetchText(new URL('/node_modules/three/build/three.module.js', started.url));
    assert.equal(three.status, 200);
    assert.equal(three.body, 'three');
    const head = await fetchText(new URL('/styles.css', started.url), { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    for (const bad of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/src/../../package.json', '/package.json', '/electron/main.js', '/node_modules/electron/index.js', '/src/missing.js']) {
      const res = await rawRequest(started.port, bad);
      assert.ok([403, 404].includes(res.status), `${bad} -> ${res.status}`);
      assert.doesNotMatch(res.body, /secret|electron binary|three/);
    }
    const post = await fetchText(new URL('/', started.url), { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    await started.close();
  }
});

test('createStaticServer can be constructed without listening; non-loopback bind is rejected', async () => {
  const server = createStaticServer({ root: makeRoot() });
  assert.equal(typeof server.listen, 'function');
  server.close();
  assert.throws(() => startStaticServer({ root: makeRoot(), host: '0.0.0.0' }), /loopback/);
  assert.throws(() => createStaticServer({}), /requires a root/);
});

// Drive the request handler directly (no socket), so handler
// behaviour is verified even where loopback listens are forbidden.
function invoke(server, method, url) {
  return new Promise((resolve, reject) => {
    const req = { method, url, headers: {} };
    const res = {
      status: null, headers: null, body: null,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = body ? (Buffer.isBuffer(body) ? body.toString() : String(body)) : ''; resolve(this); },
    };
    try {
      server.emit('request', req, res);
    } catch (error) { reject(error); }
  });
}

test('request handler (no socket) serves allowlisted files and rejects traversal / bad methods', async () => {
  const server = createStaticServer({ root: makeRoot() });
  const index = await invoke(server, 'GET', '/');
  assert.equal(index.status, 200);
  assert.equal(index.body, '<!doctype html>app');
  assert.equal(index.headers['X-Content-Type-Options'], 'nosniff');
  assert.match(index.headers['Content-Security-Policy'], /default-src 'self'/);
  assert.match(index.headers['Content-Security-Policy'], /sha256-X2vNHDiwbCgo45V4Lw9Nugbi5Y8Nk6Ce8nFfE\/Lg6Ss=/);
  assert.match(index.headers['Content-Security-Policy'], /img-src[^;]*http: https:/);
  assert.match(index.headers['Content-Security-Policy'], /media-src[^;]*http: https:/);
  const three = await invoke(server, 'GET', '/node_modules/three/build/three.module.js');
  assert.equal(three.status, 200);
  assert.equal(three.body, 'three');
  const head = await invoke(server, 'HEAD', '/styles.css');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  for (const bad of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/src/../../package.json', '/package.json', '/electron/main.js', '/node_modules/electron/index.js']) {
    const res = await invoke(server, 'GET', bad);
    assert.ok([403, 404].includes(res.status), `${bad} -> ${res.status}`);
    assert.doesNotMatch(String(res.body), /secret|electron binary/);
  }
  assert.equal((await invoke(server, 'POST', '/')).status, 405);
  server.close();
});

