// AssetIndexer frontend: dependency-light, framework-free UI.
// Talks only to the API contract (facets / assets / asset detail) and
// renders search, classic filters, result cards and a detail dialog
// with type-appropriate previews. See README.md for config.

import { initLibraryFolders } from './library-folders.js';
import { createApiClient, resolveApiBase, resolveAssetUrl } from './api.js';
import { PERSPECTIVE_LABELS, escapeHtml, formatBytes, metaEntries, packName, typeLabel } from './assets.js';
import { cardHtml, placeholderHtml, previewHtml } from './preview.js';
import { mountModelThumbnails } from './model-thumbnails.js';
import { mountModelViewer } from './viewer3d.js';
import { populateSelect } from './selects.js';
import {
  activeFilterCount, clearFilters, DEFAULT_FILTERS,
  filtersFromSearchParams, filtersToSearchString, hasActiveFilters, normalizeFilters,
} from './filters.js';
import { demoFacets, getDemoAsset, searchDemoAssets } from './demo.js';
import { normalizeFacets } from './facets.js';

const PAGE_SIZE = 24;
const SEARCH_DEBOUNCE_MS = 250;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const initialParams = new URLSearchParams(location.search);
const state = {
  apiBase: resolveApiBase(undefined, location.search),
  demoMode: initialParams.get('demo') === '1',
  filters: filtersFromSearchParams(initialParams),
  facets: null,
  facetsError: null,
  assets: [],
  total: 0,
  loading: true,
  loadingMore: false,
  error: null,
  detail: null,
  detailId: null,
  detailLoading: false,
  detailError: null,
  lastTrigger: null,
  requestSeq: 0,
};

const api = createApiClient({ apiBase: state.apiBase });

// At most one interactive detail viewer exists at a time.
let modelViewer = null;
let modelThumbnails = null;
function disposeModelViewer() {
  if (modelViewer) {
    modelViewer.dispose();
    modelViewer = null;
  }
}
function disposeModelThumbnails() {
  if (modelThumbnails) {
    modelThumbnails.dispose();
    modelThumbnails = null;
  }
}

/* ------------------------------------------------------------------ */
/* URL sync                                                            */
/* ------------------------------------------------------------------ */

function syncUrl() {
  const extra = {};
  if (state.demoMode) extra.demo = '1';
  if (state.apiBase) extra.api = state.apiBase;
  history.replaceState(null, '', filtersToSearchString(state.filters, extra) || location.pathname);
}

/* ------------------------------------------------------------------ */
/* Filter panel                                                        */
/* ------------------------------------------------------------------ */

function renderFacets() {
  const facets = state.facets ?? normalizeFacets({});
  populateSelect($('#filter-type'), facets.types, 'All types', state.filters.type);
  populateSelect($('#filter-style'), facets.styles, 'All styles', state.filters.style);
  populateSelect($('#filter-creator'), facets.creators, 'All creators', state.filters.creator);
  populateSelect($('#filter-engine'), facets.engines, 'All engines', state.filters.engine);
  populateSelect(
    $('#filter-perspective'),
    facets.perspectives.map((o) => ({ ...o, label: PERSPECTIVE_LABELS[o.value] || o.label })),
    'All perspectives',
    state.filters.perspective,
  );
  populateSelect($('#filter-pack'), facets.packs, 'All packs', state.filters.pack);
  $('#filter-q').value = state.filters.q;
  $('#filter-min-size').value = state.filters.min_size;
  $('#filter-max-size').value = state.filters.max_size;
  $('#demo-toggle').checked = state.demoMode;
  $('#mode-label').textContent = state.demoMode ? 'Demo data' : 'Live API';
  renderChips();
}

