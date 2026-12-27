// Pure asset helpers: type catalogue, preview-kind resolution, formatting.
// No DOM / network access, so this module is unit-testable with node:test.

export const ASSET_TYPES = [
  'model_3d',
  'animation_3d',
  'material',
  'texture',
  'sprite',
  'ui_sprite',
  'image_2d',
  'vfx',
  'sfx',
  'audio_fx',
];

export const ASSET_TYPE_LABELS = {
  model_3d: '3D Model',
  animation_3d: '3D Animation',
  material: 'Material',
  texture: 'Texture',
  sprite: 'Sprite',
  ui_sprite: 'UI Sprite',
  image_2d: '2D Image',
  vfx: 'VFX',
  sfx: 'SFX',
  audio_fx: 'Audio FX',
};

export const PERSPECTIVES = ['none', 'top_down', 'side', 'isometric', 'front'];

export const PERSPECTIVE_LABELS = {
  none: 'None (non-2D)',
  top_down: 'Top-down',
  side: 'Side view',
  isometric: 'Isometric',
  front: 'Front view',
};

export const IMAGE_TYPES = new Set(['image_2d', 'texture', 'sprite', 'ui_sprite']);
export const AUDIO_TYPES = new Set(['sfx', 'audio_fx']);
export const PLACEHOLDER_TYPES = new Set(['model_3d', 'animation_3d', 'material', 'vfx']);
export const PREVIEW_KINDS = new Set(['image', 'audio', 'video', 'placeholder']);

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp']);

export function typeLabel(type) {
  return ASSET_TYPE_LABELS[type] || String(type || 'Unknown').replace(/_/g, ' ');
}

export function perspectiveLabel(value) {
  return PERSPECTIVE_LABELS[value] || String(value || '—');
}

function extensionOf(url) {
  if (typeof url !== 'string' || !url || url.startsWith('data:')) return '';
  const clean = url.split(/[?#]/, 1)[0];
  const base = clean.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function kindFromExtension(ext) {
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  return null;
}

function kindFromContentType(contentType) {
  const ct = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('video/')) return 'video';
  return null;
}

function kindFromDataUri(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const mime = url.slice('data:'.length).split(/[,;]/, 1)[0].trim().toLowerCase();
  return kindFromContentType(mime);
}

/**
 * The backend-supplied preview content type, if any. Accepts an explicit
 * argument (e.g. a fetch Response content-type), a top-level
 * `preview_content_type` on the asset JSON, and the same key inside
 * `meta`. Returns '' when the backend supplies no hint -- callers must
 * not guess the preview kind from the extensionless `/preview` URL.
 */
export function previewContentTypeFor(asset, explicit = '') {
  const candidates = [
    explicit,
    asset?.preview_content_type,
    asset?.meta?.preview_content_type,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.split(';', 1)[0].trim().toLowerCase();
    }
  }
  return '';
}

/**
 * Kind evidence from an explicit hint only: a content type (explicit,
 * `preview_content_type` or `meta.preview_content_type`), then
 * `meta.preview_kind`, then a data-URI MIME or a preview_url extension.
 * Returns null when there is no such evidence. Crucially, the asset-type
 * default is NOT evidence: an extensionless `/api/assets/{id}/preview`
 * URL for an `sfx` asset may be an SVG waveform, not audio bytes, so
 * type alone must never prove that `preview_url` is playable audio.
 */
export function previewHintKindFor(asset, contentType = '') {
  const fromContentType = kindFromContentType(previewContentTypeFor(asset, contentType));
  if (fromContentType) return fromContentType;

  const hinted = String(asset?.meta?.preview_kind || '').trim().toLowerCase();
  if (PREVIEW_KINDS.has(hinted)) return hinted;

  const fromDataUri = kindFromDataUri(asset?.preview_url);
  if (fromDataUri) return fromDataUri;

  return kindFromExtension(extensionOf(asset?.preview_url));
}

/**
 * Decide how to render `preview_url` itself.
 * Priority: content type (explicit argument, `preview_content_type`,
 * `meta.preview_content_type`) > `meta.preview_kind` > data-URI MIME /
 * preview_url extension > asset-type default. This keeps the UI correct
 * when the backend serves e.g. a rendered .mp4 / video/* preview for an
 * animation_3d asset, or an SVG waveform (image/svg+xml) for an sfx
 * asset, even though the type defaults are placeholder / audio.
 */
export function previewKindFor(asset, contentType = '') {
  const hinted = previewHintKindFor(asset, contentType);
  if (hinted) return hinted;

  if (IMAGE_TYPES.has(asset?.type)) return 'image';
  if (AUDIO_TYPES.has(asset?.type)) return 'audio';
  if (PLACEHOLDER_TYPES.has(asset?.type)) return 'placeholder';
  return 'placeholder';
}

/**
 * Raw (unresolved) URL to put in an <audio> element for this asset, or
 * '' when no URL is positively known to be audio. A preview_url is only
 * used when hint evidence proves it is audio (audio/* content type,
 * `meta.preview_kind: "audio"`, an audio extension, or a data:audio/
 * URI). Otherwise the original_url is used: the /original endpoint
 * streams the original bytes with the correct content type, whereas a
 * backend WAV preview may be an SVG waveform that must never be sent
 * to <audio>. Callers that have a fallback /original endpoint URL for
 * a missing original_url may use that when this returns ''.
 */
export function audioPlaybackUrl(asset) {
  if (previewHintKindFor(asset) === 'audio' && asset?.preview_url) {
    return asset.preview_url;
  }
  return asset?.original_url || '';
}

export function formatBytes(value) {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = n / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

/** Pack may be a name string or { id, name } (API_CONTRACT.md). */
export function packName(pack) {
  if (!pack) return '—';
  if (typeof pack === 'string') return pack;
  return pack.name || pack.id || '—';
}

/** Value to send back as the `pack` query parameter. */
export function packQueryValue(pack) {
  if (!pack) return '';
  if (typeof pack === 'string') return pack;
  return pack.name || pack.id || '';
}

export function assetExtension(asset) {
  const fromMeta = asset?.meta?.extension || asset?.meta?.format;
  if (fromMeta) return String(fromMeta).replace(/^\./, '').toLowerCase();
  return extensionOf(asset?.original_url) || extensionOf(asset?.preview_url) || '';
}

export function truncateHash(hash, length = 12) {
  if (!hash) return '—';
  const text = String(hash);
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

/** Sorted, human-readable [label, value] pairs from free-form `meta`. */
export function metaEntries(asset) {
  const meta = asset?.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return [];
  return Object.keys(meta)
    .filter((key) => key !== 'preview_kind' && key !== 'preview_content_type')
    .sort((a, b) => a.localeCompare(b))
    .map((key) => [key, formatMetaValue(meta[key])]);
}

function formatMetaValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ') || '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Deterministic pseudo-random waveform heights (0..1) derived from the id. */
export function waveformBars(asset, count = 32) {
  const seedText = String(asset?.id || asset?.name || 'asset');
  let seed = 2166136261;
  for (const char of seedText) {
    seed ^= char.charCodeAt(0);
    seed = Math.imul(seed, 16777619);
  }
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    const wave = 0.35 + 0.65 * Math.abs(Math.sin(i / 3.2));
    bars.push(Math.min(1, Math.max(0.12, (seed % 100) / 100 * wave)));
  }
  return bars;
}

export function previewAlt(asset) {
  return asset?.name ? `Preview of ${asset.name}` : 'Asset preview';
}
