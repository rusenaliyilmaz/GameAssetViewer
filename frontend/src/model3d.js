// Pure 3D-format detection for detail previews. No DOM / Three.js /
// network access, so this module is unit-testable with node:test and
// can be used by both the HTML builder (src/preview.js) and the
// runtime viewer (src/viewer3d.js) without duplicating the rules.
//
// Detection precedence (first hit wins):
//   1. meta.format            (e.g. "glb", "FBX", ".gltf")
//   2. meta.extension         (e.g. "obj")
//   3. meta.file_format / meta.original_format / top-level format
//   4. original URL extension (the resolved URL passed in, then
//      asset.original_url)   -- the URL the loader will fetch
//   5. preview_url extension  (last resort; only counts when it is
//      itself a 3D format, so a .png/.mp4 preview never misfires)
//
// A recognised format alone does NOT force a 3D preview: if the
// backend positively hinted an image/video/audio preview
// (previewHintKindFor), that rendered preview wins. See
// shouldUse3DViewer(). Result cards use the same detection to choose
// the shared static thumbnail renderer rather than the detail viewer.

import { previewContentTypeFor, previewHintKindFor } from './assets.js';

export const MODEL_3D_FORMATS = ['glb', 'gltf', 'fbx', 'obj'];

export const MODEL_FORMAT_LABELS = {
  glb: 'GLB (binary glTF)',
  gltf: 'glTF',
  fbx: 'FBX',
  obj: 'OBJ (Wavefront)',
};

/** Three.js loader class name used for each format. */
export const MODEL_FORMAT_LOADERS = {
  glb: 'GLTFLoader',
  gltf: 'GLTFLoader',
  fbx: 'FBXLoader',
  obj: 'OBJLoader',
};

const FORMAT_TOKENS = [
  ['glb', 'glb'],
  ['gltf', 'gltf'],
  ['fbx', 'fbx'],
  ['obj', 'obj'],
  ['wavefront', 'obj'],
];

/**
 * Normalise any format-ish value to 'glb' | 'gltf' | 'fbx' | 'obj',
 * or null. Accepts ".GLB", "glTF", "model/gltf-binary",
 * "model/gltf+json", parameterized MIME values, "GLB (binary glTF)",
 * "wavefront obj", …
 * Generic types such as "application/octet-stream" return null.
 */
export function normalizeModelFormat(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  // MIME forms carry the format after the subtype slash.
  const subtype = (text.includes('/') ? text.split('/').pop() : text)
    .split(';', 1)[0]
    .trim();
  if (subtype === 'gltf-binary') return 'glb';
  if (subtype === 'gltf+json') return 'gltf';
  // A bare token or extension wins over descriptive text ("glb (binary…)").
  const firstToken = subtype.replace(/^\./, '').split(/[^a-z0-9]+/, 1)[0];
  if (MODEL_3D_FORMATS.includes(firstToken)) return firstToken;
  for (const [needle, format] of FORMAT_TOKENS) {
    if (subtype.includes(needle)) return format;
  }
  return null;
}

/** Format from a URL's file extension, or null (data:/blob: → null). */
export function modelFormatFromUrl(url) {
  if (typeof url !== 'string' || !url || url.startsWith('data:') || url.startsWith('blob:')) {
    return null;
  }
  const clean = url.split(/[?#]/, 1)[0];
  const base = clean.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return normalizeModelFormat(base.slice(dot + 1));
}

export function isModel3DFormat(format) {
  return MODEL_3D_FORMATS.includes(normalizeModelFormat(format));
}

export function modelLoaderName(format) {
  return MODEL_FORMAT_LOADERS[normalizeModelFormat(format)] || null;
}

function firstFormat(values) {
  for (const value of values) {
    const format = normalizeModelFormat(value);
    if (format) return format;
  }
  return null;
}

/**
 * Detect the 3D format for an asset, or null. `originalUrl` is the
 * resolved URL the detail view will fetch (may be '' when the caller
 * only has the raw asset); asset.original_url is used as a fallback.
 */
export function detectModelFormat(asset, originalUrl = '') {
  const meta = asset?.meta && typeof asset.meta === 'object' && !Array.isArray(asset.meta)
    ? asset.meta
    : {};
  const fromMeta = firstFormat([
    meta.format,
    meta.extension,
    meta.file_format,
    meta.fileFormat,
    meta.original_format,
    asset?.format,
    asset?.extension,
  ]);
  if (fromMeta) return fromMeta;
  if (originalUrl) {
    const fromUrl = modelFormatFromUrl(originalUrl);
    if (fromUrl) return fromUrl;
  }
  const fromAssetUrl = modelFormatFromUrl(asset?.original_url);
  if (fromAssetUrl) return fromAssetUrl;
  return modelFormatFromUrl(asset?.preview_url);
}

/**
 * Whether the detail view should render a live 3D viewer instead of
 * an image/video/audio/placeholder preview: a 3D format is detected
 * AND the backend did not positively hint a rendered preview kind.
 */
export function shouldUse3DViewer(asset, originalUrl = '') {
  if (!detectModelFormat(asset, originalUrl)) return false;
  const hinted = previewHintKindFor(asset);
  // Backend placeholders are SVG even when the original is a 3D model.
  // They are not a rendered preview and must not suppress the viewer.
  if (hinted === 'placeholder') return true;
  if (hinted === 'image' && previewContentTypeFor(asset) === 'image/svg+xml') return true;
  return hinted === null;
}