function renderChips() {
  const container = $('#active-filters');
  const entries = [];
  const add = (field, label, value) => {
    if (value !== '') entries.push({ field, label, value });
  };
  const f = state.filters;
  add('type', 'Type', f.type ? typeLabel(f.type) : '');
  add('style', 'Style', f.style);
  add('creator', 'Creator', f.creator);
  add('engine', 'Engine', f.engine);
  add('perspective', 'Perspective', f.perspective ? PERSPECTIVE_LABELS[f.perspective] || f.perspective : '');
  add('pack', 'Pack', f.pack);
  add('min_size', 'Min size', f.min_size ? formatBytes(Number(f.min_size)) : '');
  add('max_size', 'Max size', f.max_size ? formatBytes(Number(f.max_size)) : '');
  container.innerHTML = entries
    .map(
      (entry) =>
        `<button type="button" class="chip" data-clear-filter="${entry.field}" aria-label="Remove ${entry.label} filter: ${escapeHtml(entry.value)}">` +
        `${escapeHtml(entry.label)}: ${escapeHtml(entry.value)} <span aria-hidden="true">×</span></button>`,
    )
    .join('');
  container.hidden = entries.length === 0;
  $('#clear-filters').hidden = !hasActiveFilters(f);
  $('#filter-count').textContent = activeFilterCount(f) || '';
}

/* ------------------------------------------------------------------ */
/* Preview rendering                                                   */
/* ------------------------------------------------------------------ */

