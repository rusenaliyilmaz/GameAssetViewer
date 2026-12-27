// Preview / card HTML generation, extracted from app.js so the exact
// markup the app renders can be tested at the app level (Node, no DOM
// needed) instead of only testing the pure helpers in assets.js.
// app.js passes already-resolved URLs (api.previewUrlFor /
// api.originalUrlFor, which fall back to the contract endpoints) and
// the configured apiBase for thumbnails.

import { resolveAssetUrl } from './api.js';
import { detectModelFormat, MODEL_FORMAT_LABELS, shouldUse3DViewer } from './model3d.js';
import {
  AUDIO_TYPES, PERSPECTIVE_LABELS, assetExtension, escapeHtml, formatBytes,
  packName, previewAlt, previewHintKindFor, previewKindFor, typeLabel,
  waveformBars,
} from './assets.js';

export function iconFor(type) {
  // Simple, dependency-free SVG glyphs per category.
  const paths = {
    model_3d: '<path d="M12 2 21 7v10l-9 5-9-5V7l9-5Z"/><path d="M3 7l9 5 9-5M12 12v10"/>',
    animation_3d: '<path d="M4 4h16v16H4z"/><path d="M10 9l5 3-5 3V9Z"/>',
    material: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 12h18M12 3v18"/>',
    texture: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
    sprite: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 12h18M12 3v18"/>',
    ui_sprite: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M13 10h4"/>',
    image_2d: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M4 18l5-5 3 3 4-4 4 4"/>',
    vfx: '<path d="M12 3l2 5 5 1-4 4 1 6-4-3-4 3 1-6-4-4 5-1 2-5Z"/>',
    sfx: '<path d="M4 10v4h4l5 4V6l-5 4H4Z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
    audio_fx: '<path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2.5"/><circle cx="17" cy="16" r="2.5"/>',
  };
  return (
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ` +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[type] || paths.image_2d}</svg>`
  );
}

export function waveformHtml(asset, bars = 28) {
  const heights = waveformBars(asset, bars);
  return (
    `<div class="waveform" aria-hidden="true">` +
    heights.map((h) => `<span style="height:${Math.round(h * 100)}%"></span>`).join('') +
    `</div>`
  );
}

export function placeholderHtml(asset, { large = false } = {}) {
  const ext = assetExtension(asset);
  return (
    `<div class="placeholder-preview ${large ? 'is-large' : ''}" data-kind="placeholder">` +
    `<span class="placeholder-icon">${iconFor(asset.type)}</span>` +
    `<span class="placeholder-label">${escapeHtml(typeLabel(asset.type))}</span>` +
    (ext ? `<span class="placeholder-ext">.${escapeHtml(ext)}</span>` : '') +
    (large
      ? `<p class="placeholder-note">No renderable preview is available for this type. ` +
        `Open the original file to inspect it in its native tool.</p>`
      : '') +
    `</div>`
  );
}

export function thumbHtml(asset, apiBase = '', { allowModelThumbnails = true } = {}) {
  // Audio cards always use the waveform thumbnail: cards never play
  // audio, and this keeps an SVG waveform preview (image/*) from ever
  // being treated as an audio source in the results grid.
  if (AUDIO_TYPES.has(asset?.type)) {
    return `<div class="thumb-audio" data-kind="audio">${waveformHtml(asset, 20)}` +
      `<span class="thumb-audio-label">${iconFor('sfx')}${escapeHtml(typeLabel(asset.type))}</span></div>`;
  }
  const modelThumb = allowModelThumbnails ? modelThumbnailHtml(asset, apiBase) : '';
  if (modelThumb) return modelThumb;
  const kind = previewKindFor(asset);
  if (kind === 'image' && asset.preview_url) {
    return `<img class="thumb" src="${escapeHtml(resolveAssetUrl(asset.preview_url, apiBase))}" ` +
      `alt="${escapeHtml(previewAlt(asset))}" loading="lazy" data-preview-media data-fallback-kind="placeholder">`;
  }
  if (kind === 'audio' && asset.preview_url) {
    // Non-audio types whose preview is positively hinted as audio
    // (e.g. a .ogg preview for a vfx asset): waveform thumbnail.
    return `<div class="thumb-audio" data-kind="audio">${waveformHtml(asset, 20)}` +
      `<span class="thumb-audio-label">${iconFor('sfx')}${escapeHtml(typeLabel(asset.type))}</span></div>`;
  }
  if (kind === 'video' && asset.preview_url) {
    return `<video class="thumb" muted preload="metadata" playsinline ` +
      `src="${escapeHtml(resolveAssetUrl(asset.preview_url, apiBase))}" ` +
      `data-preview-media data-fallback-kind="placeholder"></video>`;
  }
  return placeholderHtml(asset);
}

