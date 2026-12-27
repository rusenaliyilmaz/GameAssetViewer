import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_ASSETS, demoFacets, getDemoAsset, searchDemoAssets } from '../src/demo.js';
import { ASSET_TYPES, PERSPECTIVES, previewKindFor, audioPlaybackUrl } from '../src/assets.js';

const REQUIRED = ['id', 'name', 'type', 'description', 'style', 'creator', 'engine', 'perspective', 'size_bytes', 'pack', 'tags', 'meta', 'content_hash', 'preview_url', 'original_url'];

test('demo catalogue covers all ten types with every contract field', () => {
  assert.deepEqual(new Set(DEMO_ASSETS.map((a) => a.type)), new Set(ASSET_TYPES));
  for (const asset of DEMO_ASSETS) {
    for (const field of REQUIRED) assert.ok(field in asset, `${asset.id} missing ${field}`);
    assert.ok(PERSPECTIVES.includes(asset.perspective), asset.id);
    if (!['image_2d', 'sprite', 'ui_sprite', 'texture'].includes(asset.type)) {
      assert.equal(asset.perspective, 'none', `${asset.id} should be non-2D`);
    }
    assert.equal(typeof asset.size_bytes, 'number');
  }
});

test('demo semantic fallback finds cobblestone for a rock query', () => {
  const result = searchDemoAssets({ q: 'rock' });
  assert.ok(result.items.some((item) => item.id === 'demo-tex-01'));
});

test('demo previews are real image/audio data URIs where claimed, placeholders elsewhere', () => {
  for (const asset of DEMO_ASSETS) {
    const kind = previewKindFor(asset);
    if (kind === 'image') assert.match(asset.preview_url, /^data:image\/svg/);
    if (kind === 'audio') assert.match(asset.preview_url, /^data:audio\/wav;base64,/);
    if (kind === 'placeholder') assert.match(asset.preview_url, /^\/api\/assets\//);
  }
});

test('demo search applies classic filters, size range and query', () => {
  assert.equal(searchDemoAssets({ type: 'sprite' }).total, 2);
  assert.equal(searchDemoAssets({ pack: 'Backdrops' }).total, 2); // incl. {id, name} pack
  assert.equal(searchDemoAssets({ engine: 'Godot', perspective: 'side' }).total, 3);
  assert.equal(searchDemoAssets({ min_size: '1000000', max_size: '3000000' }).total, 3);
  assert.equal(searchDemoAssets({ q: 'knight' }).total, 2);
  assert.deepEqual(searchDemoAssets({}, { limit: 2, offset: 2 }).items.map((a) => a.id),
    ['demo-mat-01', 'demo-tex-01']);
  assert.equal(getDemoAsset('nope'), null);
  assert.equal(demoFacets().types.length, 10);
});

test('demo audio playback uses the generated data:audio preview, not an endpoint', () => {
  for (const asset of DEMO_ASSETS.filter((a) => ['sfx', 'audio_fx'].includes(a.type))) {
    assert.match(audioPlaybackUrl(asset), /^data:audio\/wav;base64,/, asset.id);
  }
});