function attachPreviewFallbacks(root) {
  $$('[data-preview-media]', root).forEach((media) => {
    media.addEventListener('error', () => {
      const figure = media.closest('figure, .card-media, .preview') || media.parentElement;
      const assetEl = media.closest('[data-asset-id]');
      const asset = state.assets.find((a) => a.id === assetEl?.dataset.assetId) || state.detail;
      if (!asset) return;
      const replacement = document.createElement('div');
      replacement.innerHTML = placeholderHtml(asset, { large: !!figure?.classList.contains('preview') });
      media.replaceWith(replacement.firstElementChild);
      const note = figure?.querySelector('[data-preview-note]');
      if (note) note.hidden = false;
    }, { once: true });
  });
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

function renderResults() {
  disposeModelThumbnails();
  const grid = $('#results-grid');
  const status = $('#results-status');
  $('#results-section').setAttribute('aria-busy', String(state.loading || state.loadingMore));
  $('#load-more').hidden = !(state.assets.length && state.assets.length < state.total) || state.loading;

  if (state.loading && state.assets.length === 0) {
    status.textContent = 'Loading assets…';
    grid.innerHTML = Array.from({ length: 8 }, () => '<div class="card skeleton" aria-hidden="true"></div>').join('');
    return;
  }
  if (state.error) {
    status.textContent = 'Could not load assets.';
    grid.innerHTML =
      `<div class="state-panel" role="alert"><h2>Something went wrong</h2>` +
      `<p>${escapeHtml(state.error)}</p>` +
      `<div class="state-actions"><button type="button" class="button" data-retry>Retry</button>` +
      `<button type="button" class="button button-secondary" data-demo-fallback>Use demo data</button></div></div>`;
    return;
  }
  if (state.assets.length === 0) {
    status.textContent = 'No assets found.';
    grid.innerHTML =
      `<div class="state-panel"><h2>${hasActiveFilters(state.filters) ? 'No matches' : 'No assets yet'}</h2>` +
      `<p>${hasActiveFilters(state.filters)
        ? 'No assets match the current search and filters. Try widening the search or clearing a filter.'
        : window.libraryFolders
          ? 'Choose Library folders above to index a folder on this Mac or a connected drive.'
          : 'The library is empty. Once assets are ingested they will appear here.'}</p>` +
      (hasActiveFilters(state.filters)
        ? `<div class="state-actions"><button type="button" class="button" data-clear-all>Clear search and filters</button></div>`
        : '') +
      `</div>`;
    return;
  }

  status.textContent =
    state.total === 1
      ? '1 asset'
      : `Showing ${state.assets.length} of ${state.total} assets`;
  grid.innerHTML = state.assets.map((asset) => cardHtml(asset, state.apiBase, {
    allowModelThumbnails: asset.linked || Boolean(originalUrlForAsset(asset)),
  })).join('');
  attachPreviewFallbacks(grid);
  modelThumbnails = mountModelThumbnails(grid, state.assets, {
    originalUrlFor: originalUrlForAsset,
  });
}

function originalUrlForAsset(asset) {
  if (asset.available === false) return '';
  if (!state.demoMode) return api.originalUrlFor(asset.id, asset);
  const url = asset.original_url || '';
  return /^(data:|blob:|https?:\/\/)/i.test(url) ? url : '';
}

/* ------------------------------------------------------------------ */
/* Data loading                                                        */
/* ------------------------------------------------------------------ */

async function loadFacets() {
  if (state.demoMode) {
    state.facets = demoFacets();
    state.facetsError = null;
    renderFacets();
    return;
  }
  try {
    state.facets = await api.getFacets();
    state.facetsError = null;
  } catch (error) {
    // Facets are an enhancement: fall back to the contract-known type /
    // perspective lists so search still works.
    state.facets = normalizeFacets({});
    state.facetsError = error?.message || 'Facets unavailable.';
  }
  renderFacets();
}

async function loadAssets({ append = false } = {}) {
  const seq = ++state.requestSeq;
  const offset = append ? state.assets.length : 0;
  if (append) state.loadingMore = true;
  else {
    state.loading = true;
    state.error = null;
  }
  renderResults();

  try {
    let result;
    if (state.demoMode) {
      result = searchDemoAssets(normalizeFilters(state.filters), { limit: PAGE_SIZE, offset });
    } else {
      result = await api.searchAssets(state.filters, { limit: PAGE_SIZE, offset });
    }
    if (seq !== state.requestSeq) return; // superseded by a newer search
    state.assets = append ? [...state.assets, ...result.items] : result.items;
    state.total = result.total;
    state.error = null;
  } catch (error) {
    if (error?.name === 'AbortError' || seq !== state.requestSeq) return;
    if (!append) {
      state.assets = [];
      state.total = 0;
    }
    state.error = error?.message || 'Failed to load assets.';
  } finally {
    if (seq === state.requestSeq) {
      state.loading = false;
      state.loadingMore = false;
      renderResults();
    }
  }
}

async function refresh({ append = false } = {}) {
  if (!append) await loadFacets();
  await loadAssets({ append });
  syncUrl();
}

/* ------------------------------------------------------------------ */
/* Detail dialog                                                       */
/* ------------------------------------------------------------------ */

function metadataRows(asset) {
  const rows = [
    ['ID', asset.id],
    ['Type', typeLabel(asset.type)],
    ['Style', asset.style || '—'],
    ['Creator', asset.creator || '—'],
    ['Engine', asset.engine || '—'],
    ['Perspective', PERSPECTIVE_LABELS[asset.perspective] || asset.perspective || '—'],
    ['Pack', packName(asset.pack)],
    ['Size', `${formatBytes(asset.size_bytes)}${asset.size_bytes ? ` (${asset.size_bytes.toLocaleString()} bytes)` : ''}`],
    ['Content hash', asset.content_hash || '—'],
  ];
  for (const [key, value] of metaEntries(asset)) {
    rows.push([key.replace(/_/g, ' '), value]);
  }
  return rows
    .map(
      ([label, value]) =>
        `<div class="meta-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`,
    )
    .join('');
}

function renderDetail() {
  disposeModelViewer();
  const dialog = $('#detail-dialog');
  const body = $('#detail-body');
  if (state.detailLoading) {
    body.innerHTML = '<p class="detail-loading" role="status">Loading asset details…</p>';
    return;
  }
  if (state.detailError) {
    body.innerHTML =
      `<div class="state-panel" role="alert"><h2>Could not load this asset</h2>` +
      `<p>${escapeHtml(state.detailError)}</p>` +
      `<div class="state-actions"><button type="button" class="button" data-retry-detail>Try again</button></div></div>`;
    return;
  }
  const asset = state.detail;
  if (!asset) return;
  const originalUrl = originalUrlForAsset(asset);
  const previewUrl = state.demoMode
    ? resolveAssetUrl(asset.preview_url, state.apiBase)
    : api.previewUrlFor(asset.id, asset);
  const tags = Array.isArray(asset.tags) ? asset.tags : [];

  body.innerHTML =
    `<div class="detail-layout">` +
    `<div class="detail-preview">${previewHtml(asset, originalUrl, previewUrl)}</div>` +
    `<div class="detail-info">` +
    `<p class="eyebrow">${escapeHtml(typeLabel(asset.type))} · ${escapeHtml(PERSPECTIVE_LABELS[asset.perspective] || asset.perspective || '')}</p>` +
    `<h2 id="detail-title">${escapeHtml(asset.name)}</h2>` +
    `<p class="detail-desc">${escapeHtml(asset.description || 'No description provided.')}</p>` +
    (tags.length ? `<ul class="tags">${tags.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>` : '') +
    `<dl class="metadata">${metadataRows(asset)}</dl>` +
    `<div class="detail-actions">` +
    (asset.linked && window.libraryFolders
      ? `<button type="button" class="button" data-reveal ${asset.available ? '' : 'disabled'}>Show in Finder</button>`
      : originalUrl
      ? `<a class="button" href="${escapeHtml(originalUrl)}" target="_blank" rel="noopener noreferrer">Open original</a>`
      : `<button type="button" class="button" disabled>Open original</button>`) +
    `<button type="button" class="button button-secondary" data-copy-id>Copy asset ID</button>` +
    `</div>` +
    `<p class="detail-copy-status" role="status" aria-live="polite">${asset.available === false ? 'Original unavailable. Reconnect the drive or rescan the folder.' : ''}</p>` +
    `</div></div>`;
  attachPreviewFallbacks(body);
  const viewerEl = body.querySelector('[data-model-viewer]');
  if (viewerEl) {
    // mountModelViewer returns immediately; loading is async and
    // disposal (dialog close / re-render) is handled above.
    modelViewer = mountModelViewer(viewerEl, asset, originalUrl);
  }
}

async function openDetail(id, trigger) {
  state.detailId = id;
  state.lastTrigger = trigger || null;
  state.detail = null;
  state.detailError = null;
  state.detailLoading = true;
  renderDetail();
  const dialog = $('#detail-dialog');
  if (!dialog.open) dialog.showModal();
  $('#detail-close').focus();

  try {
    const asset = state.demoMode ? getDemoAsset(id) : await api.getAsset(id);
    if (!asset) throw new Error('Asset not found (404).');
    state.detail = asset;
    state.detailLoading = false;
  } catch (error) {
    state.detailLoading = false;
    state.detailError = error?.message || 'Failed to load asset details.';
  }
  renderDetail();
}

function closeDetail() {
  disposeModelViewer();
  const dialog = $('#detail-dialog');
  if (dialog.open) dialog.close();
  state.detail = null;
  state.lastTrigger?.focus?.();
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

let searchTimer = null;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadAssets(), SEARCH_DEBOUNCE_MS);
}

