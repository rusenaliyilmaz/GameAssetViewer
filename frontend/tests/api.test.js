import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, buildApiUrl, createApiClient, resolveApiBase, resolveAssetUrl } from '../src/api.js';

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    return handler(url);
  };
  fn.calls = calls;
  return fn;
}
const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Not Found',
  json: async () => body,
});

test('resolveApiBase prefers explicit, then ?api=, then same origin', () => {
  assert.equal(resolveApiBase('http://localhost:8000/', ''), 'http://localhost:8000');
  assert.equal(resolveApiBase(undefined, '?api=http://h:9'), 'http://h:9');
  assert.equal(resolveApiBase(undefined, ''), '');
  assert.equal(buildApiUrl('/api/assets', 'http://h:9/'), 'http://h:9/api/assets');
});

test('resolveAssetUrl keeps absolute/data URLs and joins root-relative ones', () => {
  assert.equal(resolveAssetUrl('https://cdn.example/a.png', 'http://h'), 'https://cdn.example/a.png');
  assert.equal(resolveAssetUrl('data:image/png;base64,xx', 'http://h'), 'data:image/png;base64,xx');
  assert.equal(resolveAssetUrl('/api/assets/1/preview', 'http://h:9'), 'http://h:9/api/assets/1/preview');
  assert.equal(resolveAssetUrl('/api/assets/1/preview', ''), '/api/assets/1/preview');
  assert.equal(resolveAssetUrl('assets/1/preview', 'http://h'), 'http://h/assets/1/preview');
  assert.equal(resolveAssetUrl(null, 'http://h'), '');
});

test('searchAssets builds the contract query and normalises the response', async () => {
  const fetchImpl = mockFetch(() => jsonResponse({ items: [{ id: '1' }], total: 7 }));
  const client = createApiClient({ fetchImpl, apiBase: 'http://h:9' });
  const result = await client.searchAssets(
    { q: 'knight', type: 'model_3d', min_size: '100' },
    { limit: 24, offset: 0 },
  );
  assert.deepEqual(result, { items: [{ id: '1' }], total: 7 });
  assert.equal(fetchImpl.calls[0].url, 'http://h:9/api/assets?q=knight&type=model_3d&min_size=100&limit=24&offset=0');
});

test('getFacets normalises, getAsset encodes ids, and 404 becomes ApiError', async () => {
  const fetchImpl = mockFetch((url) => (url.includes('/facets')
    ? jsonResponse({ types: ['sprite'] })
    : jsonResponse({}, 404)));
  const client = createApiClient({ fetchImpl, apiBase: '' });
  assert.equal((await client.getFacets()).types[0].value, 'sprite');
  await assert.rejects(() => client.getAsset('a/b'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 404);
    return true;
  });
  assert.ok(fetchImpl.calls[1].url.endsWith('/api/assets/a%2Fb'));
});

test('network failure becomes a friendly ApiError', async () => {
  const client = createApiClient({
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
    apiBase: '',
  });
  await assert.rejects(() => client.health(), /Could not reach the API/);
});

test('originalUrlFor / previewUrlFor fall back to the contract endpoints', () => {
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse({})), apiBase: 'http://h' });
  assert.equal(client.originalUrlFor('42', {}), 'http://h/api/assets/42/original');
  assert.equal(client.previewUrlFor('42', { preview_url: '/api/assets/42/preview' }), 'http://h/api/assets/42/preview');
});