function cardOriginalUrl(asset, apiBase) {
  const resolved = resolveAssetUrl(asset?.original_url, apiBase);
  if (resolved) return resolved;
  if (!asset?.id) return '';
  return resolveAssetUrl(`/api/assets/${encodeURIComponent(asset.id)}/original`, apiBase);
}

/** A static, asynchronously rendered thumbnail for a supported 3D card. */
export function modelThumbnailHtml(asset, apiBase = '') {
  const originalUrl = cardOriginalUrl(asset, apiBase);
  if (!originalUrl || !shouldUse3DViewer(asset, originalUrl)) return '';
  const format = detectModelFormat(asset, originalUrl);
  if (!format) return '';
  return (
    `<div class="model-thumb" data-model-thumbnail data-model-format="${escapeHtml(format)}">` +
    `<div class="model-thumb-placeholder" data-model-thumbnail-placeholder>${placeholderHtml(asset)}</div>` +
    `<img class="thumb model-thumb-image" alt="${escapeHtml(previewAlt(asset))}" hidden ` +
    `data-model-thumbnail-image>` +
    `<span class="model-thumb-status" data-model-thumbnail-status role="status">Rendering 3D preview…</span>` +
    `</div>`
  );
}

/**
 * Detail-only 3D viewer shell. The actual WebGL scene is mounted by
 * src/viewer3d.js (mountModelViewer) from app.js; this only emits the
 * accessible container, loading status and error fallback. Result
 * cards use the separate shared thumbnail renderer in
 * model-thumbnails.js; they never mount this interactive viewer.
 */
export function modelViewerHtml(asset, originalUrl) {
  const format = detectModelFormat(asset, originalUrl);
  const label = MODEL_FORMAT_LABELS[format] || '3D model';
  return (
    `<div class="preview preview-3d" data-model-viewer data-model-format="${escapeHtml(format || '')}" ` +
    `data-model-url="${escapeHtml(originalUrl || '')}" role="region" aria-label="3D preview of ${escapeHtml(asset?.name || 'asset')}">` +
    `<div class="model-viewer-canvas" data-model-canvas></div>` +
    `<p class="model-viewer-status" data-model-status role="status">Loading ${escapeHtml(label)} preview…</p>` +
    `<p class="model-viewer-hint">Drag to orbit · Scroll to zoom · Right-drag to pan</p>` +
    `<p class="preview-note model-viewer-error" hidden data-model-error></p>` +
    `</div>`
  );
}

/**
 * Detail preview. `originalUrl` / `previewUrl` are resolved URLs (with
 * contract-endpoint fallbacks already applied by the caller).
 *
 * Audio types are handled before the generic kind switch: playback
 * uses `previewUrl` only when hint evidence proves the preview is
 * audio (audio/* content type, meta.preview_kind "audio", audio
 * extension, data:audio/); otherwise it uses `originalUrl` (the
 * /original endpoint streams the original bytes with the correct
 * content type). An SVG waveform preview (image/*, e.g. a backend
 * WAV preview) is therefore never sent to <audio>, and when neither
 * URL is usable no <audio> element is emitted at all -- the waveform
 * and figcaption remain. Non-audio assets use previewUrl as an
 * <img> / <video> only when previewKindFor says it is that kind.
 */
