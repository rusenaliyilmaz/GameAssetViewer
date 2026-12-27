import test from 'node:test';
import assert from 'node:assert/strict';
import { cardHtml, placeholderHtml, previewHtml, thumbHtml } from '../src/preview.js';
import { DEMO_ASSETS } from '../src/demo.js';

// App-level rendering tests: these exercise the exact HTML builders
// app.js renders (not just the assets.js helpers), including the
// resolved-URL arguments app.js passes from api.previewUrlFor /
// api.originalUrlFor.

const sfxSvgPreview = {
  id: 'sfx-1', name: 'Blade Swing', type: 'sfx', description: 'Whoosh.',
  style: 'Stylised', creator: 'Ruth', engine: 'Unity', perspective: 'none',
  size_bytes: 131072, pack: 'Combat Audio', tags: ['combat'],
  meta: { format: 'wav', duration_seconds: 0.45, loop: false },
  content_hash: 'h1', preview_url: '/api/assets/sfx-1/preview',
  preview_content_type: 'image/svg+xml', original_url: '/api/assets/sfx-1/original',
};

test('audio detail: SVG waveform preview is never sent to <audio>; original URL plays', () => {
  const html = previewHtml(sfxSvgPreview, '/api/assets/sfx-1/original', '/api/assets/sfx-1/preview');
  assert.match(html, /<audio[^>]+src="\/api\/assets\/sfx-1\/original"/);
  assert.doesNotMatch(html, /<audio[^>]+src="\/api\/assets\/sfx-1\/preview"/);
  assert.match(html, /class="waveform"/);
  assert.match(html, /Audio preview/);
  // The audio element still gets the broken-media fallback hook.
  assert.match(html, /<audio[^>]+data-preview-media data-fallback-kind="placeholder"/);
});

test('audio detail: no hint (extensionless preview) also uses the original URL', () => {
  const asset = { ...sfxSvgPreview, preview_content_type: undefined };
  const html = previewHtml(asset, '/api/assets/sfx-1/original', '/api/assets/sfx-1/preview');
  assert.match(html, /<audio[^>]+src="\/api\/assets\/sfx-1\/original"/);
  assert.doesNotMatch(html, /<audio[^>]+src="\/api\/assets\/sfx-1\/preview"/);
});

test('audio detail: positively-audio previews use the preview URL', () => {
  const wav = { ...sfxSvgPreview, preview_content_type: 'audio/wav' };
  assert.match(previewHtml(wav, '/api/assets/sfx-1/original', '/api/assets/sfx-1/preview'),
    /<audio[^>]+src="\/api\/assets\/sfx-1\/preview"/);
  const dataUri = { ...sfxSvgPreview, preview_url: 'data:audio/wav;base64,AA==', preview_content_type: undefined };
  assert.match(previewHtml(dataUri, '/api/assets/sfx-1/original', 'data:audio/wav;base64,AA=='),
    /<audio[^>]+src="data:audio\/wav;base64,AA=="/);
  const hinted = { ...sfxSvgPreview, preview_content_type: undefined, meta: { ...sfxSvgPreview.meta, preview_kind: 'audio' } };
  assert.match(previewHtml(hinted, '/api/assets/sfx-1/original', '/api/assets/sfx-1/preview'),
    /<audio[^>]+src="\/api\/assets\/sfx-1\/preview"/);
});

test('audio detail: SVG preview with no original emits no <audio> at all', () => {
  const html = previewHtml(sfxSvgPreview, '', '/api/assets/sfx-1/preview');
  assert.doesNotMatch(html, /<audio/);
  assert.match(html, /class="waveform"/);
  assert.match(html, /Audio preview/);
});

