// Classic-filter state: normalisation, query building and URL sync.
// Mirrors the GET /api/assets parameters in API_CONTRACT.md.

import { ASSET_TYPES, PERSPECTIVES } from './assets.js';

export const FILTER_FIELDS = [
  'q',
  'type',
  'style',
  'creator',
  'engine',
  'perspective',
  'pack',
  'min_size',
  'max_size',
];

export const DEFAULT_FILTERS = Object.freeze({
  q: '',
  type: '',
  style: '',
  creator: '',
  engine: '',
  perspective: '',
  pack: '',
  min_size: '',
  max_size: '',
});

function asTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function validSize(value) {
  if (value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? String(Math.floor(n)) : '';
}

/** Coerce arbitrary input into a safe filters object (unknown values dropped). */
export function normalizeFilters(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const filters = { ...DEFAULT_FILTERS };
  for (const field of FILTER_FIELDS) {
    if (Object.hasOwn(source, field)) filters[field] = asTrimmedString(source[field]);
  }
  if (filters.type && !ASSET_TYPES.includes(filters.type)) filters.type = '';
  if (filters.perspective && !PERSPECTIVES.includes(filters.perspective)) filters.perspective = '';
  filters.min_size = validSize(filters.min_size);
  filters.max_size = validSize(filters.max_size);
  return filters;
}

export function filtersEqual(a, b) {
  const left = normalizeFilters(a);
  const right = normalizeFilters(b);
  return FILTER_FIELDS.every((field) => left[field] === right[field]);
}

/** Build the query string for GET /api/assets, omitting empty parameters. */
export function buildQueryParams(filters, { limit, offset } = {}) {
  const normalized = normalizeFilters(filters);
  const params = new URLSearchParams();
  for (const field of FILTER_FIELDS) {
    if (normalized[field] !== '') params.set(field, normalized[field]);
  }
  if (Number.isInteger(limit) && limit > 0) params.set('limit', String(limit));
  if (Number.isInteger(offset) && offset >= 0) params.set('offset', String(offset));
  return params;
}

export function filtersToSearchString(filters, extraParams = {}) {
  const params = buildQueryParams(filters);
  for (const [key, value] of Object.entries(extraParams)) {
    if (value !== '' && value !== undefined && value !== null) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function filtersFromSearchParams(input) {
  const params =
    input instanceof URLSearchParams
      ? input
      : new URLSearchParams(typeof input === 'string' ? input.replace(/^\?/, '') : '');
  const raw = {};
  for (const field of FILTER_FIELDS) raw[field] = params.get(field) ?? '';
  return normalizeFilters(raw);
}

/** Count classic filters only (excludes the free-text query). */
export function activeFilterCount(filters) {
  const normalized = normalizeFilters(filters);
  return FILTER_FIELDS.filter((field) => field !== 'q' && normalized[field] !== '').length;
}

export function hasActiveFilters(filters) {
  const normalized = normalizeFilters(filters);
  return FILTER_FIELDS.some((field) => normalized[field] !== '');
}

export function clearFilters(filters, { keepQuery = false } = {}) {
  const next = { ...DEFAULT_FILTERS };
  if (keepQuery) next.q = normalizeFilters(filters).q;
  return next;
}