function readFormFilters() {
  return normalizeFilters({
    q: $('#filter-q').value,
    type: $('#filter-type').value,
    style: $('#filter-style').value,
    creator: $('#filter-creator').value,
    engine: $('#filter-engine').value,
    perspective: $('#filter-perspective').value,
    pack: $('#filter-pack').value,
    min_size: $('#filter-min-size').value,
    max_size: $('#filter-max-size').value,
  });
}

function init() {
  initLibraryFolders(() => {
    if (state.demoMode) return;
    loadFacets();
    loadAssets();
    if (state.detail?.linked && $('#detail-dialog').open) {
      openDetail(state.detail.id, state.lastTrigger);
    }
  });
  renderFacets();
  loadFacets();
  loadAssets();

  $('#filter-form').addEventListener('submit', (event) => {
    event.preventDefault();
    state.filters = readFormFilters();
    renderChips();
    loadAssets();
    syncUrl();
  });

  $('#filter-q').addEventListener('input', () => {
    state.filters = { ...state.filters, q: $('#filter-q').value };
    scheduleSearch();
    syncUrl();
  });
  $('#filter-q').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(searchTimer);
      state.filters = readFormFilters();
      loadAssets();
      syncUrl();
    }
  });

  for (const id of ['filter-type', 'filter-style', 'filter-creator', 'filter-engine', 'filter-perspective', 'filter-pack']) {
    $(`#${id}`).addEventListener('change', () => {
      state.filters = readFormFilters();
      renderChips();
      loadAssets();
      syncUrl();
    });
  }
  for (const id of ['filter-min-size', 'filter-max-size']) {
    $(`#${id}`).addEventListener('change', () => {
      state.filters = readFormFilters();
      renderChips();
      loadAssets();
      syncUrl();
    });
  }

  document.addEventListener('click', (event) => {
    const open = event.target.closest('[data-open-asset]');
    if (open) {
      openDetail(open.dataset.openAsset, open);
      return;
    }
    const clearOne = event.target.closest('[data-clear-filter]');
    if (clearOne) {
      state.filters = { ...state.filters, [clearOne.dataset.clearFilter]: '' };
      renderFacets();
      loadAssets();
      syncUrl();
      return;
    }
    if (event.target.closest('[data-clear-all]')) {
      state.filters = { ...DEFAULT_FILTERS };
      renderFacets();
      loadAssets();
      syncUrl();
      return;
    }
    if (event.target.closest('[data-retry]')) {
      loadAssets();
      return;
    }
    if (event.target.closest('[data-retry-detail]') && state.detailId) {
      openDetail(state.detailId, state.lastTrigger);
      return;
    }
    if (event.target.closest('[data-demo-fallback]')) {
      state.demoMode = true;
      renderFacets();
      loadAssets();
      syncUrl();
      return;
    }
    if (event.target.closest('[data-reveal]') && state.detail) {
      const status = $('.detail-copy-status');
      window.libraryFolders.reveal(state.detail.id).catch((error) => { status.textContent = error.message; });
      return;
    }
    if (event.target.closest('[data-copy-id]') && state.detail) {
      navigator.clipboard?.writeText(state.detail.id).then(() => {
        const status = $('.detail-copy-status');
        if (status) status.textContent = 'Asset ID copied.';
      }).catch(() => {
        const status = $('.detail-copy-status');
        if (status) status.textContent = 'Could not copy the asset ID.';
      });
      return;
    }
    if (event.target.closest('#load-more')) loadAssets({ append: true });
  });

  $('#clear-filters').addEventListener('click', () => {
    state.filters = clearFilters(state.filters);
    renderFacets();
    loadAssets();
    syncUrl();
  });

  $('#demo-toggle').addEventListener('change', (event) => {
    state.demoMode = event.target.checked;
    refresh();
  });

  $('#filters-toggle').addEventListener('click', () => {
    const panel = $('#filters-panel');
    const expanded = panel.classList.toggle('is-open');
    $('#filters-toggle').setAttribute('aria-expanded', String(expanded));
  });

  $('#detail-close').addEventListener('click', closeDetail);
  $('#detail-dialog').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeDetail();
  });
  $('#detail-dialog').addEventListener('close', () => {
    disposeModelViewer();
    state.detail = null;
    state.lastTrigger?.focus?.();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && $('#detail-dialog').open) closeDetail();
  });
}

init();