test('demo audio assets play their real data:audio preview, not the /original endpoint', () => {
  for (const asset of DEMO_ASSETS.filter((a) => ['sfx', 'audio_fx'].includes(a.type))) {
    const html = previewHtml(asset, asset.original_url, asset.preview_url);
    assert.match(html, /<audio[^>]+src="data:audio\/wav;base64,/, asset.id);
    assert.doesNotMatch(html, /<audio[^>]+src="\/api\//, asset.id);
  }
});

test('video detail: preview_content_type video/* renders a <video>, not a placeholder', () => {
  const asset = {
    id: 'vfx-1', name: 'Explosion', type: 'vfx', description: '', style: '', creator: '',
    engine: '', perspective: 'none', size_bytes: 1, pack: '', tags: [], meta: {},
    content_hash: 'h', preview_url: '/api/assets/vfx-1/preview',
    preview_content_type: 'video/mp4', original_url: '/api/assets/vfx-1/original',
  };
  const html = previewHtml(asset, asset.original_url, asset.preview_url);
  assert.match(html, /<video controls[^>]+src="\/api\/assets\/vfx-1\/preview"/);
  assert.match(html, /data-preview-media data-fallback-kind="placeholder"/);
  assert.match(html, /data-preview-note/);
  assert.doesNotMatch(html, /<audio|<img|placeholder-preview/);
});

test('video detail: meta.preview_kind and .webm/.mp4 extensions also integrate video', () => {
  const base = {
    id: 'anim-1', name: 'Idle', type: 'animation_3d', description: '', style: '', creator: '',
    engine: '', perspective: 'none', size_bytes: 1, pack: '', tags: [], meta: {},
    content_hash: 'h', original_url: '/api/assets/anim-1/original',
  };
  assert.match(previewHtml({ ...base, meta: { preview_kind: 'video' }, preview_url: '/api/assets/anim-1/preview' },
    base.original_url, '/api/assets/anim-1/preview'), /<video controls/);
  assert.match(previewHtml({ ...base, preview_url: '/api/assets/anim-1/preview.webm' },
    base.original_url, '/api/assets/anim-1/preview.webm'), /<video controls[^>]+src="[^"]*preview\.webm"/);
  assert.match(previewHtml({ ...base, preview_url: '/api/assets/anim-1/preview.mp4?dl=1' },
    base.original_url, '/api/assets/anim-1/preview.mp4?dl=1'), /<video controls/);
  // Without any video hint a placeholder type stays a placeholder.
  assert.match(previewHtml({ ...base, preview_url: '/api/assets/anim-1/preview' },
    base.original_url, '/api/assets/anim-1/preview'), /placeholder-preview/);
});

test('image detail: SVG preview renders as <img>; missing preview falls back to placeholder', () => {
  const asset = {
    id: 'tex-1', name: 'Stone', type: 'texture', description: '', style: '', creator: '',
    engine: '', perspective: 'none', size_bytes: 1, pack: '', tags: [], meta: {},
    content_hash: 'h', preview_url: '/api/assets/tex-1/preview',
    preview_content_type: 'image/svg+xml', original_url: '/api/assets/tex-1/original',
  };
  const html = previewHtml(asset, asset.original_url, asset.preview_url);
  assert.match(html, /<img[^>]+src="\/api\/assets\/tex-1\/preview"/);
  assert.doesNotMatch(html, /<audio|<video/);
  // No usable preview URL: placeholder, never a broken <img>.
  const fallback = previewHtml(asset, asset.original_url, '');
  assert.match(fallback, /placeholder-preview/);
  assert.doesNotMatch(fallback, /<img|<video|<audio/);
  assert.match(placeholderHtml(asset, { large: true }), /placeholder-preview is-large/);
});

test('thumbs: audio is a waveform (never <audio>), video is muted <video>, image is <img>', () => {
  assert.match(thumbHtml(sfxSvgPreview, 'http://h'), /thumb-audio/);
  assert.doesNotMatch(thumbHtml(sfxSvgPreview, 'http://h'), /<audio/);
  const videoAsset = {
    id: 'vfx-1', type: 'vfx', name: 'Explosion', preview_url: '/api/assets/vfx-1/preview',
    preview_content_type: 'video/webm', original_url: '/api/assets/vfx-1/original', meta: {},
  };
  assert.match(thumbHtml(videoAsset, 'http://h'),
    /<video class="thumb" muted[^>]+src="http:\/\/h\/api\/assets\/vfx-1\/preview"/);
  const imageAsset = {
    id: 'img-1', type: 'sprite', name: 'Slime', preview_url: '/api/assets/img-1/preview',
    original_url: '/api/assets/img-1/original', meta: {},
  };
  assert.match(thumbHtml(imageAsset, ''), /<img class="thumb"[^>]+src="\/api\/assets\/img-1\/preview"/);
  assert.match(thumbHtml({ id: 'm-1', type: 'model_3d', name: 'Knight', preview_url: '/api/assets/m-1/preview', meta: {} }),
    /placeholder-preview/);
});

test('cards preserve metadata, badges and open-asset actions across all ten types', () => {
  for (const asset of DEMO_ASSETS) {
    const html = cardHtml(asset, '');
    assert.match(html, new RegExp(`data-asset-id="${asset.id}"`), asset.id);
    assert.match(html, /data-open-asset=/, asset.id);
    assert.match(html, new RegExp(escapeRegExp(asset.name), 'i'), asset.id);
    assert.doesNotMatch(html, /<audio/, `${asset.id} cards must not play audio`);
  }
  const html = cardHtml(DEMO_ASSETS.find((a) => a.id === 'demo-sfx-01'), '');
  assert.match(html, /data-kind="audio"/);
  assert.match(html, /thumb-audio/);
});

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('non-audio type with a positively hinted audio preview still plays the preview', () => {
  const asset = {
    id: 'vfx-audio', name: 'Boom Clip', type: 'vfx', description: '', style: '', creator: '',
    engine: '', perspective: 'none', size_bytes: 1, pack: '', tags: [], meta: {},
    content_hash: 'h', preview_url: '/api/assets/vfx-audio/preview.ogg',
    original_url: '/api/assets/vfx-audio/original',
  };
  assert.match(previewHtml(asset, asset.original_url, asset.preview_url),
    /<audio[^>]+src="\/api\/assets\/vfx-audio\/preview\.ogg"/);
  assert.match(thumbHtml(asset, ''), /thumb-audio/);
});
