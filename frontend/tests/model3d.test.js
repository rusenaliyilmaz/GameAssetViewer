import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  detectModelFormat, isModel3DFormat, modelFormatFromUrl, modelLoaderName,
  normalizeModelFormat, shouldUse3DViewer,
} from '../src/model3d.js';
import { modelViewerHtml, previewHtml, thumbHtml } from '../src/preview.js';
import { DEMO_ASSETS } from '../src/demo.js';

const asset = (overrides = {}) => ({
  id: 'm-1', name: 'Knight', type: 'model_3d', description: '', style: '', creator: '',
  engine: '', perspective: 'none', size_bytes: 1, pack: '', tags: [], meta: {},
  content_hash: 'h', preview_url: '/api/assets/m-1/preview',
  original_url: '/api/assets/m-1/original', ...overrides,
});

test('normalizeModelFormat accepts extensions, MIME types and descriptive values', () => {
  assert.equal(normalizeModelFormat('glb'), 'glb');
  assert.equal(normalizeModelFormat('.GLB'), 'glb');
  assert.equal(normalizeModelFormat('glTF'), 'gltf');
  assert.equal(normalizeModelFormat('model/gltf-binary'), 'glb');
  assert.equal(normalizeModelFormat('model/gltf+json'), 'gltf');
  assert.equal(normalizeModelFormat('model/gltf-binary; charset=utf-8'), 'glb');
  assert.equal(normalizeModelFormat('model/gltf+json; charset=utf-8'), 'gltf');
  assert.equal(normalizeModelFormat('FBX'), 'fbx');
  assert.equal(normalizeModelFormat('wavefront obj'), 'obj');
  assert.equal(normalizeModelFormat('GLB (binary glTF)'), 'glb');
  assert.equal(normalizeModelFormat('png'), null);
  assert.equal(normalizeModelFormat('application/octet-stream'), null);
  assert.equal(normalizeModelFormat(''), null);
  assert.equal(normalizeModelFormat(null), null);
  assert.equal(normalizeModelFormat(42), null);
});

test('modelFormatFromUrl uses only the file extension (query/hash ignored)', () => {
  assert.equal(modelFormatFromUrl('https://cdn.example/models/knight.GLB?v=2'), 'glb');
  assert.equal(modelFormatFromUrl('/files/hero.fbx#top'), 'fbx');
  assert.equal(modelFormatFromUrl('/files/prop.obj'), 'obj');
  assert.equal(modelFormatFromUrl('/files/scene.gltf'), 'gltf');
  assert.equal(modelFormatFromUrl('/api/assets/1/original'), null);
  assert.equal(modelFormatFromUrl('/api/assets/1/preview.png'), null);
  assert.equal(modelFormatFromUrl('data:model/gltf-binary;base64,AA=='), null);
  assert.equal(modelFormatFromUrl(''), null);
});

test('detectModelFormat prefers meta.format, then extension, then original URL', () => {
  // meta.format beats a contradictory URL extension.
  assert.equal(detectModelFormat(asset({ meta: { format: 'fbx' }, original_url: '/files/a.glb' })), 'fbx');
  assert.equal(detectModelFormat(asset({ meta: { format: '.GLB' } })), 'glb');
  assert.equal(detectModelFormat(asset({ meta: { extension: 'obj' } })), 'obj');
  assert.equal(detectModelFormat(asset({ meta: { format: 'png' }, original_url: '/files/a.fbx' })), 'fbx');
  // Resolved originalUrl argument beats asset.original_url.
  assert.equal(detectModelFormat(asset({ original_url: '/files/a.glb' }), 'http://h/files/a.obj'), 'obj');
  // preview_url is only a last resort, and only for 3D formats.
  assert.equal(detectModelFormat(asset({ preview_url: '/files/a.gltf' })), 'gltf');
  assert.equal(detectModelFormat(asset({ preview_url: '/files/a.png' })), null);
  assert.equal(detectModelFormat(asset()), null);
});

test('isModel3DFormat / modelLoaderName map formats to Three.js loaders', () => {
  assert.equal(isModel3DFormat('glb'), true);
  assert.equal(isModel3DFormat('OBJ'), true);
  assert.equal(isModel3DFormat('stl'), false);
  assert.equal(modelLoaderName('glb'), 'GLTFLoader');
  assert.equal(modelLoaderName('gltf'), 'GLTFLoader');
  assert.equal(modelLoaderName('fbx'), 'FBXLoader');
  assert.equal(modelLoaderName('obj'), 'OBJLoader');
  assert.equal(modelLoaderName('png'), null);
});