export function previewHtml(asset, originalUrl, previewUrl) {
  const notice = `<p class="preview-note" hidden data-preview-note>Preview could not be loaded — showing a placeholder instead.</p>`;
  if (AUDIO_TYPES.has(asset?.type)) {
    const audioSrc =
      previewHintKindFor(asset) === 'audio' && previewUrl ? previewUrl : originalUrl || '';
    return (
      `<figure class="preview preview-audio">` +
      (audioSrc
        ? `<audio controls preload="metadata" src="${escapeHtml(audioSrc)}" ` +
          `data-preview-media data-fallback-kind="placeholder"></audio>`
        : '') +
      waveformHtml(asset, 48) +
      `<figcaption>Audio preview${asset.meta?.loop ? ' · loops' : ''}${asset.meta?.duration_seconds ? ` · ${escapeHtml(String(asset.meta.duration_seconds))}s` : ''}</figcaption>` +
      `</figure>`
    );
  }
  if (originalUrl && shouldUse3DViewer(asset, originalUrl)) {
    // Real 3D preview (GLB/glTF/FBX/OBJ via Three.js). A positively
    // hinted rendered preview (video/image/audio) wins instead --
    // shouldUse3DViewer already excludes those.
    return modelViewerHtml(asset, originalUrl);
  }
  const kind = previewKindFor(asset);
  if (kind === 'audio' && previewUrl) {
    // Non-audio type with a positively hinted audio preview: play the
    // preview itself (hint evidence is what made kind === 'audio').
    return (
      `<figure class="preview preview-audio">` +
      `<audio controls preload="metadata" src="${escapeHtml(previewUrl)}" ` +
      `data-preview-media data-fallback-kind="placeholder"></audio>` +
      waveformHtml(asset, 48) +
      `<figcaption>Audio preview</figcaption></figure>`
    );
  }
  if (kind === 'image' && previewUrl) {
    return (
      `<figure class="preview preview-image">` +
      `<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(previewAlt(asset))}" ` +
      `data-preview-media data-fallback-kind="placeholder">${notice}</figure>`
    );
  }
  if (kind === 'video' && previewUrl) {
    return (
      `<figure class="preview preview-video">` +
      `<video controls preload="metadata" src="${escapeHtml(previewUrl)}" ` +
      `data-preview-media data-fallback-kind="placeholder"></video>${notice}</figure>`
    );
  }
  return `<div class="preview">${placeholderHtml(asset, { large: true })}</div>`;
}

export function cardHtml(asset, apiBase = '', options = {}) {
  const kind = previewKindFor(asset);
  const tags = Array.isArray(asset.tags) ? asset.tags.slice(0, 3) : [];
  return (
    `<article class="card" data-asset-id="${escapeHtml(asset.id)}">` +
    `<button type="button" class="card-media" data-open-asset="${escapeHtml(asset.id)}" ` +
    `aria-label="Open details for ${escapeHtml(asset.name)}">` +
    `${thumbHtml(asset, apiBase, options)}` +
    (asset.available === false ? '<span class="badge library-offline">Offline</span>' : '') +
    `<span class="badge badge-kind" data-kind="${kind}">${escapeHtml(typeLabel(asset.type))}</span>` +
    `</button>` +
    `<div class="card-body">` +
    `<button type="button" class="card-title" data-open-asset="${escapeHtml(asset.id)}">${escapeHtml(asset.name)}</button>` +
    (asset.description
      ? `<p class="card-desc">${escapeHtml(asset.description)}</p>`
      : `<p class="card-desc muted">No description.</p>`) +
    `<dl class="card-meta">` +
    `<div><dt>Creator</dt><dd>${escapeHtml(asset.creator || '—')}</dd></div>` +
    `<div><dt>Pack</dt><dd>${escapeHtml(packName(asset.pack))}</dd></div>` +
    `<div><dt>Size</dt><dd>${formatBytes(asset.size_bytes)}</dd></div>` +
    `<div><dt>Perspective</dt><dd>${escapeHtml(PERSPECTIVE_LABELS[asset.perspective] || asset.perspective || '—')}</dd></div>` +
    `</dl>` +
    (tags.length
      ? `<ul class="tags">${tags.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`
      : '') +
    `</div></article>`
  );
}
