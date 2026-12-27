import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSET_TYPES, PERSPECTIVES, previewKindFor, previewHintKindFor, previewContentTypeFor,
  audioPlaybackUrl, formatBytes, packName, packQueryValue,
  metaEntries, escapeHtml, waveformBars, truncateHash, typeLabel,
} from '../src/assets.js';

test('catalogue has exactly the ten contract types and five perspectives', () => {
  assert.deepEqual(ASSET_TYPES, [
    'model_3d', 'animation_3d', 'material', 'texture', 'sprite',
    'ui_sprite', 'image_2d', 'vfx', 'sfx', 'audio_fx',
  ]);
  assert.deepEqual(PERSPECTIVES, ['none', 'top_down', 'side', 'isometric', 'front']);
});

test('previewKindFor defaults by type for all ten types', () => {
  const expected = {
    model_3d: 'placeholder', animation_3d: 'placeholder', material: 'placeholder',
    texture: 'image', sprite: 'image', ui_sprite: 'image', image_2d: 'image',
    vfx: 'placeholder', sfx: 'audio', audio_fx: 'audio',
  };
  for (const [type, kind] of Object.entries(expected)) {
    assert.equal(previewKindFor({ type }), kind, type);
  }
});

test('previewKindFor prefers server content-type, then meta hint, then URL extension', () => {
  assert.equal(previewKindFor({ type: 'animation_3d' }, 'video/mp4; codecs="avc1"'), 'video');
  assert.equal(previewKindFor({ type: 'model_3d' }, 'image/png'), 'image');
  assert.equal(previewKindFor({ type: 'model_3d', meta: { preview_kind: 'video' } }), 'video');
  assert.equal(previewKindFor({ type: 'model_3d', preview_url: '/api/x/preview.mp4' }), 'video');
  assert.equal(previewKindFor({ type: 'vfx', preview_url: '/api/x/preview.webm?dl=1' }), 'video');
  assert.equal(previewKindFor({ type: 'vfx', preview_url: '/api/x/preview.ogg' }), 'audio');
  assert.equal(previewKindFor({ type: 'unknown_type' }), 'placeholder');
});


test('previewKindFor honors preview_content_type and meta.preview_content_type', () => {
  // Backend WAV preview is an SVG waveform: image, not audio.
  assert.equal(
    previewKindFor({ type: 'sfx', preview_url: '/api/assets/1/preview', preview_content_type: 'image/svg+xml' }),
    'image',
  );
  assert.equal(
    previewKindFor({ type: 'sfx', meta: { preview_content_type: 'image/svg+xml' } }),
    'image',
  );
  // A real video preview, declared only via the new field.
  assert.equal(
    previewKindFor({ type: 'vfx', preview_url: '/api/assets/2/preview', preview_content_type: 'video/mp4; codecs="avc1"' }),
    'video',
  );
  assert.equal(
    previewKindFor({ type: 'animation_3d', meta: { preview_content_type: 'video/webm' } }),
    'video',
  );
  // Content type beats meta.preview_kind and URL extension.
  assert.equal(
    previewKindFor({
      type: 'sfx', preview_url: '/x/preview.wav',
      preview_content_type: 'image/svg+xml', meta: { preview_kind: 'audio' },
    }),
    'image',
  );
  // Unknown content types fall through instead of forcing a kind.
  assert.equal(
    previewKindFor({ type: 'sprite', preview_content_type: 'application/octet-stream', preview_url: '/x/a.png' }),
    'image',
  );
  assert.equal(previewContentTypeFor({ preview_content_type: ' Video/MP4 ; codecs=x' }), 'video/mp4');
  assert.equal(previewContentTypeFor({ meta: { preview_content_type: 'audio/wav' } }), 'audio/wav');
  assert.equal(previewContentTypeFor({}), '');
});

