// Normalise GET /api/facets, whose item shape is not pinned down by the
// contract beyond the keys: types, styles, creators, engines,
// perspectives and packs. Accept strings, {value|id|name,label} objects
// and {value: count} maps; dedupe while preserving server order.

import { ASSET_TYPES, PERSPECTIVES } from './assets.js';

function itemValueAndLabel(item) {
  if (typeof item === 'string') return item ? { value: item, label: item } : null;
  if (!item || typeof item !== 'object') return null;
  // Packs: prefer the human name for both display and the `pack` query,
  // falling back to id. See README "API integration concerns".
  const value = item.value ?? item.name ?? item.id ?? '';
  const label = item.label ?? item.name ?? item.id ?? item.value ?? '';
  return value && label ? { value: String(value), label: String(label) } : null;
}

function normalizeList(raw) {
  if (Array.isArray(raw)) {
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const normalized = itemValueAndLabel(item);
      if (!normalized || seen.has(normalized.value)) continue;
      seen.add(normalized.value);
      out.push(normalized);
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([key]) => key !== '')
      .map(([key, value]) => ({
        value: key,
        label: key,
        ...(typeof value === 'number' ? { count: value } : {}),
      }));
  }
  return [];
}

export function normalizeFacets(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const types = normalizeList(source.types);
  const perspectives = normalizeList(source.perspectives).filter((entry) =>
    PERSPECTIVES.includes(entry.value),
  );
  return {
    types: types.length ? types : ASSET_TYPES.map((value) => ({ value, label: value })),
    styles: normalizeList(source.styles),
    creators: normalizeList(source.creators),
    engines: normalizeList(source.engines),
    perspectives: perspectives.length
      ? perspectives
      : PERSPECTIVES.map((value) => ({ value, label: value })),
    packs: normalizeList(source.packs),
  };
}

export const EMPTY_FACETS = normalizeFacets({});
