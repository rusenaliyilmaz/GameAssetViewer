import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRendererUrl, isSafeApiUrl, normalizeApiUrl, parseBooleanFlag, parsePort,
  resolveElectronConfig, DEFAULT_ELECTRON_PORT,
} from '../electron/config.js';

test('parseBooleanFlag accepts only truthy spellings', () => {
  assert.equal(parseBooleanFlag('1'), true);
  assert.equal(parseBooleanFlag('true'), true);
  assert.equal(parseBooleanFlag('YES'), true);
  assert.equal(parseBooleanFlag('0'), false);
  assert.equal(parseBooleanFlag('false'), false);
  assert.equal(parseBooleanFlag(''), false);
  assert.equal(parseBooleanFlag(undefined), false);
});

test('isSafeApiUrl / normalizeApiUrl accept http(s) only, without credentials', () => {
  assert.equal(isSafeApiUrl('http://localhost:8000'), true);
  assert.equal(isSafeApiUrl('https://api.example.test/'), true);
  assert.equal(isSafeApiUrl('file:///etc/passwd'), false);
  assert.equal(isSafeApiUrl('javascript:alert(1)'), false);
  assert.equal(isSafeApiUrl('http://user:secret@h'), false);
  assert.equal(isSafeApiUrl('not a url'), false);
  assert.equal(isSafeApiUrl(''), false);
  assert.equal(normalizeApiUrl('http://localhost:8000/'), 'http://localhost:8000');
  assert.equal(normalizeApiUrl('file:///x'), '');
});

test('parsePort defaults to ephemeral (0) for missing or invalid values', () => {
  assert.equal(parsePort(undefined), 0);
  assert.equal(parsePort(''), 0);
  assert.equal(parsePort('8080'), 8080);
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('-1'), 0);
  assert.equal(parsePort('65536'), 0);
  assert.equal(parsePort('abc'), 0);
});

test('resolveElectronConfig reads ASSETINDEXER_API_URL, demo flags and port', () => {
  assert.deepEqual(resolveElectronConfig({}, []), { apiUrl: '', demo: false, port: DEFAULT_ELECTRON_PORT });
  assert.deepEqual(
    resolveElectronConfig({ ASSETINDEXER_API_URL: 'http://localhost:8000/', ASSETINDEXER_DEMO: '1', ASSETINDEXER_PORT: '4321' }, []),
    { apiUrl: 'http://localhost:8000', demo: true, port: 4321 },
  );
  assert.equal(resolveElectronConfig({}, ['--demo']).demo, true);
  assert.equal(resolveElectronConfig({ ASSETINDEXER_DEMO_MODE: 'true' }, []).demo, true);
  assert.equal(resolveElectronConfig({ ASSETINDEXER_API_URL: 'file:///x' }, []).apiUrl, '');
  assert.equal(resolveElectronConfig({ ASSETINDEXER_API_BASE: 'https://h' }, []).apiUrl, 'https://h');
  assert.equal(resolveElectronConfig({ ASSETINDEXER_PORT: '0' }, []).port, 0);
});

test('buildRendererUrl passes API base and demo mode via existing URL parameters', () => {
  assert.equal(buildRendererUrl('http://127.0.0.1:5123/', {}), 'http://127.0.0.1:5123/');
  assert.equal(buildRendererUrl('http://127.0.0.1:5123/', { demo: true }),
    'http://127.0.0.1:5123/?demo=1');
  assert.equal(buildRendererUrl('http://127.0.0.1:5123/', { apiUrl: 'http://localhost:8000' }),
    'http://127.0.0.1:5123/?api=http%3A%2F%2Flocalhost%3A8000');
});