test('previewHintKindFor distinguishes hint evidence from the type default', () => {
  // Extensionless /preview for an sfx asset proves nothing: it may be SVG.
  assert.equal(previewHintKindFor({ type: 'sfx', preview_url: '/api/assets/1/preview' }), null);
  assert.equal(previewHintKindFor({ type: 'sfx', preview_url: '/api/assets/1/preview.wav' }), 'audio');
  assert.equal(previewHintKindFor({ type: 'sfx', preview_url: 'data:audio/wav;base64,AA==' }), 'audio');
  assert.equal(previewHintKindFor({ type: 'image_2d', preview_url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E' }), 'image');
  assert.equal(previewHintKindFor({ type: 'vfx', meta: { preview_kind: 'video' } }), 'video');
  assert.equal(previewHintKindFor({ type: 'vfx', preview_content_type: 'video/webm' }), 'video');
  assert.equal(previewHintKindFor({ type: 'model_3d', preview_content_type: 'image/png' }), 'image');
});

test('audioPlaybackUrl never returns an SVG / unproven preview_url', () => {
  const svgPreview = {
    type: 'sfx', preview_url: '/api/assets/1/preview', preview_content_type: 'image/svg+xml',
    original_url: '/api/assets/1/original',
  };
  assert.equal(audioPlaybackUrl(svgPreview), '/api/assets/1/original');
  // No hint at all (extensionless preview): still the original, not the preview.
  assert.equal(
    audioPlaybackUrl({ type: 'sfx', preview_url: '/api/assets/1/preview', original_url: '/api/assets/1/original' }),
    '/api/assets/1/original',
  );
  assert.equal(
    audioPlaybackUrl({ type: 'sfx', meta: { preview_kind: 'image' }, preview_url: '/api/assets/1/preview', original_url: '/api/assets/1/original' }),
    '/api/assets/1/original',
  );
  // Positively-audio previews are used as-is.
  assert.equal(
    audioPlaybackUrl({ type: 'sfx', preview_content_type: 'audio/wav', preview_url: '/api/assets/1/preview', original_url: '/api/assets/1/original' }),
    '/api/assets/1/preview',
  );
  assert.equal(
    audioPlaybackUrl({ type: 'audio_fx', preview_url: 'data:audio/wav;base64,AA==', original_url: '/api/assets/1/original' }),
    'data:audio/wav;base64,AA==',
  );
  assert.equal(
    audioPlaybackUrl({ type: 'audio_fx', preview_url: '/api/assets/1/preview.ogg', original_url: '/api/assets/1/original' }),
    '/api/assets/1/preview.ogg',
  );
  // SVG preview and no original: no playable URL at all.
  assert.equal(
    audioPlaybackUrl({ type: 'sfx', preview_content_type: 'image/svg+xml', preview_url: '/api/assets/1/preview' }),
    '',
  );
});

test('formatBytes handles bytes, KB/MB and invalid input', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(1_500_000), '1.4 MB');
  assert.equal(formatBytes(null), '—');
  assert.equal(formatBytes(-1), '—');
  assert.equal(formatBytes('nope'), '—');
});

test('pack helpers accept a name or an {id, name} object', () => {
  assert.equal(packName('Starter'), 'Starter');
  assert.equal(packName({ id: 'p1', name: 'Starter' }), 'Starter');
  assert.equal(packName({ id: 'p1' }), 'p1');
  assert.equal(packName(null), '—');
  assert.equal(packQueryValue({ id: 'p1', name: 'Starter' }), 'Starter');
});

test('metaEntries sorts keys, formats booleans/arrays and hides preview_kind', () => {
  const entries = metaEntries({
    meta: { loop: true, fps: 30, tags: ['a', 'b'], preview_kind: 'image', missing: null },
  });
  assert.deepEqual(entries, [
    ['fps', '30'],
    ['loop', 'Yes'],
    ['missing', '—'],
    ['tags', 'a, b'],
  ]);
  assert.deepEqual(metaEntries({ meta: { preview_content_type: 'video/mp4', fps: 30 } }), [['fps', '30']]);
  assert.deepEqual(metaEntries({}), []);
  assert.deepEqual(metaEntries({ meta: [] }), []);
});

test('escapeHtml, truncateHash, typeLabel and deterministic waveform', () => {
  assert.equal(escapeHtml('<b>"x"</b>'), '&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
  assert.equal(truncateHash('abcdef0123456789'), 'abcdef012345…');
  assert.equal(typeLabel('model_3d'), '3D Model');
  const a = waveformBars({ id: 'demo-sfx-01' }, 16);
  const b = waveformBars({ id: 'demo-sfx-01' }, 16);
  assert.deepEqual(a, b);
  assert.equal(a.length, 16);
  assert.ok(a.every((h) => h > 0 && h <= 1));
});