test('shouldUse3DViewer requires a format and no positively-hinted rendered preview', () => {
  assert.equal(shouldUse3DViewer(asset({ meta: { format: 'glb' } })), true);
  assert.equal(shouldUse3DViewer(asset({ original_url: '/files/a.obj' })), true);
  assert.equal(shouldUse3DViewer(asset()), false);
  // A rendered video/image preview wins over the 3D viewer.
  assert.equal(shouldUse3DViewer(asset({ meta: { format: 'glb', preview_kind: 'video' } })), false);
  assert.equal(shouldUse3DViewer(asset({
    meta: { format: 'glb' }, preview_content_type: 'image/png',
  })), false);
  assert.equal(shouldUse3DViewer(asset({
    meta: { format: 'glb' }, preview_url: '/api/assets/m-1/preview.mp4',
  })), false);
  assert.equal(shouldUse3DViewer(asset({
    meta: { format: 'glb' }, preview_content_type: 'image/svg+xml',
  })), true, 'SVG placeholders must not suppress a real 3D model');
  assert.equal(shouldUse3DViewer(asset({
    meta: { format: 'glb', preview_kind: 'placeholder' }, preview_content_type: 'image/svg+xml',
  })), true);
});

test('detail preview renders a 3D viewer shell for GLB/FBX/OBJ and keeps Open-original out of the shell', () => {
  for (const [meta, expected] of [[{ format: 'glb' }, 'glb'], [{ format: 'fbx' }, 'fbx'], [{ format: 'obj' }, 'obj']]) {
    const html = previewHtml(asset({ meta }), '/api/assets/m-1/original', '/api/assets/m-1/preview');
    assert.match(html, /data-model-viewer/, JSON.stringify(meta));
    assert.match(html, new RegExp(`data-model-format="${expected}"`));
    assert.match(html, /data-model-canvas/);
    assert.match(html, /data-model-status/);
    assert.match(html, /data-model-error/);
    assert.match(html, /Loading/);
    assert.doesNotMatch(html, /<img|<video|<audio/);
  }
  // URL extension alone is enough when meta has no format.
  assert.match(previewHtml(asset({ original_url: '/files/hero.gltf' }), '/files/hero.gltf', ''),
    /data-model-format="gltf"/);
  // A video hint still renders <video>, not the 3D viewer.
  const video = previewHtml(asset({ meta: { format: 'glb', preview_kind: 'video' } }),
    '/api/assets/m-1/original', '/api/assets/m-1/preview');
  assert.match(video, /<video controls/);
  assert.doesNotMatch(video, /data-model-viewer/);
  // Demo GLB/FBX assets use the viewer; non-3D demo assets do not.
  for (const id of ['demo-model-01', 'demo-anim-01']) {
    const a = DEMO_ASSETS.find((x) => x.id === id);
    assert.match(previewHtml(a, a.original_url, a.preview_url), /data-model-viewer/, id);
  }
  const mat = DEMO_ASSETS.find((x) => x.id === 'demo-mat-01');
  assert.match(previewHtml(mat, mat.original_url, mat.preview_url), /placeholder-preview/);
});

test('modelViewerHtml escapes the URL and reports the format label', () => {
  const html = modelViewerHtml(asset({ meta: { format: 'fbx' } }), 'http://h/a.fbx?x=1&y=2');
  assert.match(html, /data-model-url="http:\/\/h\/a\.fbx\?x=1&amp;y=2"/);
  assert.match(html, /FBX/);
  assert.match(html, /aria-label="3D preview of Knight"/);
});

test('result cards never embed a 3D viewer (no WebGL context per card)', () => {
  for (const a of DEMO_ASSETS) {
    assert.doesNotMatch(thumbHtml(a, ''), /data-model-viewer|<canvas/, a.id);
  }
});

test('OBJ fixture is a small valid cube (8 vertices, 6 quad faces)', () => {
  const text = readFileSync(fileURLToPath(new URL('./fixtures/cube.obj', import.meta.url)), 'utf8');
  const vertices = text.split('\n').filter((line) => line.startsWith('v '));
  const faces = text.split('\n').filter((line) => line.startsWith('f '));
  assert.equal(vertices.length, 8);
  assert.equal(faces.length, 6);
  assert.ok(faces.every((line) => line.trim().split(/\s+/).length === 5));
  assert.equal(modelFormatFromUrl('https://example.test/fixtures/cube.obj'), 'obj');
  assert.equal(detectModelFormat(asset({ original_url: 'https://example.test/fixtures/cube.obj' })), 'obj');
});
