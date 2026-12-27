import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApiClient } from '../src/api.js';
import { previewHtml, thumbHtml } from '../src/preview.js';
import { previewKindFor } from '../src/assets.js';

// Live-contract tests: a mock fetch stands in for the real backend
// (no network), returning contract-shaped Asset JSON. The asset is
// then rendered through the same URL resolution (api.previewUrlFor /
// api.originalUrlFor) and preview builders app.js uses, so a backend
// preview_content_type regression fails here instead of in a browser.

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

function asset(overrides) {
  return {
    id: 'a-1', name: 'Asset', type: 'sfx', description: '', style: '', creator: '',
    engine: '', perspective: 'none', size_bytes: 100, pack: '', tags: [], meta: {},
    content_hash: 'hash', preview_url: '/api/assets/a-1/preview',
    original_url: '/api/assets/a-1/original', ...overrides,
  };
}

function renderDetail(client, item) {
  return previewHtml(item, client.originalUrlFor(item.id, item), client.previewUrlFor(item.id, item));
}

test('live contract: WAV preview declared image/svg+xml plays via /original, not the SVG preview', async () => {
  const item = asset({
    id: 'sfx-wav-1', name: 'Whoosh', type: 'sfx',
    preview_url: '/api/assets/sfx-wav-1/preview', preview_content_type: 'image/svg+xml',
    original_url: '/api/assets/sfx-wav-1/original',
  });
  const fetchImpl = mockFetch((url) => url.includes('/api/assets?')
    ? jsonResponse({ items: [item], total: 1 })
    : jsonResponse({}, 404));
  const client = createApiClient({ fetchImpl, apiBase: 'http://backend:8000' });
  const { items } = await client.searchAssets({}, { limit: 24, offset: 0 });

  assert.equal(items[0].preview_content_type, 'image/svg+xml');
  assert.equal(previewKindFor(items[0]), 'image');
  const html = renderDetail(client, items[0]);
  assert.match(html, /<audio[^>]+src="http:\/\/backend:8000\/api\/assets\/sfx-wav-1\/original"/);
  assert.doesNotMatch(html, /<audio[^>]+src="[^"]*\/preview"/);
  assert.match(html, /class="waveform"/);
  assert.doesNotMatch(thumbHtml(items[0], client.base), /<audio/);
});

test('live contract: extensionless preview with no content-type hint still uses /original for audio', async () => {
  const item = asset({ id: 'sfx-2', type: 'sfx', preview_url: '/api/assets/sfx-2/preview', original_url: '/api/assets/sfx-2/original' });
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse(item)), apiBase: '' });
  const fetched = await client.getAsset('sfx-2');
  const html = renderDetail(client, fetched);
  assert.match(html, /<audio[^>]+src="\/api\/assets\/sfx-2\/original"/);
  assert.doesNotMatch(html, /<audio[^>]+src="\/api\/assets\/sfx-2\/preview"/);
});

test('live contract: audio/* preview_content_type uses the preview endpoint for playback', async () => {
  const item = asset({
    id: 'sfx-3', type: 'audio_fx', preview_url: '/api/assets/sfx-3/preview',
    preview_content_type: 'audio/mpeg', original_url: '/api/assets/sfx-3/original',
  });
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse(item)), apiBase: 'http://h' });
  const html = renderDetail(client, await client.getAsset('sfx-3'));
  assert.match(html, /<audio[^>]+src="http:\/\/h\/api\/assets\/sfx-3\/preview"/);
});

test('live contract: video/* preview for a vfx asset renders < video>', async () => {
  const item = asset({
    id: 'vfx-1', type: 'vfx', name: 'Explosion', preview_url: '/api/assets/vfx-1/preview',
    preview_content_type: 'video/webm', original_url: '/api/assets/vfx-1/original',
  });
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse(item)), apiBase: 'http://h' });
  const fetched = await client.getAsset('vfx-1');
  assert.equal(previewKindFor(fetched), 'video');
  const html = renderDetail(client, fetched);
  assert.match(html, /<video controls[^>]+src="http:\/\/h\/api\/assets\/vfx-1\/preview"/);
  assert.doesNotMatch(html, /placeholder-preview/);
  assert.match(thumbHtml(fetched, client.base), /<video class="thumb" muted/);
});

test('live contract: meta.preview_kind "video" integrates a rendered animation preview', async () => {
  const item = asset({
    id: 'anim-1', type: 'animation_3d', meta: { preview_kind: 'video', fps: 30 },
    preview_url: '/api/assets/anim-1/preview.mp4', original_url: '/api/assets/anim-1/original',
  });
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse(item)), apiBase: '' });
  const html = renderDetail(client, await client.getAsset('anim-1'));
  assert.match(html, /<video controls[^>]+src="\/api\/assets\/anim-1\/preview\.mp4"/);
});

test('live contract: image preview with content type renders <img>; missing URLs fall back to endpoints', async () => {
  const item = asset({
    id: 'img-1', type: 'sprite', preview_url: '/api/assets/img-1/preview',
    preview_content_type: 'image/png', original_url: '/api/assets/img-1/original',
  });
  const client = createApiClient({ fetchImpl: mockFetch(() => jsonResponse(item)), apiBase: '' });
  assert.match(renderDetail(client, await client.getAsset('img-1')), /<img[^>]+src="\/api\/assets\/img-1\/preview"/);
  // Missing asset URLs: the client falls back to the contract endpoints.
  assert.equal(client.previewUrlFor('x-9', {}), '/api/assets/x-9/preview');
  assert.equal(client.originalUrlFor('x-9', {}), '/api/assets/x-9/original');
  // Audio asset with no original_url: /original fallback is used for
  // playback, never the (possibly SVG) preview.
  const orphan = asset({ id: 'sfx-orphan', type: 'sfx', preview_content_type: 'image/svg+xml', original_url: '' });
  assert.match(renderDetail(client, orphan), /<audio[^>]+src="\/api\/assets\/sfx-orphan\/original"/);
});

test('live contract: 404 detail surfaces ApiError and a missing preview renders a placeholder', async () => {
  const client = createApiClient({
    fetchImpl: mockFetch(() => jsonResponse({}, 404)), apiBase: '',
  });
  await assert.rejects(() => client.getAsset('nope'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 404);
    return true;
  });
  // Preview fallback at render time: no preview URL -> placeholder,
  // no broken media element.
  const html = previewHtml(asset({ id: 'm-1', type: 'model_3d' }), '/api/assets/m-1/original', '');
  assert.match(html, /placeholder-preview/);
  assert.doesNotMatch(html, /<img|<video|<audio/);
});
